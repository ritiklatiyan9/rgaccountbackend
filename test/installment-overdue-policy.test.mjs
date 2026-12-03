import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import pool from '../src/config/db.js';
import { overdueNotice, overdueDedupeKey, overdueTemplateBody, normalizeOverduePolicy } from '../src/services/installmentOverduePolicy.service.js';
import { compileAccountWhatsAppBody } from '../src/services/accountWhatsApp.spec.js';
import { isUnnNovemberBooking, unnShopInstallmentDeadlines, UNN_NOVEMBER_DUE_DATES } from '../src/services/unnShopInstallmentTerms.js';
import { checkFreeToSaleStatus } from '../src/services/plotCancellationEligibility.service.js';

const annual = { enabled: true, kind: 'annual_interest', annual_rate: 18 };
const shop = { enabled: true, kind: 'shop_price_increase', amount: 50000, frequency: 'once_per_shop' };

test('annual interest uses only the unpaid overdue principal and whole India calendar days', () => {
  const installment = { remaining: 50000, due_date: '2026-11-09' };
  assert.equal(overdueNotice(annual, installment, 'plot', new Date('2026-11-09T18:29:59Z')), null);
  assert.equal(overdueNotice(annual, installment, 'plot', new Date('2026-11-09T18:30:00Z')).penalty_amount, 24.66);
  assert.equal(overdueNotice(annual, { ...installment, remaining: 25000 }, 'plot', '2026-11-10').penalty_amount, 12.33);
  assert.equal(overdueNotice(annual, { remaining: 100000, due_date: '2025-11-10' }, 'plot', '2026-11-10').penalty_amount, 18000);
  for (const remaining of [0, -1, NaN]) assert.equal(overdueNotice(annual, { ...installment, remaining }, 'plot', '2026-11-10'), null);
  assert.equal(overdueNotice(annual, { ...installment, due_date: '2026-12-01' }, 'plot', '2026-11-10'), null);
});

test('shop rule is fixed, shop-only, and deduplicates across missed installments when configured once per shop', () => {
  assert.equal(overdueNotice(shop, { remaining: 1, due_date: '2026-11-09' }, 'shop', '2026-11-10').penalty_amount, 50000);
  assert.equal(overdueNotice(shop, { remaining: 100000, due_date: '2026-11-09' }, 'plot', '2026-11-10'), null);
  assert.equal(overdueDedupeKey(shop, 1, 20, '2026-11-09'), overdueDedupeKey(shop, 2, 20, '2026-12-09'));
  assert.notEqual(overdueDedupeKey(shop, 1, 20, '2026-11-09'), overdueDedupeKey(shop, 1, 21, '2026-11-09'));
  const perInstallment = { ...shop, frequency: 'per_installment' };
  assert.notEqual(overdueDedupeKey(perInstallment, 1, 20, '2026-11-09'), overdueDedupeKey(perInstallment, 2, 20, '2026-11-09'));
});

test('22 November shop bookings get 15 days of grace and cancellation review one calendar month later', () => {
  const booking = { site_id: 7, unit_type: 'shop', booking_date: '2026-11-22' };
  assert.equal(isUnnNovemberBooking(booking), true);
  assert.equal(isUnnNovemberBooking({ ...booking, plot_tag: 'OLD' }), false);
  assert.equal(isUnnNovemberBooking({ ...booking, booking_date: '2026-11-23' }), false);
  const deadlines = UNN_NOVEMBER_DUE_DATES.map(unnShopInstallmentDeadlines);
  assert.deepEqual(deadlines.map(row => row.graceEnds), ['2026-12-07', '2027-03-22', '2027-07-22', '2027-11-22']);
  assert.deepEqual(deadlines.map(row => row.penaltyStarts), ['2026-12-08', '2027-03-23', '2027-07-23', '2027-11-23']);
  assert.deepEqual(deadlines.map(row => row.cancellationEligible), ['2027-01-07', '2027-04-22', '2027-08-22', '2027-12-22']);
  const installment = { ...booking, due_date: UNN_NOVEMBER_DUE_DATES[0], remaining: 250000 };
  assert.equal(overdueNotice(shop, installment, 'shop', '2026-12-07'), null);
  assert.equal(overdueNotice(shop, installment, 'shop', '2026-12-08').penalty_amount, 50000);
  assert.equal(overdueNotice(shop, { ...installment, remaining: 0 }, 'shop', '2026-12-08'), null);
});

test('the cancellation check keeps paid shops booked and moves an unpaid booking on 7 January in India', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE plots (id integer PRIMARY KEY, site_id integer, unit_type text, status text, approval_status text, booking_date date,
      installments_enabled boolean, free_to_sale_days integer, updated_at timestamptz);
    INSERT INTO plots VALUES (1,7,'shop','BOOKED','approved','2026-11-22',true,0,now()),
      (2,7,'shop','BOOKED','approved','2026-11-22',true,30,now()), (3,7,'shop','REGISTRY','approved','2026-11-22',true,30,now());
    CREATE TABLE plot_installments (id integer PRIMARY KEY, plot_id integer, amount numeric, due_date date, sort_order integer);
    INSERT INTO plot_installments VALUES (10,1,300000,'2026-11-22',1),
      (20,2,300000,'2026-11-22',1),(30,3,300000,'2026-11-22',1);
    CREATE TABLE plot_payments (plot_id integer, amount numeric, date date, status text, payment_type text, cheque_status text);
    CREATE TABLE plot_installment_payments (plot_id integer, installment_id integer, amount numeric, status text, payment_mode text, cheque_status text);
    INSERT INTO plot_installment_payments VALUES (2,20,300000,'approved','BANK',NULL);
    CREATE FUNCTION financial_transaction_posts(text,text,text,text) RETURNS boolean LANGUAGE sql AS 'SELECT $2 = ''approved''';
  `);
  t.mock.method(pool, 'query', db.query.bind(db));
  const statuses = async () => (await db.query('SELECT status FROM plots ORDER BY id')).rows.map(row => row.status);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-06T18:29:59Z') });
  await checkFreeToSaleStatus(7, { onlyNovemberBookings: true });
  assert.deepEqual(await statuses(), ['BOOKED', 'BOOKED', 'REGISTRY']);
  t.mock.timers.tick(1000);
  await checkFreeToSaleStatus(7, { onlyNovemberBookings: true });
  assert.deepEqual(await statuses(), ['UNDER CANCELLATION', 'BOOKED', 'REGISTRY']);
});

test('invalid/disabled rules cannot generate notices; project messages satisfy Meta template constraints', () => {
  for (const policy of [null, { ...annual, enabled: false }, { ...annual, annual_rate: -18 }, { ...shop, amount: 0 }, { ...shop, frequency: 'daily' }]) assert.equal(normalizeOverduePolicy(policy), null);
  for (const policy of [annual, shop, { ...shop, frequency: 'per_installment' }]) {
    assert.ok(compileAccountWhatsAppBody('INSTALLMENT_OVERDUE', overdueTemplateBody(policy)).text.length <= 1024);
  }
});
