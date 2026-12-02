import { pathToFileURL } from 'node:url';
import pool from '../config/db.js';

export const VERSION = '262_naya_website_shop_webhooks';
export const migrationSql = `
CREATE TABLE public.naya_website_shop_webhook_events (
  id text PRIMARY KEY,
  order_id text,
  payment_id text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (order_id IS NOT NULL OR payment_id IS NOT NULL)
);
CREATE INDEX naya_shop_webhook_due ON public.naya_website_shop_webhook_events(next_attempt_at)
  WHERE processed_at IS NULL;
`;

export async function up(database = pool) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [VERSION]);
    const existing = await client.query('SELECT 1 FROM app_schema_migrations WHERE version = $1', [VERSION]);
    if (!existing.rows.length) {
      await client.query(migrationSql);
      await client.query('INSERT INTO app_schema_migrations(version) VALUES ($1)', [VERSION]);
    }
    await client.query('COMMIT');
    return !existing.rows.length;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  up().then(applied => console.log(applied ? 'Naya Baazar webhook queue applied' : 'Naya Baazar webhook queue is current'))
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
