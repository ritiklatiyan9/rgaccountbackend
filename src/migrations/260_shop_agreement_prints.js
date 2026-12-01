import { pathToFileURL } from 'node:url';
import pool from '../config/db.js';

export const VERSION = '260_shop_agreement_prints';

// Agreement Studio print timeline: every printed shop agreement gets the next
// copy number for its shop, the exact PDF saved to S3, and who printed it.
// plot_id and created_by carry no foreign keys: a printed agreement stays on
// record after the shop row is deleted or rebooked, or the user removed, and
// neither deletion is blocked by it. created_by_name keeps who printed it.
export const migrationSql = `
CREATE TABLE IF NOT EXISTS shop_agreement_prints (
  id serial PRIMARY KEY,
  organization_id integer NOT NULL,
  site_id integer NOT NULL REFERENCES sites(id),
  plot_id integer NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  agreement_type text NOT NULL CHECK (agreement_type IN ('with-payment', 'just-agreement')),
  agreement_no text NOT NULL DEFAULT '' CHECK (length(agreement_no) <= 200),
  allottee_name text NOT NULL DEFAULT '' CHECK (length(allottee_name) <= 200),
  file_key text NOT NULL,
  file_size integer NOT NULL CHECK (file_size > 0),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  created_by integer NOT NULL,
  created_by_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plot_id, version)
);
`;

// Runs at startup. The table itself, not app_schema_migrations, decides.
export async function up(database = pool) {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [VERSION]);
    const missing = !(await client.query("SELECT to_regclass('shop_agreement_prints') AS t")).rows[0].t;
    if (missing) {
      await client.query(migrationSql);
      await client.query('INSERT INTO app_schema_migrations(version) SELECT $1 WHERE NOT EXISTS (SELECT 1 FROM app_schema_migrations WHERE version = $1)', [VERSION]);
    }
    await client.query('COMMIT');
    return missing;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  up().then(applied => console.log(applied ? 'Agreement print timeline installed' : 'Agreement print timeline already installed'))
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => pool.end());
}
