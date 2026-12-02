import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { migrationSql as directPlotStatus } from '../src/migrations/258_direct_plot_status.js';
import { migrationSql as websiteShopBookings } from '../src/migrations/261_naya_website_shop_bookings.js';
import { approveShopBooking, listShopBookingReviews } from '../src/services/shopBookingReview.service.js';

const id = '25b3c23e-e4dd-46af-9f72-62a6af42298e';
const kuldeep = { id: 7, organization_id: 1 };
const otherAdmin = { id: 8, organization_id: 1 };

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE sites(id integer PRIMARY KEY, name text, organization_id integer);
    CREATE TABLE users(id integer PRIMARY KEY, name text, role text, is_active boolean, organization_id integer);
    CREATE TABLE members(id serial PRIMARY KEY, site_id integer, full_name text, phone text, email text,
      member_type text, member_types text[], status text, created_by integer);
    CREATE TABLE plots(id integer PRIMARY KEY, site_id integer, unit_type text, plot_no text, plot_tag text,
      status text, buyer_name text, buyer_member_id integer, booking_date date, booking_by text,
      booking_cancelled_at timestamptz, updated_at timestamptz, created_by integer,
      approval_status text DEFAULT 'approved', approval_requested_at timestamptz, approval_requested_by integer, assigned_admin_id integer,
      approved_by integer, approved_at timestamptz);
    CREATE TABLE bookings(id serial PRIMARY KEY, site_id integer, plot_id integer, status text);
    CREATE TABLE plot_payments(id serial PRIMARY KEY, plot_id integer, site_id integer, date date, transaction_time time,
      payment_from text, payment_type text, bank_details text, narration text, amount numeric,
      buyer_name text, booked_by text, status text, created_by integer, assigned_admin_id integer, approved_by integer, approved_at timestamptz);
    CREATE TABLE audit_logs(id serial PRIMARY KEY, organization_id integer, site_id integer, user_id integer,
      action text, event_type text, module text, transaction_name text, amount numeric, entity_type text, entity_id text,
      request_method text, request_path text, status_code integer, outcome text, description text, old_values jsonb,
      new_values jsonb, metadata jsonb, ip_address text, user_agent text, request_id uuid);
    INSERT INTO sites VALUES (7, 'Naya Baazar Unn Commercial', 1);
    INSERT INTO users VALUES (7, 'Kuldeep Tomar', 'admin', true, 1), (8, 'Another Admin', 'super_admin', true, 1);
    INSERT INTO plots(id, site_id, unit_type, plot_no, status, created_by) VALUES (19, 7, 'shop', '007', 'COMPANY', 8);
    ${directPlotStatus}
    CREATE TRIGGER plots_queue_status_approval BEFORE INSERT OR UPDATE ON plots
      FOR EACH ROW EXECUTE FUNCTION queue_plot_status_approval();
    ${websiteShopBookings}`);
  await db.query(`INSERT INTO naya_website_shop_bookings
    (id, plot_id, site_id, shop_no, customer_name, customer_phone, customer_email, amount, currency,
     status, razorpay_order_id, razorpay_payment_id, assigned_admin_id, hold_expires_at, paid_at)
    VALUES ($1, 19, 7, 7, 'Customer One', '9998887776', 'customer@example.invalid', 10000000, 'INR',
     'PENDING', 'order_nayashop', 'pay_nayashop', 7, now(), '2026-12-01T20:15:12Z')`, [id]);
  const connection = { query: (...args) => db.query(...args), release() {} };
  const database = { ...connection, async connect() { return connection; } };
  const approve = (actor = kuldeep, checkPayment = async () => {}) => approveShopBooking({ requestId: id, actor, database, checkPayment });
  return { db, database, approve };
}

test('only Kuldeep can see and approve the captured website request, once, as an Accounts booking and receipt', async t => {
  const { db, database, approve } = await fixture(t);
  assert.equal((await listShopBookingReviews(kuldeep, database))[0].id, id);
  assert.deepEqual(await listShopBookingReviews(otherAdmin, database), []);
  assert.deepEqual(await listShopBookingReviews({ ...kuldeep, organization_id: 2 }, database), []);
  await assert.rejects(approve(otherAdmin), { statusCode: 404 });
  await assert.rejects(db.exec(`UPDATE plots SET buyer_name = 'Another person', status = 'BOOKED' WHERE id = 19`), { constraint: 'naya_website_shop_held' });

  let lookups = 0;
  const verify = async request => { lookups += 1; assert.equal(request.razorpay_payment_id, 'pay_nayashop'); };
  const approved = await approve(kuldeep, verify);
  assert.equal(approved.replayed, false);
  assert.equal((await approve(kuldeep, verify)).replayed, true);
  assert.equal(lookups, 1);
  assert.deepEqual(await listShopBookingReviews(kuldeep, database), []);
  const { rows: [plot] } = await db.query('SELECT status, approval_status, buyer_name, buyer_member_id, booking_date::text AS date FROM plots');
  assert.deepEqual(plot, { status: 'BOOKED', approval_status: 'approved', buyer_name: 'CUSTOMER ONE', buyer_member_id: 1, date: '2026-12-02' });
  const { rows: [payment] } = await db.query('SELECT amount::int, payment_type, bank_details, status, approved_by, transaction_time FROM plot_payments');
  assert.deepEqual(payment, { amount: 100000, payment_type: 'BANK', bank_details: 'pay_nayashop', status: 'approved', approved_by: 7, transaction_time: '01:45:12' });
  assert.equal((await db.query('SELECT count(*)::int AS count FROM plot_payments')).rows[0].count, 1);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM audit_logs')).rows[0].count, 1);
});

test('a payment posting error rolls back the buyer, plot and website request', async t => {
  const { db, approve } = await fixture(t);
  await db.exec('ALTER TABLE plot_payments ADD CONSTRAINT test_fail_payment CHECK (amount = 0)');
  await assert.rejects(approve(), { constraint: 'test_fail_payment' });
  assert.equal((await db.query('SELECT status FROM plots')).rows[0].status, 'COMPANY');
  assert.equal((await db.query('SELECT count(*)::int AS count FROM members')).rows[0].count, 0);
  assert.equal((await db.query('SELECT status FROM naya_website_shop_bookings')).rows[0].status, 'PENDING');
});

test('a gateway refund discovered during review cannot produce a booking', async t => {
  const { db, approve } = await fixture(t);
  await assert.rejects(approve(kuldeep, async () => {
    await db.query("UPDATE naya_website_shop_bookings SET status = 'REFUNDED' WHERE id = $1", [id]);
  }), { code: 'SHOP_BOOKING_NOT_APPROVABLE' });
  assert.equal((await db.query('SELECT status FROM plots')).rows[0].status, 'COMPANY');
  assert.equal((await db.query('SELECT count(*)::int AS count FROM plot_payments')).rows[0].count, 0);
});
