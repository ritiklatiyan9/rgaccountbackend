import { createHash } from 'node:crypto';
import pool from '../config/db.js';
import { deletePlotDoc, getPlotDocUrl, isS3Enabled, uploadPlotDoc } from '../utils/plotDocStorage.js';

export const AGREEMENT_PRINT_TYPES = new Set(['with-payment', 'just-agreement']);
export const MAX_AGREEMENT_PRINT_BYTES = 20 * 1024 * 1024;

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const isAdmin = actor => actor?.role === 'admin' || actor?.role === 'super_admin';
const positiveId = value => /^[1-9]\d{0,9}$/.test(String(value ?? '')) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const COLUMNS = `id, plot_id, version, agreement_type, agreement_no, allottee_name, file_size, file_sha256,
  created_by, created_by_name, created_at`;

// The shop must belong to the actor's organisation; a sub-admin must also be
// assigned to its site. Routes already require plot_payments read.
async function accessibleShop(actor, rawPlotId, db) {
  const plotId = positiveId(rawPlotId);
  if (!plotId) throw fail('Select a valid shop.');
  const { rows: [shop] } = await db.query(
    `SELECT p.id, p.site_id, p.plot_no, s.organization_id FROM plots p JOIN sites s ON s.id = p.site_id
     WHERE p.id = $1 AND s.organization_id = $2
       AND ($3::boolean OR EXISTS (SELECT 1 FROM user_sites us WHERE us.user_id = $4 AND us.site_id = p.site_id))`,
    [plotId, actor.organization_id, isAdmin(actor), actor.id],
  );
  if (!shop) throw fail('Shop not found.', 404);
  return shop;
}

// Copies are the record of what was printed, so they go to S3 only.
export async function storeAgreementCopy(buffer, shop) {
  if (!isS3Enabled()) throw fail('Agreement copies cannot be saved: AWS storage is not configured.', 503);
  return uploadPlotDoc(buffer, `shop-${shop.plot_no}-agreement.pdf`, 'application/pdf', 'shop_agreements');
}

export async function listAgreementPrints(actor, rawPlotId, db = pool) {
  const shop = await accessibleShop(actor, rawPlotId, db);
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM shop_agreement_prints WHERE plot_id = $1 ORDER BY version DESC`, [shop.id]);
  return rows;
}

// Saves the exact PDF being printed and gives it the shop's next copy number.
// A reprint (for example after a mistake) is a new copy; nothing is replaced.
export async function recordAgreementPrint(actor, rawPlotId, body = {}, file = null, db = pool, store = storeAgreementCopy, discard = deletePlotDoc) {
  const shop = await accessibleShop(actor, rawPlotId, db);
  if (!AGREEMENT_PRINT_TYPES.has(body.agreement_type)) throw fail('Choose the agreement type.');
  const text = (value, label) => {
    const cleaned = String(value ?? '').trim();
    if (cleaned.length > 200) throw fail(`Enter up to 200 characters for the ${label}.`);
    return cleaned;
  };
  const agreementNo = text(body.agreement_no, 'agreement number');
  const allottee = text(body.allottee_name, 'allottee name');
  const bytes = file?.buffer;
  if (!bytes?.length || bytes.length > MAX_AGREEMENT_PRINT_BYTES || bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw fail('Attach the agreement PDF.');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // Upload first so a timeline entry always has its copy.
  const key = await store(bytes, shop);
  try {
    // Two prints of one shop at the same moment race for the same number;
    // the unique (plot_id, version) makes the loser take the next one.
    for (let attempt = 0; ; attempt++) {
      try {
        const { rows: [print] } = await db.query(
          `INSERT INTO shop_agreement_prints (organization_id, site_id, plot_id, version, agreement_type, agreement_no,
             allottee_name, file_key, file_size, file_sha256, created_by, created_by_name)
           SELECT $1::int, $2::int, $3::int, COALESCE(MAX(version), 0) + 1, $4::text, $5::text, $6::text, $7::text,
                  $8::int, $9::text, $10::int, $11::text
             FROM shop_agreement_prints WHERE plot_id = $3::int
           RETURNING ${COLUMNS}`,
          [shop.organization_id, shop.site_id, shop.id, body.agreement_type, agreementNo, allottee, key,
            bytes.length, sha256, actor.id, String(actor.name || '').slice(0, 200)],
        );
        return print;
      } catch (error) {
        if (error.code !== '23505' || attempt >= 4) throw error;
      }
    }
  } catch (error) {
    await discard(key).catch(() => {});
    throw error;
  }
}

export async function agreementPrintFileUrl(actor, rawPlotId, rawPrintId, db = pool, sign = getPlotDocUrl) {
  const shop = await accessibleShop(actor, rawPlotId, db);
  const printId = positiveId(rawPrintId);
  if (!printId) throw fail('Select a saved copy.');
  const { rows: [print] } = await db.query('SELECT file_key FROM shop_agreement_prints WHERE id = $1 AND plot_id = $2', [printId, shop.id]);
  if (!print) throw fail('Saved copy not found.', 404);
  const url = await sign(print.file_key);
  if (!url) throw fail('The saved copy is unavailable right now.', 503);
  return url;
}
