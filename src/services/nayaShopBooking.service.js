import { createHash } from 'node:crypto';
import pool from '../config/db.js';
import { emitToUser } from '../config/socket.js';
import { AVAILABLE_BOOKING_STATUSES } from './plotApproval.service.js';
import { createNayaRazorpay, nayaOrderReceipt } from './nayaRazorpay.service.js';
import { getNayaWebsitePaymentAmount, isWebsitePaymentAmount, NAYA_SITE_ID, NAYA_SITE_NAME } from './nayaWebsitePaymentAmount.service.js';

export const NAYA_APPROVER_ID = 7;
const CURRENCY = 'INR';
const TABLE = 'public.naya_website_shop_bookings';
const WEBHOOKS = 'public.naya_website_shop_webhook_events';
const HOLD = "(r.status = 'PENDING' OR (r.status IN ('CREATING','CHECKOUT') AND r.hold_expires_at > clock_timestamp()))";
const ACTIVE_BOOKING = "EXISTS (SELECT 1 FROM bookings b WHERE b.plot_id = p.id AND upper(coalesce(b.status,'')) NOT LIKE 'CANCEL%')";
const SHOP_NO = "CASE WHEN btrim(p.plot_no) ~ '^[0-9]{1,3}$' THEN btrim(p.plot_no)::int END";
const CURRENT_SHOP = `p.site_id = $1 AND p.unit_type = 'shop'
  AND upper(btrim(coalesce(p.plot_tag,''))) <> 'OLD'
  AND upper(btrim(coalesce(p.status,''))) NOT LIKE 'CANCEL%'`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAID_EVENTS = new Set(['payment.captured', 'payment.authorized', 'order.paid', 'refund.processed', 'payment.refunded']);

const error = (status, code, message) => Object.assign(new Error(message), { status, code });
const shopUnavailable = () => error(409, 'SHOP_UNAVAILABLE', 'This shop is currently unavailable for an online booking.');
const expiredHold = () => error(409, 'HOLD_EXPIRED', 'This checkout reservation expired. Refresh the shop availability before trying again.');
const creatingOrder = () => error(409, 'ORDER_CREATING', 'Your checkout is being prepared. Try again in a moment.');
const requestMissing = () => error(404, 'REQUEST_NOT_FOUND', 'This booking request could not be found.');

function validShop(shopNo) {
  return Number.isInteger(shopNo) && shopNo >= 1 && shopNo <= 219 && ![109, 110, 111].includes(shopNo);
}

function requestId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw error(400, 'INVALID_REQUEST', 'A valid checkout request reference is required.');
  return value.toLowerCase();
}

function orderInput(input) {
  const id = requestId(input?.requestId);
  const shopNo = input.shopId;
  if (!validShop(shopNo)) throw error(400, 'INVALID_SHOP', 'Select a valid shop on the layout.');
  if (input.quotedAmount !== undefined && !isWebsitePaymentAmount(input.quotedAmount)) {
    throw error(400, 'INVALID_QUOTED_AMOUNT', 'Refresh the shop layout to see the current payment amount.');
  }
  const name = typeof input.name === 'string' ? input.name.trim().replace(/\s+/g, ' ') : '';
  const phone = typeof input.phone === 'string' ? input.phone.replace(/[\s()-]/g, '') : '';
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (name.length < 2 || name.length > 120 || !/\p{L}/u.test(name) || /\p{C}/u.test(name)) {
    throw error(400, 'INVALID_CUSTOMER', 'Enter your full name.');
  }
  if (!/^(?:\+91|91)?[6-9]\d{9}$/.test(phone)) throw error(400, 'INVALID_CUSTOMER', 'Enter a valid Indian mobile number.');
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw error(400, 'INVALID_CUSTOMER', 'Enter a valid email address.');
  }
  return { id, shopNo, name, phone: phone.slice(-10), email: email || null, quotedAmount: input.quotedAmount };
}

function plotIsAvailable(plot) {
  return plot && AVAILABLE_BOOKING_STATUSES.includes(plot.status?.trim().toUpperCase())
    && plot.approval_status === 'approved' && !plot.buyer_name?.trim()
    && !plot.buyer_member_id && !plot.booking_cancelled_at && !plot.has_active_booking;
}

function publicState(row) {
  if (row.status === 'APPROVED') return 'booked';
  if (row.status === 'PENDING') return 'pending';
  if (row.status === 'REVIEW_REQUIRED') return 'review_required';
  if (row.status === 'REFUNDED') return 'refunded';
  if (row.status === 'CLOSED' || !row.hold_active) return 'expired';
  return row.status === 'CREATING' ? 'processing' : 'checkout';
}

function assertGatewayOrder(row, order) {
  if (order?.id !== row.razorpay_order_id || order.receipt !== nayaOrderReceipt(row.id)
    || order.amount !== row.amount || order.currency !== row.currency) {
    throw error(409, 'PAYMENT_MISMATCH', 'The gateway order does not match this shop reservation.');
  }
}

function verifiedPayment(row, order, payment) {
  assertGatewayOrder(row, order);
  if (payment.order_id !== order.id || typeof payment.id !== 'string'
    || payment.amount !== row.amount || payment.currency !== row.currency) {
    throw error(409, 'PAYMENT_MISMATCH', 'The gateway payment does not match this shop reservation.');
  }
  const refunded = Number(payment.amount_refunded || 0);
  const orderPaid = order.status === 'paid' && order.amount_paid === row.amount;
  if (!orderPaid || (payment.captured !== true && row.razorpay_payment_id !== payment.id)) {
    return { type: ['authorized','captured'].includes(payment.status) ? 'processing' : 'checkout' };
  }
  if (payment.status === 'refunded' || refunded >= row.amount) return { type: 'refunded' };
  if (refunded > 0 || payment.refund_status) return { type: 'partial_refund' };
  if (payment.status === 'captured' && payment.captured === true) return { type: 'captured' };
  return { type: payment.status === 'authorized' ? 'processing' : 'checkout' };
}

export function createNayaShopBookingService({ db = pool, gateway = createNayaRazorpay(), notify = emitToUser } = {}) {
  async function transaction(work) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function reviewer(client) {
    const { rows } = await client.query(`SELECT u.id FROM users u JOIN sites s ON s.organization_id = u.organization_id
      WHERE s.id = $1 AND s.name = $2 AND u.id = $3 AND u.is_active
        AND u.role IN ('admin','super_admin')
        AND lower(regexp_replace(btrim(u.name), '[[:space:]]+', ' ', 'g')) = 'kuldeep tomar'`, [NAYA_SITE_ID, NAYA_SITE_NAME, NAYA_APPROVER_ID]);
    return rows[0]?.id;
  }

  async function mapStatus() {
    const [{ rows }, reviewerId, amount] = await Promise.all([
      db.query(`SELECT ${SHOP_NO} AS shop_no, p.status, p.approval_status, p.buyer_name, p.buyer_member_id, p.booking_cancelled_at,
          ${ACTIVE_BOOKING} AS has_active_booking, hold.has_paid, hold.has_checkout, hold.has_hold
        FROM plots p JOIN sites s ON s.id = p.site_id
        CROSS JOIN LATERAL (
          SELECT bool_or(r.status = 'PENDING' AND r.paid_at IS NOT NULL AND r.razorpay_payment_id IS NOT NULL) AS has_paid,
            bool_or(r.status IN ('CREATING','CHECKOUT')) AS has_checkout, count(*) > 0 AS has_hold
          FROM ${TABLE} r WHERE r.site_id = p.site_id AND r.shop_no = ${SHOP_NO} AND ${HOLD}
        ) hold
        WHERE ${CURRENT_SHOP} AND s.name = $2`, [NAYA_SITE_ID, NAYA_SITE_NAME]),
      gateway.enabled ? reviewer(db) : null,
      getNayaWebsitePaymentAmount(db),
    ]);
    const byShop = new Map();
    for (const row of rows) {
      if (!validShop(row.shop_no)) continue;
      const status = row.status?.trim().toUpperCase();
      const entry = { id: row.shop_no, status: 'unavailable' };
      if (!byShop.has(row.shop_no)) {
        if (['BOOKED', 'REGISTRY'].includes(status) || row.has_active_booking) {
          entry.status = 'booked';
        } else if (plotIsAvailable(row)) {
          if (row.has_paid) entry.status = 'pending';
          else if (!row.has_hold) entry.status = 'available';
          else if (row.has_checkout) entry.checkoutHeld = true;
        }
      }
      byShop.set(row.shop_no, entry);
    }
    return {
      shops: Array.from(byShop.values()).sort((a, b) => a.id - b.id),
      bookingEnabled: Boolean(reviewerId) && isWebsitePaymentAmount(amount),
      amount: isWebsitePaymentAmount(amount) ? amount : null,
      currency: CURRENCY,
    };
  }

  async function findRequest(id, client = db, lock = false) {
    const { rows } = await client.query(`SELECT r.*, r.hold_expires_at > clock_timestamp() AS hold_active
      FROM ${TABLE} r WHERE r.id = $1 AND r.site_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, NAYA_SITE_ID]);
    return rows[0];
  }

  async function currentPlot(client, shopNo) {
    const { rows } = await client.query(`SELECT p.id, p.status, p.approval_status, p.buyer_name, p.buyer_member_id, p.booking_cancelled_at
      FROM plots p WHERE ${CURRENT_SHOP} AND ${SHOP_NO} = $2 ORDER BY p.id FOR UPDATE`, [NAYA_SITE_ID, shopNo]);
    if (rows.length !== 1) return null;
    // A booking inserted by a competing transaction may have acquired the
    // same plot lock before us. Read its committed state after getting the lock.
    const { rows: [{ active }] } = await client.query(`SELECT ${ACTIVE_BOOKING} AS active FROM plots p WHERE p.id = $1`, [rows[0].id]);
    return { ...rows[0], has_active_booking: active };
  }

  async function hasHold(client, shopNo, exceptId) {
    const { rows } = await client.query(`SELECT 1 FROM ${TABLE} r WHERE r.site_id = $1 AND r.shop_no = $2
      AND r.id <> $3 AND ${HOLD} LIMIT 1`, [NAYA_SITE_ID, shopNo, exceptId]);
    return Boolean(rows.length);
  }

  async function reserve(input) {
    return transaction(async client => {
      // Every paid transition and every manual Accounts update serializes on the ledger row.
      const plot = await currentPlot(client, input.shopNo);
      const existing = await findRequest(input.id, client, true);
      if (existing) {
        if (existing.shop_no !== input.shopNo || existing.customer_phone !== input.phone
          || existing.customer_name !== input.name || existing.customer_email !== input.email) {
          throw error(409, 'REQUEST_MISMATCH', 'Use the original contact details to reopen this checkout.');
        }
        return { row: existing, create: false };
      }
      if (!plotIsAvailable(plot) || await hasHold(client, input.shopNo, input.id)) throw shopUnavailable();
      const reviewerId = await reviewer(client);
      if (!reviewerId) throw error(503, 'BOOKING_DISABLED', 'Website booking is temporarily unavailable.');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`naya-checkout:${input.phone}`]);
      const customerHold = await client.query(`SELECT 1 FROM ${TABLE} r WHERE r.site_id = $1 AND r.customer_phone = $2
        AND r.status IN ('CREATING','CHECKOUT') AND r.hold_expires_at > clock_timestamp() LIMIT 1`, [NAYA_SITE_ID, input.phone]);
      if (customerHold.rows.length) throw error(409, 'CHECKOUT_EXISTS', 'Finish your existing shop checkout before starting another one.');
      const amount = await getNayaWebsitePaymentAmount(client);
      if (!isWebsitePaymentAmount(amount)) throw error(503, 'BOOKING_DISABLED', 'Online booking is temporarily unavailable.');
      if (input.quotedAmount !== undefined && input.quotedAmount !== amount) {
        throw error(409, 'CHECKOUT_AMOUNT_CHANGED', 'The booking amount changed. Review the new amount before continuing.');
      }
      const { rows } = await client.query(`INSERT INTO ${TABLE}
        (id, plot_id, site_id, shop_no, customer_name, customer_phone, customer_email, amount, currency, assigned_admin_id,
         status, hold_expires_at, order_retry_at, next_check_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'CREATING',now() + interval '15 minutes',
          now() + interval '25 seconds',now() + interval '1 minute')
        ON CONFLICT (id) DO NOTHING RETURNING *, true AS hold_active`, [
        input.id, plot.id, NAYA_SITE_ID, input.shopNo, input.name, input.phone, input.email,
        amount, CURRENCY, reviewerId,
      ]);
      if (!rows[0]) throw error(409, 'REQUEST_MISMATCH', 'This checkout reference is already in use.');
      return { row: rows[0], create: true };
    });
  }

  async function attachOrder(row, orderId) {
    const { rows } = await db.query(`UPDATE ${TABLE} SET razorpay_order_id = $2, updated_at = now(),
      status = CASE WHEN status = 'CREATING' THEN 'CHECKOUT' ELSE status END
      WHERE id = $1 AND (razorpay_order_id IS NULL OR razorpay_order_id = $2)
      RETURNING *, hold_expires_at > clock_timestamp() AS hold_active`, [row.id, orderId]);
    return rows[0];
  }

  async function recoverOrder(row) {
    const order = await gateway.getOrderByReceipt(row.id);
    if (!order) return null;
    if (order.amount !== row.amount || order.currency !== row.currency || order.notes?.shop_no !== String(row.shop_no)) {
      throw error(409, 'PAYMENT_MISMATCH', 'The gateway order does not match this shop reservation.');
    }
    return attachOrder(row, order.id);
  }

  function checkoutResponse(row) {
    const status = publicState(row);
    if (status === 'expired') throw expiredHold();
    if (status !== 'checkout') return { status };
    return {
      status, orderId: row.razorpay_order_id, keyId: gateway.keyId,
      amount: row.amount, currency: row.currency, expiresAt: row.hold_expires_at,
    };
  }

  async function newOrder(body) {
    if (!gateway.enabled) throw error(503, 'BOOKING_DISABLED', 'Online booking is temporarily unavailable.');
    const input = orderInput(body);
    const reserved = await reserve(input);
    let { row, create } = reserved;
    if (!create && row.status !== 'CREATING') {
      return row.status === 'CHECKOUT' && row.razorpay_order_id ? resumeRazorpayOrder(row) : checkoutResponse(row);
    }
    if (!row.hold_active) throw expiredHold();
    if (!create) {
      // A provider timeout can occur after it saved the order. Its unique receipt is the recovery key.
      const existing = await recoverOrder(row);
      if (existing) return resumeRazorpayOrder(existing);
      const claimed = await db.query(`UPDATE ${TABLE} SET order_retry_at = now() + interval '25 seconds'
        WHERE id = $1 AND status = 'CREATING' AND order_retry_at <= now() AND hold_expires_at > now() RETURNING id`, [row.id]);
      create = Boolean(claimed.rows.length);
      if (!create) throw creatingOrder();
    }
    try {
      const order = await gateway.createOrder({ id: row.id, amount: row.amount, currency: row.currency, shopNo: row.shop_no });
      row = await attachOrder(row, order.id);
    } catch (err) {
      // Keep the same request recoverable, including on a duplicate-receipt response.
      if (['GATEWAY_AUTH_FAILED', 'GATEWAY_AMOUNT_LIMIT'].includes(err.code)) {
        await db.query(`UPDATE ${TABLE} SET status = 'CLOSED', updated_at = now()
          WHERE id = $1 AND status = 'CREATING' AND razorpay_order_id IS NULL`, [row.id]);
      }
      throw err;
    }
    if (!row) throw creatingOrder();
    return checkoutResponse(row);
  }

  async function applyPayment(row, payment, result) {
    if (['processing', 'checkout'].includes(result.type)) {
      const latest = await findRequest(row.id);
      const current = publicState(latest);
      return { status: current === 'checkout' ? result.type : current };
    }
    const updated = await transaction(async client => {
      const plot = await currentPlot(client, row.shop_no);
      const current = await findRequest(row.id, client, true);
      if (!current || current.razorpay_order_id !== row.razorpay_order_id) throw requestMissing();
      if (current.razorpay_payment_id && current.razorpay_payment_id !== payment.id) {
        // Separate failed attempts can emit events even after the valid payment was captured.
        return { current, notifyReviewer: false };
      }
      if (current.status === 'REFUNDED' || (result.type === 'captured'
        && ['PENDING', 'APPROVED', 'REVIEW_REQUIRED'].includes(current.status))) return { current, notifyReviewer: false };
      let status;
      let issue = null;
      if (result.type === 'refunded' && !current.plot_payment_id) {
        status = 'REFUNDED';
      } else if (result.type !== 'captured') {
        status = 'REVIEW_REQUIRED';
        issue = current.plot_payment_id ? 'Razorpay reported a refund after the shop was booked. Reconcile the Accounts receipt.'
          : 'Razorpay reported a partial refund. Verify the remaining payment before resolving this request.';
      } else if (plot?.id !== current.plot_id || !plotIsAvailable(plot) || await hasHold(client, current.shop_no, current.id)) {
        status = 'REVIEW_REQUIRED';
        issue = 'Razorpay captured the payment after the shop became unavailable. Review the payment for a refund.';
      } else {
        status = 'PENDING';
      }
      if (current.status === status && current.issue === issue && current.razorpay_payment_id === payment.id) {
        return { current, notifyReviewer: false };
      }
      const paidAt = Number.isSafeInteger(payment.created_at) && payment.created_at > 0
        && payment.created_at * 1000 <= Date.now() ? new Date(payment.created_at * 1000) : null;
      const { rows } = await client.query(`UPDATE ${TABLE} SET status = $2, issue = $3, razorpay_payment_id = $4,
        paid_at = coalesce(paid_at, $6, now()), refunded_at = CASE WHEN $5 THEN coalesce(refunded_at, now()) ELSE refunded_at END,
        updated_at = now() WHERE id = $1 RETURNING *, hold_expires_at > clock_timestamp() AS hold_active`,
        [row.id, status, issue, payment.id, result.type === 'refunded', paidAt]);
      return { current: rows[0], notifyReviewer: ['PENDING', 'REVIEW_REQUIRED', 'REFUNDED'].includes(status) };
    });
    if (updated.notifyReviewer) notify(updated.current.assigned_admin_id, 'naya_shop_booking:changed');
    return { status: publicState(updated.current) };
  }

  async function refreshPayment(row, paymentId) {
    const [order, payment] = await Promise.all([gateway.getOrder(row.razorpay_order_id), gateway.getPayment(paymentId)]);
    return applyPayment(row, payment, verifiedPayment(row, order, payment));
  }

  async function verifyCheckout(body) {
    const row = await findRequest(requestId(body?.requestId));
    if (!row?.razorpay_order_id) throw requestMissing();
    const paymentId = body.razorpay_payment_id;
    if (body.razorpay_order_id !== row.razorpay_order_id || !gateway.verifyCheckout({
      orderId: row.razorpay_order_id, paymentId, signature: body.razorpay_signature,
    })) throw error(400, 'INVALID_PAYMENT_SIGNATURE', 'The payment confirmation could not be verified.');
    return refreshPayment(row, paymentId);
  }

  async function recoverOrderPayment(row, payments) {
    payments ??= await gateway.getOrderPayments(row.razorpay_order_id);
    const captured = payments.items?.find(payment => payment.status === 'captured')
      || payments.items?.find(payment => payment.status === 'refunded' && payment.captured === true);
    if (captured) return refreshPayment(row, captured.id);
    const state = publicState(await findRequest(row.id));
    const pendingAuthorization = ['checkout', 'expired'].includes(state)
      && payments.items?.some(payment => payment.status === 'authorized');
    return { status: pendingAuthorization ? 'processing' : state };
  }

  async function resumeRazorpayOrder(row) {
    const [result, order] = await Promise.all([
      recoverOrderPayment(row),
      gateway.getOrder(row.razorpay_order_id),
    ]);
    if (result.status !== 'checkout') return result;
    assertGatewayOrder(row, order);
    if (!['created', 'attempted'].includes(order.status) || order.amount_paid > 0) return { status: 'processing' };
    if (!gateway.enabled) throw error(503, 'BOOKING_DISABLED', 'Online booking is temporarily unavailable.');
    return checkoutResponse(await findRequest(row.id));
  }

  async function resumeCheckout(body) {
    const row = await findRequest(requestId(body?.requestId));
    if (!row || row.shop_no !== body.shopId) throw requestMissing();
    if (row.status !== 'CHECKOUT' || !row.razorpay_order_id) return { status: publicState(row) };
    return resumeRazorpayOrder(row);
  }

  async function releaseCheckout(body) {
    const row = await findRequest(requestId(body?.requestId));
    if (!row || row.shop_no !== body.shopId) throw requestMissing();
    if (row.status !== 'CHECKOUT' || !row.razorpay_order_id) return { status: publicState(row) };

    const [order, payments] = await Promise.all([
      gateway.getOrder(row.razorpay_order_id), gateway.getOrderPayments(row.razorpay_order_id),
    ]);
    assertGatewayOrder(row, order);
    if (!Array.isArray(payments.items)) {
      throw error(502, 'PAYMENT_STATUS_UNAVAILABLE', 'Razorpay could not confirm the payment status.');
    }
    const recovered = await recoverOrderPayment(row, payments);
    if (!['checkout', 'expired'].includes(recovered.status)) return recovered;
    if (!['created', 'attempted'].includes(order.status) || order.amount_paid !== 0
      || order.attempts > payments.items.length
      || payments.items.some(payment => payment.order_id !== order.id || payment.status !== 'failed')) {
      return { status: 'processing' };
    }

    return transaction(async client => {
      // Take the inventory lock first, just as new holds and payment capture do.
      await client.query('SELECT id FROM plots WHERE id = $1 FOR UPDATE', [row.plot_id]);
      const current = await findRequest(row.id, client, true);
      if (!current) throw requestMissing();
      if (current.status !== 'CHECKOUT' || current.razorpay_order_id !== order.id
        || current.paid_at || current.razorpay_payment_id) return { status: publicState(current) };
      if (current.hold_active) {
        // Retain the original order for webhooks and reconciliation of late payments.
        await client.query(`UPDATE ${TABLE} SET hold_expires_at = clock_timestamp(), updated_at = now()
          WHERE id = $1`, [row.id]);
      }
      return { status: 'released' };
    });
  }

  async function paymentStatus(body) {
    let row = await findRequest(requestId(body?.requestId));
    if (!row) throw requestMissing();
    if (row.status === 'CREATING' && !row.razorpay_order_id) {
      row = await recoverOrder(row) || row;
    }
    if (row.razorpay_order_id && row.status === 'CHECKOUT') {
      const result = await recoverOrderPayment(row);
      if (result.status === 'checkout') return { ...result, amount: row.amount };
      return result;
    }
    return { status: publicState(row) };
  }

  async function enqueueWebhook(rawBody, signature, deliveryId) {
    if (!gateway.verifyWebhook(rawBody, signature)) throw error(400, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid webhook signature.');
    let event;
    try { event = JSON.parse(rawBody.toString('utf8')); }
    catch { throw error(400, 'INVALID_WEBHOOK', 'Invalid webhook payload.'); }
    if (!PAID_EVENTS.has(event?.event)) return false;
    const paymentEntity = event.payload?.payment?.entity;
    const orderEntity = event.payload?.order?.entity;
    const rawPaymentId = paymentEntity?.id || event.payload?.refund?.entity?.payment_id;
    const rawOrderId = paymentEntity?.order_id || orderEntity?.id;
    const paymentId = typeof rawPaymentId === 'string' && /^pay_[a-z\d]{1,80}$/i.test(rawPaymentId) ? rawPaymentId : null;
    const orderId = typeof rawOrderId === 'string' && /^order_[a-z\d]{1,80}$/i.test(rawOrderId) ? rawOrderId : null;
    if (!paymentId && !orderId) return false;
    // The same merchant also processes other projects. An explicit order
    // receipt can discard unrelated events without sending another API call.
    if (typeof orderEntity?.receipt === 'string' && !orderEntity.receipt.startsWith('nb_')) return false;
    const key = typeof deliveryId === 'string' && /^[a-z\d_-]{1,128}$/i.test(deliveryId)
      ? `event:${deliveryId}` : `body:${createHash('sha256').update(rawBody).digest('hex')}`;
    const result = await db.query(`INSERT INTO ${WEBHOOKS}(id, order_id, payment_id)
      VALUES ($1,$2,$3) ON CONFLICT(id) DO NOTHING RETURNING id`, [key, orderId, paymentId]);
    return result.rows.length > 0;
  }

  async function processWebhookEvent(orderId, paymentId) {
    if (!orderId && paymentId) orderId = (await gateway.getPayment(paymentId)).order_id;
    if (!orderId) return;
    const { rows } = await db.query(`SELECT *, hold_expires_at > clock_timestamp() AS hold_active FROM ${TABLE}
      WHERE razorpay_order_id = $1 AND site_id = $2`, [orderId, NAYA_SITE_ID]);
    let row = rows[0];
    if (!row) {
      const order = await gateway.getOrder(orderId);
      if (!order.receipt?.startsWith('nb_') || !UUID.test(order.receipt.slice(3))) return;
      const candidate = await findRequest(order.receipt.slice(3));
      if (!candidate || order.amount !== candidate.amount || order.currency !== candidate.currency
        || order.notes?.naya_request_id !== candidate.id || order.notes?.shop_no !== String(candidate.shop_no)) return;
      row = await attachOrder(candidate, orderId);
    }
    if (!row) return;
    if (paymentId) await refreshPayment(row, paymentId);
    else await recoverOrderPayment(row);
  }

  let processingWebhookBatch = false;
  async function drainWebhooks() {
    if (processingWebhookBatch) return;
    processingWebhookBatch = true;
    try {
      const { rows } = await db.query(`WITH due AS (
          SELECT id FROM ${WEBHOOKS} WHERE processed_at IS NULL AND next_attempt_at <= now() AND attempts < 24
          ORDER BY next_attempt_at LIMIT 8 FOR UPDATE SKIP LOCKED
        ) UPDATE ${WEBHOOKS} w SET attempts = attempts + 1, next_attempt_at = now() + interval '2 minutes'
        FROM due WHERE w.id = due.id RETURNING w.*`);
      await Promise.all(rows.map(async row => {
        try {
          await processWebhookEvent(row.order_id, row.payment_id);
          await db.query(`UPDATE ${WEBHOOKS} SET processed_at = now() WHERE id = $1`, [row.id]);
        } catch (err) {
          console.warn('[naya-shop] Webhook processing deferred', { code: err.code || err.name });
          const retrySeconds = Math.min(3600, 15 * 2 ** Math.min(row.attempts, 8));
          await db.query(`UPDATE ${WEBHOOKS} SET next_attempt_at = now() + $3::int * interval '1 second'
            WHERE id = $1 AND attempts = $2 AND processed_at IS NULL`, [row.id, row.attempts, retrySeconds]);
        }
      }));
    } finally {
      processingWebhookBatch = false;
    }
  }

  async function checkCapturedPaymentForApproval(row) {
    const [order, payment] = await Promise.all([gateway.getOrder(row.razorpay_order_id), gateway.getPayment(row.razorpay_payment_id)]);
    const result = verifiedPayment(row, order, payment);
    if (result.type === 'captured') return;
    if (result.type === 'refunded' || result.type === 'partial_refund') await applyPayment(row, payment, result);
    throw error(409, 'PAYMENT_NOT_CAPTURABLE', 'A captured, unrefunded Razorpay payment is required to book the shop.');
  }

  async function reconcileUnconfirmedPayments() {
    if (!gateway.keyId) return;
    // Claim a small batch before calling the provider. Multiple API instances can run this safely.
    const { rows } = await db.query(`WITH due AS (
        SELECT id FROM ${TABLE} WHERE status IN ('CHECKOUT','CREATING')
          AND created_at > now() - interval '2 days' AND next_check_at <= now()
        ORDER BY next_check_at LIMIT 12 FOR UPDATE SKIP LOCKED
      ) UPDATE ${TABLE} r SET next_check_at = now() + CASE
        WHEN created_at > now() - interval '30 minutes' THEN interval '2 minutes' ELSE interval '2 hours' END
      FROM due WHERE r.id = due.id RETURNING r.*`);
    for (const row of rows) {
      try {
        if (row.razorpay_order_id) await recoverOrderPayment(row);
        else await paymentStatus({ requestId: row.id });
      } catch (err) {
        console.warn('[naya-shop] Payment reconciliation deferred', { code: err.code || err.name });
      }
    }
  }

  return { mapStatus, newOrder, resumeCheckout, releaseCheckout, verifyCheckout, paymentStatus, enqueueWebhook, drainWebhooks,
    checkCapturedPaymentForApproval, reconcileUnconfirmedPayments, webhookEnabled: gateway.webhookEnabled };
}

export const nayaShopBooking = createNayaShopBookingService();
export const checkCapturedPaymentForApproval = row => nayaShopBooking.checkCapturedPaymentForApproval(row);
export function processNayaShopWebhooks() {
  return nayaShopBooking.drainWebhooks()
    .catch(err => console.error('[naya-shop] Webhook worker unavailable', { code: err.code || err.name }));
}

export function startNayaShopReconciliation() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await nayaShopBooking.reconcileUnconfirmedPayments(); }
    catch (error) { console.error('[naya-shop] Reconciliation unavailable', { code: error.code || error.name }); }
    finally { running = false; }
  }, 60_000);
  timer.unref();
  const webhookTimer = nayaShopBooking.webhookEnabled ? setInterval(processNayaShopWebhooks, 15_000) : null;
  webhookTimer?.unref();
  return () => {
    clearInterval(timer);
    clearInterval(webhookTimer);
  };
}
