import { isDeepStrictEqual } from 'node:util';
import pool from '../config/db.js';

export const SALE_TRANSFER_STAGES = [
  'APPLICATION_RECEIVED', 'DOCUMENTS_VERIFIED', 'AGREEMENT_SIGNED', 'COMPANY_ENDORSED', 'COMPLETED',
];

const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const workspaceAdmin = actor => ['admin', 'super_admin'].includes(actor.role);
const isShop = plot => plot.unit_type === 'shop';
const isEligible = plot => isShop(plot) && String(plot.status || '').trim().toUpperCase() === 'RESALE';
const transferColumns = 'id, plot_id, revision, shop, details, milestones, created_at, updated_at';

function positiveId(value, label) {
  if (!/^[1-9]\d{0,9}$/.test(String(value ?? '')) || Number(value) > 2147483647) fail(`Select a valid ${label}.`);
  return Number(value);
}

function text(value, label, max = 200) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) {
    fail(`Enter up to ${max} characters for ${label}.`);
  }
  return value.trim();
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`Enter ${label}.`);
  return value;
}

const isValidDate = value => typeof value === 'string' && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function date(value, label) {
  const cleaned = text(value, label, 10);
  if (!cleaned) return null;
  if (!isValidDate(cleaned)) fail(`Enter a valid ${label}.`);
  return cleaned;
}

function amount(value, label) {
  if (value == null || value === '') return null;
  const match = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!['number', 'string'].includes(typeof value) || !match) {
    fail(`Enter a non-negative ${label} with up to two decimal places.`);
  }
  const [, rupees, paise = ''] = match;
  return `${Number(rupees)}.${paise.padEnd(2, '0')}`;
}

function party(input = {}, previous = {}) {
  const fields = { ...previous, ...object(input, 'party details') };
  return {
    name: text(fields.name, 'party name'),
    relationship: text(fields.relationship, 'parent or spouse name'),
    address: text(fields.address, 'party address', 600),
    phone: text(fields.phone, 'party phone', 40),
  };
}

function normalizeDetails(input, previous = {}) {
  const fields = { ...previous, ...object(input, 'transfer details') };
  const result = {
    agreement_date: date(fields.agreement_date, 'transfer agreement date'),
    agreement_place: text(fields.agreement_place, 'agreement place'),
    prior_agreement_no: text(fields.prior_agreement_no, 'original agreement number'),
    prior_agreement_date: date(fields.prior_agreement_date, 'original agreement date'),
    company_name: text(fields.company_name, 'company name'),
    consideration: amount(fields.consideration, 'private consideration'),
    paid_to_transferor: amount(fields.paid_to_transferor, 'amount paid to the transferor'),
    company_paid: amount(fields.company_paid, 'existing company payments'),
    company_due: amount(fields.company_due, 'company balance'),
    transfer_fee: amount(fields.transfer_fee, 'transfer fee'),
    terms: text(fields.terms, 'additional terms', 3000),
    transferor: party(input.transferor, previous.transferor),
    transferee: party(input.transferee, previous.transferee),
  };
  if (result.prior_agreement_date && result.agreement_date && result.prior_agreement_date > result.agreement_date) {
    fail('The original agreement date must be on or before the transfer agreement date.');
  }
  if (result.consideration !== null && result.paid_to_transferor !== null
      && Number(result.paid_to_transferor) > Number(result.consideration)) {
    fail('The amount paid to the transferor cannot exceed the private consideration.');
  }
  return result;
}

async function accessiblePlot(actor, rawPlotId, db, lock = false) {
  const plotId = positiveId(rawPlotId, 'shop');
  const { rows: [plot] } = await db.query(
    `SELECT p.id, p.site_id, p.plot_no, p.block, p.unit_type, p.status, p.buyer_name,
       p.plot_size::text AS plot_size, NULLIF(p.sale_price, 0)::text AS sale_price,
       to_char(p.booking_date, 'YYYY-MM-DD') AS booking_date, p.unit_details, s.name AS project_name,
       s.organization_id, s.project_profile->>'promoter_name' AS company_name
     FROM plots p JOIN sites s ON s.id = p.site_id
     WHERE p.id = $1 AND s.organization_id = $2
       AND ($3::boolean OR EXISTS (SELECT 1 FROM user_sites us WHERE us.user_id = $4 AND us.site_id = p.site_id))
     ${lock ? 'FOR UPDATE OF p' : ''}`,
    [plotId, actor.organization_id, workspaceAdmin(actor), actor.id],
  );
  if (!plot) fail('Shop not found.', 404);
  return plot;
}

function defaultsFor(plot) {
  const unit = plot.unit_details || {};
  const details = normalizeDetails({
    company_name: String(plot.company_name || '').slice(0, 200),
    transferor: { name: String(plot.buyer_name || '').slice(0, 200) },
    prior_agreement_date: isValidDate(unit.agreement_date) ? unit.agreement_date : null,
  });
  return {
    details,
    shop: {
      plot_no: plot.plot_no,
      block: plot.block || '',
      floor: unit.floor || '',
      dimensions: unit.dimensions_ft || '',
      area_sqft: plot.plot_size,
      project_name: plot.project_name,
      allotment_no: unit.allotment_no || '',
      booking_date: plot.booking_date,
      sale_price: plot.sale_price,
    },
  };
}

async function loadTransfer(plot, db) {
  const { rows: [record] } = await db.query(
    `SELECT ${transferColumns}, COALESCE((
       SELECT jsonb_agg(jsonb_build_object(
         'id', e.id, 'action', e.action, 'stage', e.stage, 'due_date', e.due_date,
         'completed_date', e.completed_date, 'notes', e.notes, 'actor_id', e.actor_id,
         'actor_name', e.actor_name, 'occurred_at', e.occurred_at
       ) ORDER BY e.id) FROM shop_sale_transfer_events e
       WHERE e.plot_id = t.plot_id AND e.site_id = t.site_id
     ), '[]'::jsonb) AS timeline
     FROM shop_sale_transfers t WHERE t.plot_id = $1 AND t.site_id = $2 AND t.organization_id = $3`,
    [plot.id, plot.site_id, plot.organization_id],
  );
  if (!record) return null;
  return {
    ...record,
    milestones: SALE_TRANSFER_STAGES.map(stage => ({
      stage, due_date: null, completed_date: null, notes: '', ...record.milestones[stage],
    })),
  };
}

export async function listSaleTransfers(actor, plotId, db = pool) {
  const plot = await accessiblePlot(actor, plotId, db);
  const transfer = isShop(plot) ? await loadTransfer(plot, db) : null;
  return { eligible: isEligible(plot), defaults: isShop(plot) ? defaultsFor(plot) : null, transfers: transfer ? [transfer] : [] };
}

export async function listSaleTransferShops(actor, rawSiteId, db = pool) {
  const siteId = positiveId(rawSiteId, 'project');
  const { rows } = await db.query(
    `SELECT shop.* FROM sites s
     LEFT JOIN LATERAL (
       SELECT p.id, p.plot_no, p.unit_type, p.unit_details, p.block, p.buyer_name, p.status, p.plot_tag,
         t.id AS transfer_id, t.milestones->'COMPLETED'->>'completed_date' AS completed_date,
         t.updated_at
       FROM plots p
       LEFT JOIN shop_sale_transfers t
         ON t.plot_id = p.id AND t.site_id = p.site_id AND t.organization_id = s.organization_id
       WHERE p.site_id = s.id AND p.unit_type = 'shop'
         AND (upper(btrim(p.status)) = 'RESALE' OR t.id IS NOT NULL)
     ) shop ON true
     WHERE s.id = $1 AND s.organization_id = $2
       AND ($3::boolean OR EXISTS (SELECT 1 FROM user_sites us WHERE us.user_id = $4 AND us.site_id = s.id))
     ORDER BY shop.plot_no, shop.id`,
    [siteId, actor.organization_id, workspaceAdmin(actor), actor.id],
  );
  if (!rows.length) fail('Project not found.', 404);
  return { shops: rows.filter(shop => shop.id !== null) };
}

async function writeTransfer(actor, plotId, db, operation) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const plot = await accessiblePlot(actor, plotId, client, true);
    if (!isEligible(plot)) fail('Sale transfers can be edited while the shop is marked RESALE.', 409);
    await operation(plot, client);
    const transfer = await loadTransfer(plot, client);
    await client.query('COMMIT');
    return transfer;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function addEvent(client, plot, actor, action, milestone = {}, details = null) {
  const { stage = null, due_date = null, completed_date = null, notes = '' } = milestone;
  await client.query(
    `INSERT INTO shop_sale_transfer_events
      (plot_id, site_id, action, stage, due_date, completed_date, notes, actor_id, actor_name, details_snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [plot.id, plot.site_id, action, stage, due_date, completed_date, notes, actor.id, actor.name || '', details],
  );
}

export async function createSaleTransfer(actor, plotId, body, db = pool) {
  return writeTransfer(actor, plotId, db, async (plot, client) => {
    const defaults = defaultsFor(plot);
    const details = normalizeDetails(body?.details, defaults.details);
    if (!details.transferor.name) fail('Enter the current allottee’s name to save the transfer.');
    const { rows } = await client.query(
      `INSERT INTO shop_sale_transfers (plot_id, site_id, organization_id, shop, details)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (plot_id) DO NOTHING RETURNING id`,
      [plot.id, plot.site_id, plot.organization_id, defaults.shop, details],
    );
    if (!rows.length) fail('A transfer already exists for this booking. Refresh to open it.', 409);
    await client.query(
      `INSERT INTO shop_sale_transfer_events (plot_id, site_id, action, notes)
       SELECT $1, $2, 'RESALE_RECORDED', 'Shop was already marked RESALE when this transfer was created.'
       WHERE NOT EXISTS (SELECT 1 FROM shop_sale_transfer_events
         WHERE plot_id = $1 AND site_id = $2 AND action = 'RESALE_RECORDED')`,
      [plot.id, plot.site_id],
    );
    await addEvent(client, plot, actor, 'TRANSFER_CREATED', {}, details);
  });
}

async function requireTransferRevision(client, plot, rawTransferId, rawRevision) {
  const transferId = positiveId(rawTransferId, 'transfer');
  const revision = positiveId(rawRevision, 'transfer revision');
  const { rows: [transfer] } = await client.query(
    `SELECT id, revision, details, milestones FROM shop_sale_transfers
     WHERE id = $1 AND plot_id = $2 AND site_id = $3 AND organization_id = $4 FOR UPDATE`,
    [transferId, plot.id, plot.site_id, plot.organization_id],
  );
  if (!transfer) fail('Transfer not found for this shop booking.', 404);
  if (transfer.revision !== revision) fail('This transfer changed. Refresh it before saving.', 409);
  return transfer;
}

export async function updateSaleTransfer(actor, plotId, transferId, body, db = pool) {
  return writeTransfer(actor, plotId, db, async (plot, client) => {
    const transfer = await requireTransferRevision(client, plot, transferId, body?.revision);
    const details = normalizeDetails(body?.details, transfer.details);
    if (!details.transferor.name) fail('Enter the current allottee’s name to save the transfer.');
    if (isDeepStrictEqual(details, transfer.details)) return;
    await client.query(
      'UPDATE shop_sale_transfers SET details = $2, revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1',
      [transfer.id, details],
    );
    await addEvent(client, plot, actor, 'DETAILS_UPDATED', {}, details);
  });
}

export async function updateSaleTransferMilestone(actor, plotId, transferId, stage, body, db = pool) {
  if (!SALE_TRANSFER_STAGES.includes(stage)) fail('Choose a valid transfer milestone.');
  const milestone = {
    stage,
    due_date: date(body?.due_date, 'target date'),
    completed_date: date(body?.completed_date, 'completion date'),
    notes: text(body?.notes, 'milestone notes', 1500),
  };
  return writeTransfer(actor, plotId, db, async (plot, client) => {
    const transfer = await requireTransferRevision(client, plot, transferId, body?.revision);
    const previous = transfer.milestones[stage] || { stage, due_date: null, completed_date: null, notes: '' };
    if (isDeepStrictEqual(milestone, previous)) return;
    await client.query(
      'UPDATE shop_sale_transfers SET milestones = $2, revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1',
      [transfer.id, { ...transfer.milestones, [stage]: milestone }],
    );
    await addEvent(client, plot, actor, 'MILESTONE_UPDATED', milestone);
  });
}
