import { pathToFileURL } from 'node:url';
import pool from '../config/db.js';

export const VERSION = '264_shop_sale_transfers';

// Booking IDs are kept as historical references. A resale or rebooking must
// never move a transfer case to the new booking for the same shop number.
export const migrationSql = `
CREATE TABLE IF NOT EXISTS shop_sale_transfers (
  id serial PRIMARY KEY,
  plot_id integer NOT NULL UNIQUE,
  site_id integer NOT NULL,
  organization_id integer NOT NULL,
  shop jsonb NOT NULL,
  details jsonb NOT NULL,
  milestones jsonb NOT NULL DEFAULT '{}',
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS shop_sale_transfer_events (
  id serial PRIMARY KEY,
  plot_id integer NOT NULL,
  site_id integer NOT NULL,
  action text NOT NULL CHECK (action IN ('RESALE_RECORDED', 'TRANSFER_CREATED', 'DETAILS_UPDATED', 'MILESTONE_UPDATED')),
  stage text CHECK (stage IN ('APPLICATION_RECEIVED', 'DOCUMENTS_VERIFIED', 'AGREEMENT_SIGNED', 'COMPANY_ENDORSED', 'COMPLETED')),
  due_date date,
  completed_date date,
  notes text NOT NULL DEFAULT '',
  actor_id integer,
  actor_name text NOT NULL DEFAULT '',
  details_snapshot jsonb,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((action = 'MILESTONE_UPDATED') = (stage IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS shop_sale_transfer_events_plot_idx
  ON shop_sale_transfer_events (plot_id, site_id, id);

CREATE OR REPLACE FUNCTION record_shop_sale_transfer_resale() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor_context text := current_setting('accounts.sale_transfer_actor', true);
  changed_by integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF upper(btrim(OLD.status)) = 'RESALE' THEN RETURN NEW; END IF;
    IF split_part(actor_context, ':', 1) = NEW.id::text THEN
      changed_by := NULLIF(split_part(actor_context, ':', 2), '')::integer;
    END IF;
  ELSE
    changed_by := NEW.created_by;
  END IF;
  INSERT INTO shop_sale_transfer_events (plot_id, site_id, action, actor_id, actor_name)
  VALUES (NEW.id, NEW.site_id, 'RESALE_RECORDED', changed_by,
    COALESCE((SELECT name FROM users WHERE id = changed_by), ''));
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS record_shop_sale_transfer_resale ON plots;
CREATE TRIGGER record_shop_sale_transfer_resale
  AFTER INSERT OR UPDATE OF status ON plots
  FOR EACH ROW WHEN (NEW.unit_type = 'shop' AND upper(btrim(NEW.status)) = 'RESALE')
  EXECUTE FUNCTION record_shop_sale_transfer_resale();
`;

export async function up(database = pool) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [VERSION]);
    const { rows: [installed] } = await client.query(
      `SELECT to_regclass('shop_sale_transfers') IS NOT NULL
        AND to_regclass('shop_sale_transfer_events') IS NOT NULL
        AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'plots'::regclass
          AND tgname = 'record_shop_sale_transfer_resale') AS ready`,
    );
    if (!installed.ready) {
      await client.query(migrationSql);
      await client.query('INSERT INTO app_schema_migrations(version) VALUES ($1) ON CONFLICT DO NOTHING', [VERSION]);
    }
    await client.query('COMMIT');
    return !installed.ready;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  up().then(applied => console.log(applied ? 'Shop sale transfer workflow installed' : 'Shop sale transfer workflow already installed'))
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
