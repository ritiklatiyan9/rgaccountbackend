import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { migrationSql, up } from '../src/migrations/261_naya_website_shop_bookings.js';
import { migrationSql as webhookSql, up as installWebhooks } from '../src/migrations/262_naya_website_shop_webhooks.js';
import { nayaOrderReceipt } from '../src/services/nayaRazorpay.service.js';
import { createNayaShopBookingService } from '../src/services/nayaShopBooking.service.js';
import { approveShopBooking, listShopBookingReviews } from '../src/services/shopBookingReview.service.js';
import { readNayaWebsitePaymentSettings, saveNayaWebsitePaymentSettings } from '../src/services/nayaWebsitePaymentAmount.service.js';

const reviewer = { id: 7, organization_id: 5, role: 'admin' };
const otherAdmin = { id: 8, organization_id: 5, role: 'admin' };
const superAdmin = { id: 9, organization_id: 5, role: 'super_admin' };
const checkout = (shopId, phone = '9876543210') => ({
  requestId: randomUUID(), shopId, name: 'Test Buyer', phone, email: 'buyer@example.test',
});

async function fixture(t) {
  const engine = new PGlite();
  t.after(() => engine.close());
  await engine.exec(`
    CREATE TABLE app_schema_migrations(version text PRIMARY KEY);
    CREATE TABLE sites(id integer PRIMARY KEY, organization_id integer, name text);
    CREATE TABLE users(id integer PRIMARY KEY, organization_id integer, name text, role text, is_active boolean);
    CREATE TABLE application_settings(site_id integer, setting_key text, setting_value jsonb, updated_by integer,
      updated_at timestamptz, PRIMARY KEY(site_id, setting_key));
    CREATE TABLE members(id serial PRIMARY KEY, site_id integer, full_name text, phone text, email text,
      member_type text, member_types text[], status text, created_by integer);
    CREATE TABLE plots(id integer PRIMARY KEY, site_id integer REFERENCES sites(id), unit_type text,
      plot_no text, plot_tag text, status text, approval_status text, buyer_name text, buyer_member_id integer,
      booking_date date, booking_by text, booking_cancelled_at timestamptz, updated_at timestamptz);
    CREATE TABLE bookings(id serial PRIMARY KEY, plot_id integer REFERENCES plots(id), site_id integer, status text);
    CREATE TABLE plot_payments(id serial PRIMARY KEY, plot_id integer, site_id integer, date date, transaction_time time,
      payment_from text, payment_type text, bank_details text, narration text, amount numeric,
      buyer_name text, booked_by text, status text, created_by integer, assigned_admin_id integer,
      approved_by integer, approved_at timestamptz);
    CREATE TABLE audit_logs(id serial PRIMARY KEY, organization_id integer, site_id integer, user_id integer, action text,
      event_type text, module text, transaction_name text, amount numeric, entity_type text, entity_id text,
      request_method text, request_path text, status_code integer, outcome text, description text,
      old_values jsonb, new_values jsonb, metadata jsonb, ip_address text, user_agent text, request_id uuid);
    INSERT INTO sites VALUES(7,5,'Naya Baazar Unn Commercial'),(8,5,'Another Site');
    INSERT INTO users VALUES(7,5,'Kuldeep Tomar','admin',true),(8,5,'Other Admin','admin',true),(9,5,'Super Admin','super_admin',true);
    INSERT INTO plots(id,site_id,unit_type,plot_no,plot_tag,status,approval_status) VALUES
      (1,7,'shop','001',NULL,'COMPANY','approved'),
      (2,7,'shop','1',NULL,'CANCELLED','approved'),
      (3,7,'shop','2',NULL,'COMPANY','approved'),
      (4,7,'shop','3','OLD','BOOKED','approved'),
      (5,8,'shop','1',NULL,'BOOKED','approved'),
      (6,7,'shop','4',NULL,'COMPANY','approved');
    INSERT INTO bookings(plot_id,site_id,status) VALUES(1,7,'CANCELLED');
  `);
  const query = async (sql, values) => sql === migrationSql || sql === webhookSql
    ? (await engine.exec(sql), { rows: [] }) : engine.query(sql, values);
  const db = { query, connect: async () => ({ query, release() {} }) };
  assert.equal(await up(db), true);
  assert.equal(await up(db), false);
  assert.equal(await installWebhooks(db), true);
  assert.equal(await installWebhooks(db), false);

  const orders = new Map();
  const payments = new Map();
  const notifications = [];
  const gateway = {
    enabled: true,
    keyId: 'rzp_test_fixture',
    async createOrder({ id, amount, currency, shopNo }) {
      const order = {
        id: `order_Fixture${orders.size + 1}`, receipt: nayaOrderReceipt(id), amount, currency,
        notes: { naya_request_id: id, shop_no: String(shopNo) }, amount_paid: 0, status: 'created',
      };
      orders.set(order.id, order);
      return order;
    },
    getOrder: async id => orders.get(id),
    getOrderByReceipt: async id => [...orders.values()].find(order => order.receipt === nayaOrderReceipt(id)),
    getPayment: async id => payments.get(id),
    getOrderPayments: async orderId => ({ items: [...payments.values()].filter(payment => payment.order_id === orderId) }),
    verifyCheckout: ({ signature }) => signature === 'signed-checkout-fixture',
    verifyWebhook: (body, signature) => Buffer.isBuffer(body) && signature === 'signed-webhook-fixture',
  };
  const service = createNayaShopBookingService({ db, gateway, notify: (...args) => notifications.push(args) });
  function paymentFor(orderId, { captured = true } = {}) {
    const order = orders.get(orderId);
    const payment = {
      id: `pay_Fixture${payments.size + 1}`, order_id: orderId, amount: order.amount, currency: order.currency,
      status: captured ? 'captured' : 'authorized', captured, amount_refunded: 0, refund_status: null,
    };
    if (captured) Object.assign(order, { status: 'paid', amount_paid: order.amount });
    payments.set(payment.id, payment);
    return payment;
  }
  const bookingRow = async id => (await query('SELECT * FROM naya_website_shop_bookings WHERE id = $1', [id])).rows[0];
  return { engine, db, service, notifications, orders, paymentFor, bookingRow };
}

function paymentProof(input, payment) {
  return {
    requestId: input.requestId, razorpay_order_id: payment.order_id,
    razorpay_payment_id: payment.id, razorpay_signature: 'signed-checkout-fixture',
  };
}

function paymentEvent(event, payment) {
  return Buffer.from(JSON.stringify({ event, payload: { payment: { entity: payment } } }));
}

async function deliverWebhook(service, payload, deliveryId) {
  const queued = await service.enqueueWebhook(payload, 'signed-webhook-fixture', deliveryId);
  await service.drainWebhooks();
  return queued;
}

test('the public map reflects live Accounts inventory and holds prevent competing writes', async t => {
  const { db, service, notifications, orders } = await fixture(t);
  const initial = await service.mapStatus();
  assert.equal(initial.bookingEnabled, true);
  assert.deepEqual(initial.shops, [
    { id: 1, status: 'available' }, { id: 2, status: 'available' }, { id: 4, status: 'available' },
  ]);
  await db.query("UPDATE plots SET status = 'BOOKED' WHERE id = 3");
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 2).status, 'booked');
  await assert.rejects(service.newOrder(checkout(2)), { code: 'SHOP_UNAVAILABLE' });

  const input = checkout(1);
  const order = await service.newOrder(input);
  assert.equal(order.status, 'checkout');
  assert.equal(order.amount, 10_000_000);
  assert.equal(order.currency, 'INR');
  assert.deepEqual((await service.mapStatus()).shops.find(shop => shop.id === 1),
    { id: 1, status: 'unavailable', checkoutHeld: true });
  assert.equal((await service.newOrder(input)).orderId, order.orderId);
  await assert.rejects(service.newOrder(checkout(1, '9876543211')), { code: 'SHOP_UNAVAILABLE' });
  await assert.rejects(service.newOrder(checkout(4)), { code: 'CHECKOUT_EXISTS' });
  await assert.rejects(db.query("UPDATE plots SET status = 'BOOKED' WHERE id = 1"), { constraint: 'naya_website_shop_held' });
  await assert.rejects(db.query("UPDATE plots SET approval_status = 'pending' WHERE id = 1"), { constraint: 'naya_website_shop_held' });
  await assert.rejects(db.query('UPDATE plots SET booking_cancelled_at = now() WHERE id = 1'), { constraint: 'naya_website_shop_held' });
  await assert.rejects(db.query("INSERT INTO bookings(plot_id,site_id,status) VALUES(1,7,'BOOKED')"), { constraint: 'naya_website_shop_held' });
  assert.equal(orders.size, 1);
  assert.deepEqual(notifications, []);
});

test('only the project Super Admin can set the amount, and paid orders approve at their original prices', async t => {
  const { db, service, orders, paymentFor } = await fixture(t);
  assert.equal((await readNayaWebsitePaymentSettings(superAdmin, db)).amountPaise, 10_000_000);
  await assert.rejects(readNayaWebsitePaymentSettings(reviewer, db), { statusCode: 403 });
  await assert.rejects(saveNayaWebsitePaymentSettings(reviewer, 100, db), { statusCode: 403 });
  await assert.rejects(saveNayaWebsitePaymentSettings({ ...superAdmin, organization_id: 6 }, 100, db), { statusCode: 404 });
  for (const invalid of [99, -1, '100', 150.5, 2_147_483_648]) {
    await assert.rejects(saveNayaWebsitePaymentSettings(superAdmin, invalid, db), { statusCode: 400 });
  }

  const first = { ...checkout(1), quotedAmount: 10_000_000 };
  const firstOrder = await service.newOrder(first);
  const newAmount = 7_500_050;
  assert.equal((await saveNayaWebsitePaymentSettings(superAdmin, newAmount, db)).amountPaise, newAmount);
  assert.equal((await service.mapStatus()).amount, newAmount);
  assert.equal((await db.query('SELECT updated_by FROM application_settings')).rows[0].updated_by, superAdmin.id);

  const second = checkout(4, '9876543211');
  await assert.rejects(service.newOrder({ ...second, quotedAmount: 10_000_000 }), { code: 'CHECKOUT_AMOUNT_CHANGED' });
  assert.equal(orders.size, 1);
  assert.equal((await service.newOrder({ ...first, quotedAmount: newAmount })).amount, firstOrder.amount);
  const secondOrder = await service.newOrder({ ...second, quotedAmount: newAmount });
  assert.equal(secondOrder.amount, newAmount);

  for (const [input, order] of [[first, firstOrder], [second, secondOrder]]) {
    assert.deepEqual(await service.verifyCheckout(paymentProof(input, paymentFor(order.orderId))), { status: 'pending' });
    await approveShopBooking({ requestId: input.requestId, actor: reviewer, database: db, checkPayment: service.checkCapturedPaymentForApproval });
  }
  assert.deepEqual((await db.query('SELECT amount FROM plot_payments ORDER BY id')).rows.map(row => Number(row.amount)), [100_000, 75_000.5]);
});

test('refreshing checkout reuses the same order and holds off when Razorpay is processing payment', async t => {
  const { db, service, orders, paymentFor } = await fixture(t);
  const input = checkout(1);
  const order = await service.newOrder(input);
  assert.deepEqual(await service.paymentStatus(input), { status: 'checkout', amount: 10_000_000 });
  assert.deepEqual(await service.resumeCheckout(input), order);
  assert.equal(orders.size, 1);
  await assert.rejects(service.resumeCheckout({ ...input, shopId: 2 }), { status: 404 });

  const payment = paymentFor(order.orderId, { captured: false });
  assert.deepEqual(await service.resumeCheckout(input), { status: 'processing' });
  assert.deepEqual(await service.releaseCheckout(input), { status: 'processing' });
  assert.deepEqual((await service.mapStatus()).shops.find(shop => shop.id === 1),
    { id: 1, status: 'unavailable', checkoutHeld: true });
  await db.query("UPDATE naya_website_shop_bookings SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [input.requestId]);
  assert.deepEqual(await service.resumeCheckout(input), { status: 'processing' });
  Object.assign(payment, { status: 'captured', captured: true });
  Object.assign(orders.get(order.orderId), { status: 'paid', amount_paid: order.amount });
  assert.deepEqual(await service.releaseCheckout(input), { status: 'pending' });
  assert.deepEqual(await service.resumeCheckout(input), { status: 'pending' });
  assert.deepEqual((await service.mapStatus()).shops.find(shop => shop.id === 1), { id: 1, status: 'pending' });
  assert.equal(orders.size, 1);
});

test('closing an unpaid Razorpay checkout frees the shop and preserves late payment reconciliation', async t => {
  const { service, orders, paymentFor, bookingRow } = await fixture(t);
  const first = checkout(1);
  const order = await service.newOrder(first);
  const payment = paymentFor(order.orderId, { captured: false });
  Object.assign(payment, { status: 'failed' });
  Object.assign(orders.get(order.orderId), { status: 'attempted', attempts: 1 });

  await assert.rejects(service.releaseCheckout({ ...first, shopId: 2 }), { status: 404 });
  assert.deepEqual(await service.releaseCheckout(first), { status: 'released' });
  assert.deepEqual(await service.releaseCheckout(first), { status: 'released' });
  assert.deepEqual((await service.mapStatus()).shops.find(shop => shop.id === 1), { id: 1, status: 'available' });
  assert.equal((await bookingRow(first.requestId)).razorpay_order_id, order.orderId);
  assert.deepEqual(await service.resumeCheckout(first), { status: 'expired' });

  const secondOrder = await service.newOrder(checkout(1));
  assert.notEqual(secondOrder.orderId, order.orderId);
  Object.assign(payment, { status: 'captured', captured: true });
  Object.assign(orders.get(order.orderId), { status: 'paid', amount_paid: order.amount });
  assert.deepEqual(await service.verifyCheckout(paymentProof(first, payment)), { status: 'review_required' });
  assert.deepEqual((await service.mapStatus()).shops.find(shop => shop.id === 1),
    { id: 1, status: 'unavailable', checkoutHeld: true });
});

test('a captured payment assigns one review to Kuldeep and approval books exactly one shop and receipt', async t => {
  const { db, service, notifications, paymentFor, bookingRow } = await fixture(t);
  const input = checkout(1);
  const order = await service.newOrder(input);
  const unauthorized = paymentFor(order.orderId, { captured: false });
  const proof = paymentProof(input, unauthorized);
  await assert.rejects(service.verifyCheckout({ ...proof, razorpay_signature: 'invalid' }), { code: 'INVALID_PAYMENT_SIGNATURE' });
  assert.deepEqual(await service.verifyCheckout(proof), { status: 'processing' });
  assert.deepEqual(notifications, []);

  const captured = paymentFor(order.orderId);
  const capturedProof = paymentProof(input, captured);
  captured.amount -= 100;
  await assert.rejects(service.verifyCheckout(capturedProof), { code: 'PAYMENT_MISMATCH' });
  captured.amount += 100;
  assert.deepEqual(await service.verifyCheckout(capturedProof), { status: 'pending' });
  await deliverWebhook(service, paymentEvent('payment.captured', captured));
  assert.deepEqual(await service.verifyCheckout(capturedProof), { status: 'pending' });
  assert.deepEqual(notifications, [[reviewer.id, 'naya_shop_booking:changed']]);
  assert.equal((await bookingRow(input.requestId)).status, 'PENDING');
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 1).status, 'pending');
  assert.deepEqual((await listShopBookingReviews(reviewer, db)).map(review => review.id), [input.requestId]);
  assert.deepEqual(await listShopBookingReviews(otherAdmin, db), []);

  const options = { requestId: input.requestId, database: db, checkPayment: service.checkCapturedPaymentForApproval };
  await assert.rejects(approveShopBooking({ ...options, actor: otherAdmin }), { code: 'SHOP_BOOKING_NOT_FOUND' });
  const result = await approveShopBooking({ ...options, actor: reviewer });
  assert.equal(result.status, 'APPROVED');
  assert.equal(result.replayed, false);
  assert.deepEqual(await approveShopBooking({ ...options, actor: reviewer }), { ...result, replayed: true });
  assert.deepEqual((await db.query('SELECT plot_id, payment_type, amount, bank_details, approved_by FROM plot_payments')).rows, [
    { plot_id: 1, payment_type: 'BANK', amount: '100000', bank_details: captured.id, approved_by: reviewer.id },
  ]);
  await db.query("UPDATE plot_payments SET narration = 'Reconciled at month end' WHERE id = $1", [result.plot_payment_id]);
  await assert.rejects(db.query('UPDATE plot_payments SET amount = amount - 1 WHERE id = $1', [result.plot_payment_id]),
    { constraint: 'naya_website_shop_receipt_protected' });
  await assert.rejects(db.query('DELETE FROM plot_payments WHERE id = $1', [result.plot_payment_id]),
    { constraint: 'naya_website_shop_receipt_protected' });
  assert.deepEqual((await db.query('SELECT site_id, full_name, member_type FROM members')).rows, [
    { site_id: 7, full_name: 'TEST BUYER', member_type: 'CLIENT' },
  ]);
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 1).status, 'booked');
  assert.deepEqual(await listShopBookingReviews(reviewer, db), []);

  Object.assign(captured, { status: 'refunded', amount_refunded: captured.amount, refund_status: 'full' });
  await deliverWebhook(service, paymentEvent('payment.refunded', captured));
  assert.equal((await bookingRow(input.requestId)).status, 'REVIEW_REQUIRED');
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 1).status, 'booked');
  assert.equal((await listShopBookingReviews(reviewer, db)).length, 1);
  assert.equal((await db.query('SELECT id FROM plot_payments')).rows.length, 1);
});

test('a late payment for a shop already booked in Accounts is flagged for review without a second booking', async t => {
  const { db, service, notifications, paymentFor, bookingRow } = await fixture(t);
  const input = checkout(1);
  const order = await service.newOrder(input);
  await db.query("UPDATE naya_website_shop_bookings SET hold_expires_at = now() - interval '1 minute' WHERE id = $1", [input.requestId]);
  assert.deepEqual(await service.paymentStatus(input), { status: 'expired' });
  await db.query("UPDATE plots SET status = 'BOOKED' WHERE id = 1");

  const captured = paymentFor(order.orderId);
  const webhook = paymentEvent('payment.captured', captured);
  assert.equal(await service.enqueueWebhook(webhook, 'signed-webhook-fixture', 'event_fixture_late'), true);
  assert.equal((await bookingRow(input.requestId)).status, 'CHECKOUT');
  await service.drainWebhooks();
  assert.equal(await deliverWebhook(service, webhook, 'event_fixture_late'), false);
  const booking = await bookingRow(input.requestId);
  assert.equal(booking.status, 'REVIEW_REQUIRED');
  assert.equal(booking.plot_payment_id, null);
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 1).status, 'booked');
  assert.deepEqual(notifications, [[reviewer.id, 'naya_shop_booking:changed']]);
  assert.deepEqual((await db.query('SELECT id FROM plot_payments')).rows, []);
});

test('reconciliation recovers abandoned checkout capture and keeps partially refunded requests out of approval', async t => {
  const { db, service, notifications, paymentFor, bookingRow } = await fixture(t);
  const input = checkout(1);
  const order = await service.newOrder(input);
  await db.query(`UPDATE naya_website_shop_bookings SET hold_expires_at = now() - interval '1 minute',
    next_check_at = now() - interval '1 minute' WHERE id = $1`, [input.requestId]);
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 1).status, 'available');

  const captured = paymentFor(order.orderId);
  await service.reconcileUnconfirmedPayments();
  assert.equal((await bookingRow(input.requestId)).status, 'PENDING');
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 1).status, 'pending');
  assert.deepEqual(notifications, [[reviewer.id, 'naya_shop_booking:changed']]);

  Object.assign(captured, { amount_refunded: 10_000, refund_status: 'partial' });
  await deliverWebhook(service, paymentEvent('payment.refunded', captured));
  assert.equal((await bookingRow(input.requestId)).status, 'REVIEW_REQUIRED');
  assert.equal((await listShopBookingReviews(reviewer, db)).length, 1);
  await assert.rejects(approveShopBooking({
    requestId: input.requestId, actor: reviewer, database: db, checkPayment: service.checkCapturedPaymentForApproval,
  }), { code: 'SHOP_BOOKING_NOT_APPROVABLE' });

  Object.assign(captured, { status: 'refunded', amount_refunded: captured.amount, refund_status: 'full' });
  await deliverWebhook(service, paymentEvent('payment.refunded', captured));
  assert.deepEqual(await service.paymentStatus(input), { status: 'refunded' });
  assert.equal((await service.mapStatus()).shops.find(shop => shop.id === 1).status, 'available');
  assert.deepEqual(await listShopBookingReviews(reviewer, db), []);
  assert.deepEqual((await db.query('SELECT id FROM plot_payments')).rows, []);
});
