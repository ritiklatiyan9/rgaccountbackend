import pool from '../config/db.js';
import { memberModel } from '../models/Member.model.js';
import { plotModel } from '../models/Plot.model.js';
import { writeAuditLog } from './auditLog.service.js';
import { normalizeMemberName, normalizeMemberPhone } from './memberPhoneReuse.service.js';
import { lockMemberDirectory } from './memberSiteSharing.service.js';
import { checkCapturedPaymentForApproval, NAYA_APPROVER_ID } from './nayaShopBooking.service.js';
import { isWebsitePaymentAmount, NAYA_SITE_ID } from './nayaWebsitePaymentAmount.service.js';
import { AVAILABLE_BOOKING_STATUSES } from './plotApproval.service.js';

const REVIEWER = `u.id = r.assigned_admin_id AND u.id = ${NAYA_APPROVER_ID} AND u.is_active = true
  AND u.role IN ('admin', 'super_admin') AND u.organization_id = s.organization_id
  AND lower(regexp_replace(trim(u.name), '[[:space:]]+', ' ', 'g')) = 'kuldeep tomar'`;
const PROJECT = `s.id = ${NAYA_SITE_ID} AND lower(trim(s.name)) = 'naya baazar unn commercial'`;
const REQUEST_QUERY = `SELECT r.* FROM public.naya_website_shop_bookings r
  JOIN sites s ON s.id = r.site_id JOIN users u ON ${REVIEWER}
  WHERE r.id = $1 AND u.id = $2 AND s.organization_id = $3 AND ${PROJECT}`;
const REQUEST_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const BOOKING_SOURCE = 'NAYA BAAZAR WEBSITE';
const reviewError = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

export async function listShopBookingReviews(actor, database = pool) {
  const { rows } = await database.query(`
    SELECT r.id, r.plot_id, r.site_id, r.shop_no, r.customer_name, r.customer_phone, r.customer_email,
      r.status, r.amount, r.currency, r.razorpay_payment_id, r.paid_at, r.created_at, r.issue,
      r.plot_payment_id,
      s.name AS site_name, u.name AS assigned_admin_name
    FROM public.naya_website_shop_bookings r
    JOIN sites s ON s.id = r.site_id
    JOIN users u ON ${REVIEWER}
    WHERE ${PROJECT} AND u.id = $1 AND s.organization_id = $2
      AND r.status IN ('PENDING', 'REVIEW_REQUIRED')
    ORDER BY COALESCE(r.paid_at, r.created_at) DESC, r.id`, [actor.id, actor.organization_id]);
  return rows;
}

async function resolveBuyer(db, request, actor) {
  const phone = normalizeMemberPhone(request.customer_phone);
  const name = normalizeMemberName(request.customer_name);
  if (!phone || !name) {
    throw reviewError(409, 'SHOP_BOOKING_BUYER_INVALID', 'Review the buyer’s name and mobile number before approving this booking.');
  }
  // Match the Accounts directory's mobile lock. Another client-registration
  // flow may be saving this customer while the reviewer is approving the shop.
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`accounts-member-phone:${request.site_id}:${phone}`]);
  const { rows } = await db.query(`SELECT id, full_name, status FROM members
    WHERE site_id = $1 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = $2
    ORDER BY id LIMIT 2 FOR SHARE`, [request.site_id, phone]);
  if (!rows.length) {
    return memberModel.create({
      site_id: request.site_id,
      full_name: request.customer_name.trim().toUpperCase(),
      phone,
      email: request.customer_email || null,
      member_type: 'CLIENT',
      member_types: ['CLIENT'],
      status: 'ACTIVE',
      created_by: actor.id,
    }, db);
  }
  if (rows.length !== 1 || rows[0].status !== 'ACTIVE' || normalizeMemberName(rows[0].full_name) !== name) {
    throw reviewError(409, 'SHOP_BOOKING_BUYER_CONFLICT', 'The buyer’s mobile number matches a conflicting or inactive client. Review the client register before approving.');
  }
  return rows[0];
}

export async function approveShopBooking({ requestId, actor, database = pool, checkPayment = checkCapturedPaymentForApproval }) {
  if (!REQUEST_ID.test(requestId)) throw reviewError(400, 'SHOP_BOOKING_ID_INVALID', 'Select a valid website booking request.');
  const params = [requestId, actor.id, actor.organization_id];
  const notFound = () => reviewError(404, 'SHOP_BOOKING_NOT_FOUND', 'This website booking is unavailable to your account.');
  const { rows: [identity] } = await database.query(REQUEST_QUERY, params);
  if (!identity) throw notFound();
  if (identity.status === 'PENDING') {
    try { await checkPayment(identity); }
    catch (error) {
      if (error.status && !error.statusCode) error.statusCode = error.status;
      throw error;
    }
  }

  const db = await database.connect();
  try {
    await db.query('BEGIN');
    await lockMemberDirectory(db, actor);
    // The website also takes the shop lock before the booking-request lock.
    const { rows: [plot] } = await db.query(`SELECT * FROM plots WHERE id = $1 AND site_id = $2 FOR UPDATE`,
      [identity.plot_id, identity.site_id]);
    const { rows: [request] } = await db.query(`${REQUEST_QUERY} FOR UPDATE OF r FOR SHARE OF u, s`, params);
    if (!request) throw notFound();
    if (request.status === 'APPROVED') {
      await db.query('COMMIT');
      return { id: request.id, plot_id: request.plot_id, plot_payment_id: request.plot_payment_id, status: request.status, replayed: true };
    }
    if (identity.status !== 'PENDING' || request.status !== 'PENDING' || !request.paid_at || !request.razorpay_order_id || !request.razorpay_payment_id
      || request.razorpay_order_id !== identity.razorpay_order_id || request.razorpay_payment_id !== identity.razorpay_payment_id
      || request.amount !== identity.amount || !isWebsitePaymentAmount(request.amount) || request.currency !== 'INR') {
      throw reviewError(409, 'SHOP_BOOKING_NOT_APPROVABLE', 'This request needs a verified Razorpay payment for the original checkout amount before it can be approved.');
    }
    if (!plot || plot.unit_type !== 'shop' || plot.booking_cancelled_at || plot.approval_status !== 'approved'
      || !/^\d{1,3}$/.test(plot.plot_no?.trim()) || Number(plot.plot_no) !== request.shop_no
      || String(plot.plot_tag || '').trim().toUpperCase() === 'OLD'
      || !AVAILABLE_BOOKING_STATUSES.includes(String(plot.status || '').trim().toUpperCase())
      || plot.buyer_member_id || String(plot.buyer_name || '').trim()) {
      throw reviewError(409, 'SHOP_BOOKING_SHOP_CHANGED', 'The Accounts shop is no longer available. Review its status and the captured payment before approving.');
    }
    const { rows: [clash] } = await db.query(`SELECT
      EXISTS (SELECT 1 FROM bookings WHERE plot_id = $1 AND upper(coalesce(status, '')) NOT LIKE 'CANCEL%') AS active_booking,
      EXISTS (SELECT 1 FROM plot_payments WHERE site_id = $2 AND lower(btrim(bank_details)) = lower($3)) AS recorded_payment`,
    [plot.id, request.site_id, request.razorpay_payment_id]);
    if (clash.active_booking || clash.recorded_payment) {
      throw reviewError(409, 'SHOP_BOOKING_DUPLICATE', 'An existing booking or ledger payment matches this request. Review the records before approving.');
    }

    const buyer = await resolveBuyer(db, request, actor);
    const { rows: [paid] } = await db.query(`SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS date,
      to_char($1::timestamptz AT TIME ZONE 'Asia/Kolkata', 'HH24:MI:SS') AS time`, [request.paid_at]);
    await db.query("SELECT set_config('accounts.naya_shop_booking_id', $1, true)", [request.id]);
    const booked = await plotModel.update(plot.id, {
      status: 'BOOKED', buyer_member_id: buyer.id, buyer_name: buyer.full_name.trim().toUpperCase(),
      booking_date: paid.date, booking_by: BOOKING_SOURCE, updated_at: new Date(),
    }, db, { actorId: actor.id, directBooking: true });
    if (booked?.status !== 'BOOKED' || booked.approval_status !== 'approved') {
      throw reviewError(409, 'SHOP_BOOKING_SHOP_CHANGED', 'Accounts could not confirm this shop booking. Refresh and try again.');
    }

    const amount = Number(request.amount) / 100;
    const { rows: [payment] } = await db.query(`INSERT INTO plot_payments
      (plot_id, site_id, date, transaction_time, payment_from, payment_type, bank_details, narration, amount,
       buyer_name, booked_by, status, created_by, assigned_admin_id, approved_by, approved_at)
      VALUES ($1, $2, $3::date, $4::time, $5, 'BANK', $6, 'NAYA BAAZAR WEBSITE BOOKING TOKEN', $7,
       $5, $8, 'approved', $9, $9, $9, NOW()) RETURNING id`,
    [plot.id, request.site_id, paid.date, paid.time, booked.buyer_name, request.razorpay_payment_id, amount, BOOKING_SOURCE, actor.id]);
    await db.query(`UPDATE public.naya_website_shop_bookings SET status = 'APPROVED', approved_by = $2,
      approved_at = NOW(), plot_payment_id = $3, updated_at = NOW() WHERE id = $1`, [request.id, actor.id, payment.id]);
    await writeAuditLog({
      organizationId: actor.organization_id, siteId: request.site_id, userId: actor.id,
      action: 'APPROVE', eventType: 'WORKFLOW', module: 'plot_payments', amount,
      entityType: 'naya_website_shop_booking', entityId: request.id,
      description: 'Approved a captured Naya Baazar website booking and posted the shop payment',
      oldValues: { status: request.status, plot_status: plot.status },
      newValues: { status: 'APPROVED', plot_status: booked.status, plot_id: plot.id, plot_payment_id: payment.id },
    }, db);
    await db.query('COMMIT');
    return { id: request.id, plot_id: plot.id, plot_payment_id: payment.id, status: 'APPROVED', replayed: false };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}
