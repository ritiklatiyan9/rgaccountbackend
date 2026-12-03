import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pool from '../src/config/db.js';
import { up } from '../src/migrations/159_partner_profit_payments.js';
import { up as migrateApprovals } from '../src/migrations/263_partner_profit_payment_approvals.js';
import { createPartnerPayment, deletePartnerPayment, listPartnerPayments, updatePartnerPayment, voidPartnerPayment } from '../src/controllers/partnerPayments.controller.js';
import { approveEntry, bulkApprove, listAllPending, listRequestHistory, rejectEntry } from '../src/controllers/approval.controller.js';
import { forgetRelationProbes } from '../src/utils/schemaProbe.js';
import { getPartnerProfitPaid, partnerPaidByMember, paymentPartners } from '../src/services/partnerPayments.service.js';
import { getRunningExpense, getExpenseBreakdown, getSiteBalanceDetail } from '../src/graphql/services/kpi.service.js';

// Optional embedded PostgreSQL for repeatable, network-free verification. No
// application dependency is required; point PGLITE_MODULE at a temporary install.
if (process.env.PGLITE_MODULE) {
  const { PGlite } = await import(process.env.PGLITE_MODULE);
  const pg = new PGlite();
  const postingSource = await readFile(new URL('../src/migrations/119_grandfather_pre_policy_cheques.js', import.meta.url), 'utf8');
  const bucketSource = await readFile(new URL('../src/migrations/086_cashflow_mode_bucket.js', import.meta.url), 'utf8');
  await pg.exec(postingSource.match(/CREATE OR REPLACE FUNCTION financial_transaction_posts\([\s\S]*?AS \$\$[\s\S]*?\$\$/)[0]);
  await pg.exec(bucketSource.match(/CREATE OR REPLACE FUNCTION cashflow_mode_bucket\([\s\S]*?AS \$\$[\s\S]*?\$\$/)[0]);
  const query = async (sql, values) => {
    const result = values ? await pg.query(sql, values) : (await pg.exec(sql)).at(-1);
    return { ...result, rowCount: result.affectedRows ?? result.rows.length };
  };
  pool.connect = async () => ({ query, release() {} });
  pool.query = query;
  pool.end = async () => pg.close();
}

const invoke = (handler, req) => new Promise((resolve, reject) => {
  const res = { statusCode: 200, set() { return this; }, status(code) { this.statusCode = code; return this; }, json(body) { resolve({ status: this.statusCode, body }); } };
  handler({ user: { id: 1, role: 'admin', organization_id: 1 }, params: { id: '1' }, body: {}, query: {}, ...req }, res, error => error.statusCode ? resolve({ status: error.statusCode, body: { message: error.message } }) : reject(error));
});

test('partner payouts are reviewed once and only approved payments reconcile as paid', { skip: !process.env.PGLITE_MODULE && process.env.PARTNER_PAYMENTS_DB_TESTS !== '1' }, async () => {
  const db = await pool.connect();
  const schema = `partner_payments_test_${process.pid}`;
  const originalQuery = pool.query;
  const originalConnect = pool.connect;
  try {
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema}, public`);
    await db.query(`CREATE TABLE sites(id int PRIMARY KEY, name text, organization_id int);
      CREATE TABLE users(id int PRIMARY KEY, name text, role text, email text);
      CREATE TABLE user_sites(user_id int, site_id int);
      CREATE TABLE user_permissions(user_id int, module text);
      CREATE TABLE members(id int PRIMARY KEY, full_name text, phone text, photo text);
      CREATE TABLE bank_accounts(id int PRIMARY KEY, site_id int, name text, is_active boolean DEFAULT true);
      CREATE TABLE site_partner_shares(site_id int, member_id int, share_pct numeric);
      CREATE TABLE farmers(id int PRIMARY KEY, site_id int);
      CREATE TABLE land_partner_shares(farmer_id int, member_id int);
      CREATE TABLE tds_settlements(id int, existing_entry_id int);
      CREATE TABLE tds_accounting_deductions(id int, site_id int, deduction_date date, source_table text,
        source_id int, commission_payment_id int, tds_amount numeric, gross_amount numeric, accounting_state text);
      CREATE TABLE app_schema_migrations(version text PRIMARY KEY);
      CREATE TABLE imprest_ledger(user_id int, site_id int, amount numeric, created_at timestamptz);
      CREATE TABLE imprest_allocations(site_id int, status text, amount numeric, from_own_float boolean, created_at timestamptz);
      CREATE TABLE imprest_site_debit_reservations(site_id int, amount numeric);
      CREATE TABLE cash_flow_entries(id serial PRIMARY KEY, cash_flow_month_id int, site_id int, date date,
        transaction_time time, particular varchar(500), debit numeric DEFAULT 0, credit numeric DEFAULT 0,
        cash_type text, bank_account_id int, remarks text, created_by int, source_module text, source_id int,
        voucher_url text, status text, approved_by int, approved_at timestamptz, updated_at timestamptz,
        UNIQUE(source_module,source_id));
      CREATE FUNCTION ${schema}.ensure_site_cashflow_month(integer,date,integer) RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE VIEW ledger_entries AS SELECT id::text, site_id, date AS entry_date, source_module AS source_key,
        source_id, debit, credit, cash_type AS bucket, 'site'::text AS ledger_type
        FROM cash_flow_entries WHERE financial_transaction_posts('debit',status,cash_type,NULL)
          AND date BETWEEN DATE '1900-01-01' AND DATE '2100-12-31';
      INSERT INTO sites VALUES(1,'Test site',1),(2,'Other organization',2);
      INSERT INTO users(id,name,role) VALUES(1,'Submitting admin','admin'),(2,'Reviewing admin','admin');
      INSERT INTO members VALUES(1,'Partner A','9999999991',NULL),(2,'Land partner','9999999992',NULL),(3,'Unrelated partner','9999999993',NULL);
      INSERT INTO bank_accounts(id,site_id,name) VALUES(1,1,'Site one bank'),(2,2,'Site two bank');
      INSERT INTO site_partner_shares VALUES(1,1,50),(2,3,100);
      INSERT INTO farmers VALUES(1,1);
      INSERT INTO land_partner_shares VALUES(1,2);
      INSERT INTO cash_flow_entries(site_id,date,credit,debit,cash_type,source_module,source_id,status)
        VALUES(1,'2026-01-01',500,0,'cash','plot_payments',1,'approved'),
              (1,'2026-01-01',0,100,'cash','expenses',1,'approved');`);
    const isolatedQuery = (sql, args) => {
      if (typeof sql === 'object') return db.query(sql.text, sql.values);
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return Promise.resolve({ rows: [] });
      if (sql.includes('to_regclass($1)')) return Promise.resolve({ rows: [{ present: args[0] === 'public.partner_profit_payments' }] });
      if (sql.includes("to_regclass('public.'")) return Promise.resolve({ rows: [] });
      return db.query(sql, args);
    };
    const adapter = { query: isolatedQuery, release() {} };
    pool.query = adapter.query;
    pool.connect = async () => adapter;
    await up(pool);
    await migrateApprovals(pool);
    await up(pool);
    await migrateApprovals(pool);
    await db.query('ALTER TABLE partner_profit_payments ADD COLUMN tds_amount numeric NOT NULL DEFAULT 0, ADD COLUMN entry_transfer_id int');
    const input = { member_id: 1, amount: '30.25', date: '2026-01-15', payment_mode: 'CASH', request_id: randomUUID() };
    const first = await invoke(createPartnerPayment, { body: input });
    assert.equal(first.status, 201);
    assert.equal(first.body.payment.status, 'pending');
    const source = 'partner_profit_payment';
    const queue = query => invoke(listAllPending, { query: { site_id: '1', module: source }, ...query });
    const reviewer = { id: 2, role: 'admin', organization_id: 1 };
    const review = { user: reviewer, params: { id: String(first.body.payment.id) }, query: { source } };
    assert.deepEqual((await queue()).body.entries.map(entry => [entry.id, entry.source, entry.entity_name]),
      [[first.body.payment.id, source, 'Partner A']]);
    assert.equal((await queue({ user: { ...reviewer, organization_id: 2 } })).body.total, 0);
    assert.equal((await queue({ user: { ...reviewer, role: 'sub_admin' }, assignedApprovalsOnly: true })).body.total, 0);
    assert.equal((await invoke(approveEntry, { ...review, user: { ...reviewer, organization_id: 2 } })).status, 409);
    assert.equal((await invoke(approveEntry, { ...review, user: { ...reviewer, role: 'sub_admin' } })).status, 403);
    assert.equal(await getPartnerProfitPaid(1, '2026-03-01'), 0);
    assert.equal((await getSiteBalanceDetail(1, '2026-01-01', '2026-03-01')).siteBalance, 400);
    const retry = await invoke(createPartnerPayment, { body: input });
    assert.equal(retry.body.payment.id, first.body.payment.id);
    const conflict = await invoke(createPartnerPayment, { body: { ...input, amount: '31.25' } });
    assert.equal(conflict.status, 409);
    const foreignPartner = await invoke(createPartnerPayment, { body: { ...input, member_id: 3, request_id: randomUUID() } });
    assert.equal(foreignPartner.status, 400);
    const wrongBank = await invoke(createPartnerPayment, { body: { ...input, payment_mode: 'BANK', bank_account_id: 2, request_id: randomUUID() } });
    assert.equal(wrongBank.status, 400);
    const bank = await invoke(createPartnerPayment, { body: { ...input, member_id: 2, amount: '40.50', date: '2026-02-01', payment_mode: 'UPI', bank_account_id: 1, request_id: randomUUID() } });
    assert.equal(bank.status, 201);
    assert.equal((await queue()).body.total, 2);
    assert.equal((await invoke(approveEntry, review)).body.entry.approved_by, reviewer.id);
    assert.equal((await invoke(approveEntry, review)).status, 409);
    assert.equal((await invoke(bulkApprove, { user: reviewer, body: { items: [{ id: bank.body.payment.id, source }] } })).body.count, 1);
    assert.equal((await queue()).body.total, 0);
    assert.deepEqual((await db.query("SELECT DISTINCT approved_by FROM cash_flow_entries WHERE source_module='partner_profit_payments'")).rows,
      [{ approved_by: reviewer.id }]);
    const submittedHistory = () => invoke(listRequestHistory, { user: reviewer, query: { site_id: '1', source } });
    assert.equal((await submittedHistory()).body.total, 2);
    const edited = await invoke(updatePartnerPayment, {
      params: { id: '1', paymentId: String(first.body.payment.id) },
      body: { amount: '35.25', date: '2026-01-16', payment_mode: 'NEFT', bank_account_id: 1, bank_reference: 'CORRECTED-REF', remarks: 'Corrected payment' },
    });
    assert.equal(edited.status, 200);
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM cash_flow_entries WHERE source_module='partner_profit_payments'")).rows[0].n, 2);
    assert.equal((await db.query("SELECT bank_account_id FROM cash_flow_entries WHERE source_module='partner_profit_payments' AND source_id=$1", [bank.body.payment.id])).rows[0].bank_account_id, 1);
    const mirroredEdit = (await db.query("SELECT date::text AS date, debit::float AS debit, cash_type, bank_account_id, remarks FROM cash_flow_entries WHERE source_module='partner_profit_payments' AND source_id=$1", [first.body.payment.id])).rows[0];
    assert.deepEqual(mirroredEdit, { date: '2026-01-16', debit: 35.25, cash_type: 'bank', bank_account_id: 1, remarks: 'CORRECTED-REF · Corrected payment' });
    assert.equal(await getPartnerProfitPaid(1, '2026-03-01'), 75.75);
    assert.equal(await getPartnerProfitPaid(1, '2026-02-01'), 35.25, 'end date is exclusive');
    assert.equal(await getPartnerProfitPaid(2, '2026-03-01'), 0, 'site scope cannot leak');
    assert.equal(await getRunningExpense(1, '2026-03-01'), 100);
    assert.equal((await getExpenseBreakdown(1, '2026-01-01', '2026-03-01')).total, 100);
    assert.equal((await getSiteBalanceDetail(1, '2026-01-01', '2026-03-01')).siteBalance, 324.25);
    assert.equal((await partnerPaidByMember(1, '2026-03-01')).reduce((sum, row) => sum + row.paid, 0), 75.75);
    await db.query('DELETE FROM site_partner_shares WHERE site_id=1');
    assert.ok((await paymentPartners(1)).some((row) => row.id === 1), 'history retains a recipient after their split is removed');
    const history = await invoke(listPartnerPayments, { query: { end: '2026-02-01' } });
    assert.equal(history.body.entries.length, 1);
    assert.equal(history.body.entries[0].posted_amount, 35.25);
    const voidReq = { params: { id: '1', paymentId: String(first.body.payment.id) }, body: { reason: 'Duplicate entered outside this request' } };
    assert.equal((await invoke(voidPartnerPayment, voidReq)).status, 200);
    assert.equal((await invoke(voidPartnerPayment, voidReq)).status, 409);
    assert.equal((await invoke(createPartnerPayment, { body: input })).status, 409, 'a voided request cannot be replayed as paid');
    assert.equal(await getPartnerProfitPaid(1, '2026-03-01'), 40.50);
    assert.equal(await getRunningExpense(1, '2026-03-01'), 100);
    assert.equal((await getSiteBalanceDetail(1, '2026-01-01', '2026-03-01')).siteBalance, 359.50);
    const finalHistory = await invoke(listPartnerPayments, {});
    assert.equal(finalHistory.body.entries.length, 2);
    const voided = finalHistory.body.entries.find((entry) => entry.status === 'rejected');
    assert.equal(voided.posted_amount, 0);
    assert.ok(voided.void_reason);
    assert.equal((await invoke(deletePartnerPayment, { params: { id: '1', paymentId: String(bank.body.payment.id) } })).status, 200);
    assert.equal(await getPartnerProfitPaid(1, '2026-03-01'), 0);
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM cash_flow_entries WHERE source_module='partner_profit_payments'")).rows[0].n, 1, 'delete removes its mirrored daybook row');
    const declineInput = { ...input, request_id: randomUUID() };
    const decline = await invoke(createPartnerPayment, { body: declineInput });
    assert.equal(decline.body.payment.status, 'pending');
    assert.equal((await invoke(rejectEntry, { ...review, params: { id: String(decline.body.payment.id) } })).body.entry.status, 'rejected');
    assert.equal((await invoke(createPartnerPayment, { body: declineInput })).status, 409);
    assert.equal(await getPartnerProfitPaid(1, '2026-03-01'), 0);
    assert.equal((await queue()).body.total, 0);
  } finally {
    forgetRelationProbes();
    pool.query = originalQuery; pool.connect = originalConnect;
    await db.query('ROLLBACK'); db.release(); await pool.end();
  }
});
