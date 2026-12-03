import { pathToFileURL } from 'node:url';
import pool from '../config/db.js';

export const VERSION = '263_partner_profit_payment_approvals';

export async function up(db = pool) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [VERSION]);
    const { rows: [migration] } = await client.query('SELECT version FROM app_schema_migrations WHERE version = $1', [VERSION]);
    if (migration) {
      await client.query('COMMIT');
      return;
    }
    await client.query(`
      ALTER TABLE partner_profit_payments
        ADD COLUMN IF NOT EXISTS approval_requested_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS assigned_admin_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      ALTER TABLE partner_profit_payments DROP CONSTRAINT IF EXISTS partner_profit_payments_status_check;
      ALTER TABLE partner_profit_payments ADD CONSTRAINT partner_profit_payments_status_check
        CHECK (status IN ('pending', 'approved', 'rejected'));
      CREATE INDEX IF NOT EXISTS idx_partner_profit_pending_by_site
        ON partner_profit_payments(site_id, date DESC, id DESC) WHERE status = 'pending';

      CREATE OR REPLACE FUNCTION sync_partner_profit_cashflow() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      DECLARE v_month_id INTEGER; v_name TEXT;
      BEGIN
        IF TG_OP = 'DELETE' THEN
          DELETE FROM cash_flow_entries WHERE source_module = 'partner_profit_payments' AND source_id = OLD.id;
          RETURN OLD;
        END IF;
        SELECT full_name INTO v_name FROM members WHERE id = NEW.member_id;
        v_month_id := ensure_site_cashflow_month(NEW.site_id, NEW.date, NEW.created_by);
        INSERT INTO cash_flow_entries (
          cash_flow_month_id, site_id, date, transaction_time, particular, debit, credit, cash_type,
          bank_account_id, remarks, created_by, source_module, source_id, voucher_url, status, approved_by, approved_at
        ) VALUES (
          v_month_id, NEW.site_id, NEW.date, NEW.transaction_time, LEFT('PARTNER PROFIT - ' || v_name, 500), NEW.amount, 0,
          cashflow_mode_bucket(NEW.payment_mode), NEW.bank_account_id,
          CONCAT_WS(' · ', NEW.bank_reference, NEW.remarks), NEW.created_by, 'partner_profit_payments', NEW.id,
          NEW.voucher_url, NEW.status,
          CASE WHEN NEW.status <> 'pending' THEN COALESCE(NEW.voided_by, NEW.approved_by, NEW.created_by) END,
          CASE WHEN NEW.status <> 'pending' THEN COALESCE(NEW.voided_at, NEW.approved_at, NEW.created_at) END
        ) ON CONFLICT (source_module, source_id) DO UPDATE SET
          cash_flow_month_id = EXCLUDED.cash_flow_month_id, site_id = EXCLUDED.site_id,
          date = EXCLUDED.date, transaction_time = EXCLUDED.transaction_time,
          particular = EXCLUDED.particular, debit = EXCLUDED.debit, credit = EXCLUDED.credit,
          cash_type = EXCLUDED.cash_type, bank_account_id = EXCLUDED.bank_account_id,
          remarks = EXCLUDED.remarks, voucher_url = EXCLUDED.voucher_url,
          status = EXCLUDED.status, approved_by = EXCLUDED.approved_by,
          approved_at = EXCLUDED.approved_at, updated_at = NOW();
        RETURN NEW;
      END;
      $$;
    `);
    await client.query('INSERT INTO app_schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING', [VERSION]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  up().then(() => console.log('Partner profit payment approvals are ready'))
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
