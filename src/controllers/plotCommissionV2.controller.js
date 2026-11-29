import { bookingHistoryRevision, commissionSettlementView } from '../services/plotBookingHistory.service.js';
import { attachModuleChequeDates, chequeStatusForPaymentEdit } from '../services/chequeDates.service.js';
import { vaultInsertColumns, vaultInsertValues, vaultUpdateSet } from '../services/loyaltyVaultContext.service.js';
import { transactionTimeForWrite } from '../services/transactionTime.service.js';
import asyncHandler from '../utils/asyncHandler.js';
import { getTdsWorkflow, commissionTdsModule, parsePaymentTds } from '../services/tdsWorkflow.service.js';
import { resolveTdsDeductee, resolvePaymentDeductee, TDS_DEDUCTEE_FIELDS } from '../services/tdsDeductee.service.js';
import { plotCommissionV2Model, plotCommissionPaymentModel } from '../models/PlotCommissionV2.model.js';
import { dayBookModel } from '../models/DayBook.model.js';
import pool from '../config/db.js';
import { buildVerifyUrl, ReceiptType } from '../utils/receiptToken.js';
import { canUserViewEntry, resolveEntryVisibility } from '../services/entryVisibility.service.js';
import { reverseApprovedImprestDebit } from '../services/imprestPosting.service.js';
import { transactionMovesMoney } from '../utils/transactionPosting.js';
import { assertAllocationSite, positiveId, replaceCommissionAllocations, commissionAllocationRevision } from '../services/commissionAllocations.service.js';
import permissionModel from '../models/Permission.model.js';
import { listCommissionReceivers } from '../services/commissionReceivers.service.js';

const commissionPaymentPostsSql = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `financial_transaction_posts(
    CASE WHEN ${p}amount < 0 THEN 'credit' ELSE 'debit' END,
    ${p}status, ${p}payment_mode, ${p}cheque_status
  )`;
};
const commissionPaymentMovesMoney = (payment) => transactionMovesMoney({
  direction: Number(payment?.amount) < 0 ? 'credit' : 'debit',
  status: payment?.status,
  paymentMode: payment?.payment_mode,
  chequeStatus: payment?.cheque_status,
});

// A commission master belongs to exactly ONE subject (migration 155): a plot — Project
// Commission — or a land purchase (farmer) / land sale (land deal) — Land Commission.
// Payouts, approvals, cheques and the ledger mirror key off the payout row, so every
// subject shares them unchanged.
const SUBJECT_COLUMNS = { plot: 'plot_id', 'land-purchase': 'farmer_id', 'land-sale': 'land_deal_id' };
const subjectOf = (body) => {
  const given = Object.values(SUBJECT_COLUMNS)
    .map((column) => [column, parseInt(body[column])])
    .filter(([, value]) => Number.isInteger(value) && value > 0);
  return given.length === 1 ? { column: given[0][0], id: given[0][1] } : null;
};
const num = (v) => parseFloat(v) || 0;
export const assertCommissionSite = async (user, siteId) => {
  if (['admin', 'super_admin'].includes(user.role)) return;
  const { rows } = await pool.query('SELECT 1 FROM user_sites WHERE user_id=$1 AND site_id=$2', [user.id, siteId]);
  if (!rows.length) throw Object.assign(new Error('Access denied to this site'), { statusCode: 403 });
};
const areaText = (row) => (num(row.area_bigha) > 0 ? `${num(row.area_bigha).toLocaleString('en-IN', { maximumFractionDigits: 2 })} bigha`
  : num(row.area_gaz) > 0 ? `${num(row.area_gaz).toLocaleString('en-IN', { maximumFractionDigits: 2 })} gaz` : null);

// Commission list totals intentionally accept only dates the accounting ledger
// can represent. Validate the same range at the write boundary so a malformed
// year cannot appear paid in the detail view but disappear from the register.
const isValidLedgerDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1900 || year > 2100) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
};

/**
 * Helper: Auto-update commission status based on payment completion.
 * Single round-trip — derives the new status from the live SUM(amount + tds_amount) and
 * UPDATEs in one statement. Previously this was SELECT + UPDATE (2 RTTs).
 */
const autoUpdateCommissionStatus = async (commissionId, poolConn) => {
  try {
    await poolConn.query(
      `UPDATE plot_commissions_v2 pc
          SET status = CASE
                WHEN agg.total_paid >= COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) THEN 'Completed'
                WHEN agg.total_paid > 0 THEN 'Partial'
                ELSE 'Pending'
              END,
              updated_at = NOW()
        FROM (
          SELECT COALESCE(SUM(amount + tds_amount), 0) AS total_paid
          FROM plot_commission_payments
          WHERE plot_commission_id = $1
            AND ${commissionPaymentPostsSql()}
        ) agg
        WHERE pc.id = $1`,
      [commissionId]
    );
  } catch (err) {
    console.error('Error auto-updating commission status:', err);
    // Non-critical, don't fail the request
  }
};

/** Small organization directory for dealer pickers; every member type is eligible. */
export const getCommissionReceivers = asyncHandler(async (req, res) => {
  const siteId = positiveId(req.query.site_id);
  await assertAllocationSite(pool, req.user, siteId);
  const cursor = req.query.cursor == null || req.query.cursor === '' ? 0 : positiveId(req.query.cursor);
  const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 30));
  const query = String(req.query.q || '').trim().slice(0, 100);
  res.json(await listCommissionReceivers(pool, { organizationId: req.user.organization_id, siteId, cursor, limit, query }));
});

// The split editor needs only allocation metadata and immutable-history flags.
// Keep it independent of receipt signing, transaction visibility and resales.
export const getCommissionAllocations = asyncHandler(async (req, res) => {
  const siteId=positiveId(req.query.site_id), plotId=positiveId(req.query.plot_id);
  // The access check runs alongside the two reads (one round trip, not two);
  // nothing is returned unless it passes.
  const [,plotResult,agentsResult]=await Promise.all([
    assertAllocationSite(pool,req.user,siteId),
    pool.query(`SELECT p.id AS plot_id,p.site_id,p.plot_no,p.buyer_name,p.plot_size,p.plot_rate,p.plot_commission,
      to_jsonb(p)->>'approval_status' AS approval_status,to_jsonb(p)->>'assigned_admin_id' AS assigned_admin_id,to_jsonb(p)->>'status' AS status,to_jsonb(p)->>'buyer_member_id' AS buyer_member_id,to_jsonb(p)->>'booking_date' AS booking_date,
      to_jsonb(p)->>'updated_at' AS booking_revision_updated_at,to_jsonb(p)->>'booking_cancelled_at' AS booking_cancelled_at,
      to_jsonb(p)->>'cancellation_reason' AS cancellation_reason,to_jsonb(p)->>'booking_settlement_commission' AS booking_settlement_commission,
      to_jsonb(p)->>'previous_booking_plot_id' AS previous_booking_plot_id,
      COALESCE(to_jsonb(p)->>'unit_type','plot') AS unit_type FROM plots p WHERE p.id=$1 AND p.site_id=$2`,[plotId,siteId]),
    pool.query(`SELECT pc.id AS commission_id,pc.agent_id,m.full_name AS agent_name,m.phone AS agent_phone,
      pc.total_commission,pc.remarks,CASE WHEN to_jsonb(parent) ? 'approval_status' THEN COALESCE(to_jsonb(parent)->>'approval_status','pending') ELSE 'approved' END AS settlement_approval_status,to_jsonb(pc)->>'updated_at' AS revision_updated_at,to_jsonb(pc)->>'allocation_type' AS allocation_type,
      to_jsonb(pc)->>'allocation_value' AS allocation_value,to_jsonb(pc)->>'allocation_base' AS allocation_base,
      to_jsonb(pc)->>'settlement_commission' AS settlement_commission,to_jsonb(pc)->>'settled_at' AS settled_at,to_jsonb(pc)->>'settlement_reason' AS settlement_reason,
      COALESCE(SUM(p.amount) FILTER(WHERE financial_transaction_posts(CASE WHEN p.amount<0 THEN 'credit' ELSE 'debit' END,p.status,p.payment_mode,p.cheque_status)),0) AS received_amount,
      COALESCE(SUM(COALESCE(p.tds_amount,0)) FILTER(WHERE financial_transaction_posts(CASE WHEN p.amount<0 THEN 'credit' ELSE 'debit' END,p.status,p.payment_mode,p.cheque_status)),0) AS tds_amount,
      COALESCE(SUM(CASE WHEN p.amount>=0 OR financial_transaction_posts('credit',p.status,p.payment_mode,p.cheque_status) THEN p.amount+COALESCE(p.tds_amount,0) ELSE 0 END) FILTER(WHERE LOWER(COALESCE(p.status,'approved')) NOT IN ('rejected','cancelled','deleted','void','voided') AND UPPER(COALESCE(p.cheque_status,'')) NOT IN ('BOUNCED','RETURNED')),0) AS reserved_commission,
      COUNT(p.id)::int AS payment_history_count
      FROM plot_commissions_v2 pc JOIN members m ON m.id=pc.agent_id JOIN plots parent ON parent.id=pc.plot_id
      LEFT JOIN plot_commission_payments p ON p.plot_commission_id=pc.id
      WHERE pc.plot_id=$1 AND pc.site_id=$2 GROUP BY pc.id,m.id,parent.id ORDER BY pc.id`,[plotId,siteId]),
  ]);
  if(!plotResult.rows[0]) return res.status(404).json({message:'Plot or shop not found'});
  const agents=agentsResult.rows.map(row=>{
    const mapped={...row,...commissionSettlementView(row,row.received_amount,row.tds_amount),total_commission:num(row.total_commission),
      allocation_value:row.allocation_value==null?null:Number(row.allocation_value),allocation_base:row.allocation_base==null?null:num(row.allocation_base)};
    if(req.includeSettlementBalances!==true)for(const key of ['received_amount','tds_amount','total_paid','reserved_commission','recoverable_amount','tds_adjustment_due','balance','amount_due'])delete mapped[key];
    return mapped;
  });
  res.json({plot:plotResult.rows[0],booking_revision:bookingHistoryRevision(plotResult.rows[0],agentsResult.rows),revision:commissionAllocationRevision(plotResult.rows[0],agentsResult.rows),agents});
});

export const saveCommissionAllocations = asyncHandler(async (req, res) => {
  let canUpdate = ['admin','super_admin'].includes(req.user.role);
  if (!canUpdate) {
    const cached = req.user.permissionsByModule;
    const permission = cached instanceof Map && cached.has('commissions') ? cached.get('commissions')
      : await permissionModel.getPermission(req.user.id, 'commissions');
    canUpdate = permission?.can_update === true;
  }
  const payload = await replaceCommissionAllocations(pool, req.user, req.body, { canUpdate });
  res.status(201).json({ ...payload, message: 'Dealer commission breakdown saved' });
});

/**
 * GET /plot-commission/plots
 * Load plots from plot payments module that belong to the site.
 */
export const getPlotsForCommission = asyncHandler(async (req, res) => {
  const { site_id } = req.query;
  if (!site_id) return res.status(400).json({ message: 'site_id is required' });

  await assertAllocationSite(pool, req.user, positiveId(site_id));

  const query = `
    SELECT p.id, p.plot_no, p.plot_size, p.plot_rate, p.buyer_name, p.block, p.plot_tag,
           COALESCE(to_jsonb(p)->>'unit_type','plot') AS unit_type, p.plot_commission
    FROM plots p
    WHERE p.site_id = $1
    ORDER BY p.plot_no ASC
  `;
  const result = await pool.query(query, [parseInt(site_id)]);
  
  res.json({ plots: result.rows });
});

/**
 * POST /plot-commission/create
 * Create new commission linked to a plot.
 */
export const createPlotCommission = asyncHandler(async (req, res) => {
  const { site_id, agent_id, total_commission, remarks } = req.body;
  const subject = subjectOf(req.body);

  if (!site_id || !subject || !agent_id || !total_commission) {
    return res.status(400).json({ message: 'site_id, agent_id, total_commission and exactly one of plot_id / farmer_id / land_deal_id are required' });
  }
  const agentIdInt = parseInt(agent_id);
  const siteIdInt = parseInt(site_id);

  // A land subject must live on this site (plots are checked by the plot flow itself).
  if (subject.column !== 'plot_id') {
    const table = subject.column === 'farmer_id' ? 'farmers' : 'land_deals';
    const { rows } = await pool.query(`SELECT site_id FROM ${table} WHERE id = $1`, [subject.id]);
    if (!rows[0]) return res.status(404).json({ message: 'That land record no longer exists' });
    if (Number(rows[0].site_id) !== siteIdInt) return res.status(400).json({ message: 'That land belongs to another site' });
  }

  // Single-round-trip duplicate check: try the INSERT optimistically inside
  // a CTE and let it return 0 rows if the (subject, agent) pair already
  // exists. Saves one round-trip vs the previous SELECT-then-INSERT.
  const result = await pool.query(
    `WITH existing AS (
       SELECT 1 FROM plot_commissions_v2
        WHERE ${subject.column} = $1 AND agent_id = $2
        LIMIT 1
     ),
     ins AS (
       INSERT INTO plot_commissions_v2 (
         site_id, ${subject.column}, agent_id, total_commission, remarks, status, created_by
       )
       SELECT $3, $1, $2, $4, $5, 'Pending', $6
       WHERE NOT EXISTS (SELECT 1 FROM existing)
       RETURNING *
     )
     SELECT
       (SELECT row_to_json(ins) FROM ins) AS master,
       EXISTS (SELECT 1 FROM existing) AS dup`,
    [
      subject.id,
      agentIdInt,
      siteIdInt,
      parseFloat(total_commission),
      remarks ? remarks.trim() : null,
      req.user.id,
    ]
  );

  const row = result.rows[0];
  if (row.dup) {
    return res.status(409).json({ message: 'This agent already has a commission on this record' });
  }
  res.status(201).json({ master: row.master, message: 'Commission created successfully' });
});

/**
 * GET /plot-commission/land?site_id=X
 * Every commission whose subject is a land purchase or a land sale — one row per
 * agent; the Land Commission page groups them by subject.
 */
export const listLandCommissions = asyncHandler(async (req, res) => {
  const { site_id, date_from, date_to } = req.query;
  if (!site_id) return res.status(400).json({ message: 'site_id is required' });
  const validDate = (value) => value == null || /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!validDate(date_from) || !validDate(date_to) || (date_from && date_to && date_from > date_to)) {
    return res.status(400).json({ message: 'Invalid date range' });
  }
  const { rows } = await pool.query(
    `SELECT pc.id, pc.site_id, pc.farmer_id, pc.land_deal_id, pc.agent_id, pc.total_commission, pc.remarks, pc.status, pc.created_at,
            CASE WHEN pc.farmer_id IS NOT NULL THEN 'land-purchase' ELSE 'land-sale' END AS kind,
            COALESCE(pc.farmer_id, pc.land_deal_id) AS subject_id,
            COALESCE(f.name, d.buyer_name) AS subject_name,
            COALESCE(f.phone, d.buyer_phone) AS subject_phone,
            CASE WHEN pc.farmer_id IS NOT NULL THEN f.total_amount ELSE d.sale_amount END AS subject_amount,
            df.name AS land_name, d.deal_date, d.status AS deal_status,
            COALESCE(f.land_size_bigha, d.area_bigha) AS area_bigha, COALESCE(f.land_size_gaz, d.area_gaz) AS area_gaz,
            m.full_name AS agent_name, m.phone AS agent_phone,
            COALESCE(SUM(pcp.amount + pcp.tds_amount), 0) AS lifetime_paid,
            COALESCE(SUM(pcp.amount + pcp.tds_amount) FILTER (WHERE ($2::date IS NULL OR pcp.date >= $2::date) AND ($3::date IS NULL OR pcp.date <= $3::date)), 0) AS total_paid,
            COALESCE(SUM(pcp.amount) FILTER (WHERE ledger_bucket(pcp.payment_mode) = 'cash' AND ($2::date IS NULL OR pcp.date >= $2::date) AND ($3::date IS NULL OR pcp.date <= $3::date)), 0) AS cash_paid,
            COALESCE(SUM(pcp.amount) FILTER (WHERE ledger_bucket(pcp.payment_mode) <> 'cash' AND ($2::date IS NULL OR pcp.date >= $2::date) AND ($3::date IS NULL OR pcp.date <= $3::date)), 0) AS bank_paid,
            COUNT(pcp.id) FILTER (WHERE ($2::date IS NULL OR pcp.date >= $2::date) AND ($3::date IS NULL OR pcp.date <= $3::date))::int AS payment_count
       FROM plot_commissions_v2 pc
       JOIN members m ON m.id = pc.agent_id
       LEFT JOIN farmers f ON f.id = pc.farmer_id
       LEFT JOIN land_deals d ON d.id = pc.land_deal_id
       LEFT JOIN farmers df ON df.id = d.farmer_id
       LEFT JOIN plot_commission_payments pcp ON pcp.plot_commission_id = pc.id
            AND ${commissionPaymentPostsSql('pcp')}
            AND pcp.date BETWEEN DATE '1900-01-01' AND DATE '2100-12-31'
      WHERE pc.site_id = $1 AND pc.plot_id IS NULL
      GROUP BY pc.id, f.id, d.id, df.id, m.id
      ORDER BY pc.created_at DESC`,
    [parseInt(site_id), date_from || null, date_to || null],
  );
  res.json({ commissions: rows.map((r) => ({ ...r, area: areaText(r), total_commission: num(r.total_commission), subject_amount: num(r.subject_amount),
    total_paid: num(r.total_paid), lifetime_paid: num(r.lifetime_paid), cash_paid: num(r.cash_paid), bank_paid: num(r.bank_paid), balance: num(r.total_commission) - num(r.lifetime_paid) })) });
});

/**
 * GET /plot-commission/list
 * List commissions grouped by plot (one row per plot).
 */
export const listPlotCommissions = asyncHandler(async (req, res) => {
  const { site_id, date_from, date_to } = req.query;
  if (!site_id) return res.status(400).json({ message: 'site_id is required' });
  const validDate = (value) => value == null || /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!validDate(date_from) || !validDate(date_to) || (date_from && date_to && date_from > date_to)) {
    return res.status(400).json({ message: 'Invalid date range' });
  }

  const commissions = await plotCommissionV2Model.findBySiteIdGroupedByPlot(parseInt(site_id), pool, date_from || null, date_to || null);
  res.json({ commissions });
});

/**
 * GET /plot-commission/portfolio
 * One read-optimized row per broker commission across every site. This is kept
 * separate from the site register because the portfolio is broker-first and
 * includes plot purchases, land purchases and land sales in one result set.
 */
export const listAllSitesCommissions = asyncHandler(async (req, res) => {
  const { date_from, date_to } = req.query;
  const validDate = (value) => value == null || /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!validDate(date_from) || !validDate(date_to) || (date_from && date_to && date_from > date_to)) {
    return res.status(400).json({ message: 'Invalid date range' });
  }
  const entryVisibility = await resolveEntryVisibility(req.user, 'commissions', req.query.created_by);
  const { rows } = await pool.query(
    `WITH payment_rollup AS (
       SELECT pcp.plot_commission_id,
              COALESCE(SUM(pcp.amount + pcp.tds_amount), 0) AS lifetime_paid,
              COALESCE(SUM(pcp.amount + pcp.tds_amount) FILTER (WHERE ($1::date IS NULL OR pcp.date >= $1::date) AND ($2::date IS NULL OR pcp.date <= $2::date)), 0) AS total_paid,
              COALESCE(SUM(pcp.amount) FILTER (WHERE ledger_bucket(pcp.payment_mode) = 'cash' AND ($1::date IS NULL OR pcp.date >= $1::date) AND ($2::date IS NULL OR pcp.date <= $2::date)), 0) AS cash_paid,
              COALESCE(SUM(pcp.amount) FILTER (WHERE ledger_bucket(pcp.payment_mode) <> 'cash' AND ($1::date IS NULL OR pcp.date >= $1::date) AND ($2::date IS NULL OR pcp.date <= $2::date)), 0) AS bank_paid,
              COUNT(*) FILTER (WHERE ($1::date IS NULL OR pcp.date >= $1::date) AND ($2::date IS NULL OR pcp.date <= $2::date))::int AS payment_count,
              MAX(pcp.date) FILTER (WHERE ($1::date IS NULL OR pcp.date >= $1::date) AND ($2::date IS NULL OR pcp.date <= $2::date)) AS last_payment_date
         FROM plot_commission_payments pcp
        WHERE ${commissionPaymentPostsSql('pcp')}
          AND ($3::text IS NULL OR pcp.created_by = ANY(string_to_array($3::text, ',')::int[]))
          AND pcp.date BETWEEN DATE '1900-01-01' AND DATE '2100-12-31'
        GROUP BY pcp.plot_commission_id
     )
     SELECT pc.id AS commission_id, pc.site_id, s.name AS site_name,
            pc.agent_id, m.full_name AS agent_name, m.phone AS agent_phone, m.team AS agent_team,
            COALESCE(
              NULLIF(RIGHT(REGEXP_REPLACE(COALESCE(m.phone, ''), '[^0-9]', '', 'g'), 10), ''),
              'name:' || UPPER(BTRIM(m.full_name))
            ) AS broker_key,
            CASE WHEN pc.plot_id IS NOT NULL THEN 'plot'
                 WHEN pc.farmer_id IS NOT NULL THEN 'land-purchase'
                 ELSE 'land-sale' END AS subject_kind,
            COALESCE(pc.plot_id, pc.farmer_id, pc.land_deal_id) AS subject_id,
            pc.plot_id, pc.farmer_id, pc.land_deal_id,
            CASE WHEN pc.plot_id IS NOT NULL THEN 'Plot ' || COALESCE(p.plot_no, '—')
                 WHEN pc.farmer_id IS NOT NULL THEN COALESCE(f.name, 'Land purchase')
                 ELSE COALESCE(df.name, 'Land sale') END AS subject_name,
            CASE WHEN pc.plot_id IS NOT NULL THEN p.buyer_name
                 WHEN pc.farmer_id IS NOT NULL THEN f.name
                 ELSE d.buyer_name END AS counterparty,
            p.plot_no, p.plot_size, p.status AS plot_status,
            pc.total_commission AS original_commission,
            CASE WHEN (CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END)='approved' THEN COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) ELSE pc.total_commission END AS total_commission,
            COALESCE(pr.lifetime_paid, 0) AS lifetime_paid,
            COALESCE(pr.total_paid, 0) AS total_paid,
            COALESCE(pr.cash_paid, 0) AS cash_paid,
            COALESCE(pr.bank_paid, 0) AS bank_paid,
            (CASE WHEN (CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END)='approved' THEN COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) ELSE pc.total_commission END) - COALESCE(pr.lifetime_paid, 0) AS balance,
            CASE WHEN COALESCE(pr.lifetime_paid, 0) > (CASE WHEN (CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END)='approved' THEN COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) ELSE pc.total_commission END) + 0.5 THEN 'Over Paid'
                 WHEN (CASE WHEN (CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END)='approved' THEN COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) ELSE pc.total_commission END) > 0 AND (CASE WHEN (CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END)='approved' THEN COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) ELSE pc.total_commission END) - COALESCE(pr.lifetime_paid, 0) <= 0.5 THEN 'Completed'
                 WHEN COALESCE(pr.lifetime_paid, 0) > 0.5 THEN 'Partial'
                 ELSE 'Pending' END AS settlement_status,
            COALESCE(pr.payment_count, 0)::int AS payment_count,
            pr.last_payment_date, pc.remarks, pc.created_at
       FROM plot_commissions_v2 pc
       JOIN sites s ON s.id = pc.site_id
       JOIN members m ON m.id = pc.agent_id
       LEFT JOIN plots p ON p.id = pc.plot_id
       LEFT JOIN farmers f ON f.id = pc.farmer_id
       LEFT JOIN land_deals d ON d.id = pc.land_deal_id
       LEFT JOIN farmers df ON df.id = d.farmer_id
       LEFT JOIN payment_rollup pr ON pr.plot_commission_id = pc.id
      WHERE s.include_in_overall -- sites switched off on the Sites page stay out
        AND ($4::int[] IS NULL OR pc.site_id = ANY($4::int[]))
      ORDER BY m.full_name ASC, s.name ASC, pc.created_at DESC, pc.id DESC`,
    [date_from || null, date_to || null, entryVisibility.creatorId, req.overallSiteIds ?? null],
  );

  res.json({ commissions: rows.map((item) => ({
    ...item,
    total_commission: num(item.total_commission),
    total_paid: num(item.total_paid),
    lifetime_paid: num(item.lifetime_paid),
    cash_paid: num(item.cash_paid),
    bank_paid: num(item.bank_paid),
    balance: num(item.balance),
  })) });
});

/**
 * GET /plot-commission/:id
 * Get single commission details and its payments.
 */
export const getPlotCommissionDetail = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const numId = parseInt(id);
  if (isNaN(numId)) return res.status(400).json({ message: 'Invalid commission ID' });
  const entryVisibility = await resolveEntryVisibility(req.user, 'commissions', req.query.created_by);
  
  const [master, payments] = await Promise.all([
    plotCommissionV2Model.findByIdWithDetails(numId, pool),
    plotCommissionPaymentModel.findByCommissionId(numId, pool, entryVisibility.creatorId)
  ]);

  if (!master) return res.status(404).json({ message: 'Commission not found' });

  await attachModuleChequeDates(payments, pool, 'plot_commission_payments', master.site_id);
  res.json({ master, payments, entryVisibility });
});

/**
 * GET /plot-commission/plot/:plotId
 * Get all commissions for a plot (agent history) with all their payments.
 * Used by the new detail page that groups by plot.
 */
export const plotDetail = async (numPlotId, numSiteId, entryVisibility) => {
  // Step 1: load commissions for the VIEWED booking (we need the IDs to fetch payments).
  const commissions = await plotCommissionV2Model.findAllCommissionsByPlotId(numPlotId, numSiteId, pool);

  // The viewed booking may legitimately have NO commission rows (e.g. a previous
  // owner of a resold plot whose agents were removed). We still render the plot
  // and its full timeline, so fall back to the plots table for plot-level meta
  // instead of 404-ing — otherwise opening a previous booking would error out.
  let plotMeta = commissions[0] || null;
  if (!plotMeta) {
    const metaRes = await pool.query(
      `SELECT p.id AS plot_id, p.plot_no, p.plot_size, p.plot_rate, p.buyer_name,
              p.commission_rate, p.plot_tag, COALESCE(to_jsonb(p)->>'unit_type','plot') AS unit_type, COALESCE(p.plot_commission, 0) AS plot_commission,
              s.name AS site_name, p.site_id, to_jsonb(p)->>'booking_cancelled_at' AS booking_cancelled_at,to_jsonb(p)->>'booking_settlement_commission' AS booking_settlement_commission
         FROM plots p JOIN sites s ON p.site_id = s.id
        WHERE p.id = $1 AND p.site_id = $2`,
      [numPlotId, numSiteId]
    );
    plotMeta = metaRes.rows[0] || null;
    if (!plotMeta) return null;
  }

  // Step 2: fire payments + site + timeline IN PARALLEL (was serial — 3 RTTs).
  const plotNoForPayments = plotMeta.plot_no;

  // Payments across EVERY booking of this plot_no (not just the current
  // booking) so the timeline can show each previous booking's payments inline.
  const allPaymentsPromise = pool.query(
    `SELECT pcp.*, u.name AS created_by_name, a.name AS approved_by_name,
            aa.name AS assigned_admin_name
       FROM plot_commission_payments pcp
       JOIN plot_commissions_v2 pc ON pcp.plot_commission_id = pc.id
       JOIN plots p ON pc.plot_id = p.id
       LEFT JOIN users u ON pcp.created_by = u.id
       LEFT JOIN users a ON pcp.approved_by = a.id
       LEFT JOIN users aa ON aa.id = pcp.assigned_admin_id
      WHERE p.plot_no = $1 AND pc.site_id = $2
        AND ($3::text IS NULL OR pcp.created_by = ANY(string_to_array($3::text, ',')::int[]))
      ORDER BY pcp.date DESC, pcp.created_at DESC`,
    [plotNoForPayments, numSiteId, entryVisibility.creatorId]
  );

  const sitePromise = pool.query(
    'SELECT name, city, state FROM sites WHERE id = $1',
    [numSiteId]
  );

  // We'll also kick off the timeline query in parallel using the plot_no
  // we already have on the plot meta.
  const plotNoForTimeline = plotMeta.plot_no;
  const timelinePromise = pool.query(
    `SELECT
       p.id AS plot_id, p.plot_no, p.buyer_name, p.plot_size, p.plot_rate, p.created_at AS plot_created_at,
       to_jsonb(p)->>'booking_cancelled_at' AS booking_cancelled_at,to_jsonb(p)->>'status' AS booking_status,
       COALESCE(p.plot_commission, 0) AS plot_commission,
       STRING_AGG(DISTINCT m.full_name, ', ' ORDER BY m.full_name) AS agent_names,
       CASE WHEN to_jsonb(p)->>'booking_cancelled_at' IS NOT NULL AND CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END='approved' THEN COALESCE((to_jsonb(p)->>'booking_settlement_commission')::numeric,0) ELSE COALESCE(NULLIF(COALESCE(p.plot_commission, 0), 0), MAX(pc.total_commission)) END AS total_commission,
       COALESCE(SUM(paid_agg.total_paid), 0) AS total_paid,
       COALESCE(SUM(paid_agg.total_paid_all), 0) AS total_paid_all,
       COALESCE(SUM(paid_agg.payment_count), 0) AS payment_count,
       COALESCE(MIN(pc.created_at), p.created_at) AS first_created,
       MAX(pc.created_at) AS last_created,
       MAX(pc.status) AS latest_status,
       COALESCE(
         JSON_AGG(JSON_BUILD_OBJECT(
           'commission_id', pc.id,
           'plot_id', p.id,
           'agent_id', pc.agent_id,
           'agent_name', m.full_name,
           'agent_phone', m.phone,
           'total_commission', CASE WHEN CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END='approved' THEN COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) ELSE pc.total_commission END,
           'settlement_approval_status', CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END,
           'original_commission', pc.total_commission,
           'settlement_commission', to_jsonb(pc)->>'settlement_commission',
           'settled_at', to_jsonb(pc)->>'settled_at',
           'settlement_reason', to_jsonb(pc)->>'settlement_reason',
           'received_amount', COALESCE(paid_agg.received_amount,0),
           'tds_amount', COALESCE(paid_agg.tds_amount,0),
           'allocation_type', to_jsonb(pc)->>'allocation_type',
           'allocation_value', to_jsonb(pc)->>'allocation_value',
           'allocation_base', to_jsonb(pc)->>'allocation_base',
           'status', pc.status,
           'remarks', pc.remarks,
           'total_paid', COALESCE(paid_agg.total_paid, 0),
           'total_paid_all', COALESCE(paid_agg.total_paid_all, 0),
           'balance', (CASE WHEN (CASE WHEN to_jsonb(p) ? 'approval_status' THEN COALESCE(to_jsonb(p)->>'approval_status','pending') ELSE 'approved' END)='approved' THEN COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) ELSE pc.total_commission END) - COALESCE(paid_agg.total_paid_all, 0),
           'payment_count', COALESCE(paid_agg.payment_count, 0)
         ) ORDER BY pc.created_at ASC) FILTER (WHERE pc.id IS NOT NULL),
         '[]'
       ) AS agents_detail
     FROM plots p
     LEFT JOIN plot_commissions_v2 pc ON pc.plot_id = p.id AND pc.site_id = $2
     LEFT JOIN members m ON pc.agent_id = m.id
     LEFT JOIN (
       SELECT plot_commission_id,
              SUM(amount + tds_amount) FILTER (WHERE ${commissionPaymentPostsSql()}) AS total_paid,
              SUM(amount + tds_amount) FILTER (WHERE ${commissionPaymentPostsSql()}) AS total_paid_all,
              SUM(amount) FILTER(WHERE ${commissionPaymentPostsSql()}) AS received_amount,
              SUM(COALESCE(tds_amount,0)) FILTER(WHERE ${commissionPaymentPostsSql()}) AS tds_amount,
              COUNT(*) AS payment_count
       FROM plot_commission_payments
       WHERE ($3::text IS NULL OR created_by = ANY(string_to_array($3::text, ',')::int[]))
       GROUP BY plot_commission_id
     ) paid_agg ON paid_agg.plot_commission_id = pc.id
     WHERE p.plot_no = $1 AND p.site_id = $2
     GROUP BY p.id, p.plot_no, p.buyer_name, p.plot_size, p.plot_rate, p.plot_commission, p.created_at
     ORDER BY p.id ASC`,
    [plotNoForTimeline, numSiteId, entryVisibility.creatorId]
  );

  const [paymentsResult, siteResult, timelineResult] = await Promise.all([
    allPaymentsPromise,
    sitePromise,
    timelinePromise,
  ]);

  const allPayments = paymentsResult.rows;
  await attachModuleChequeDates(allPayments, pool, 'plot_commission_payments');
  const siteRow = siteResult.rows[0] || null;

  // ── Shape the timeline rows (one booking of this plot_no per row) FIRST so
  //    we have an agent name for every commission across every booking, which
  //    the receipt-token payload and the inline payment ledgers below need. ──
  const timeline = timelineResult.rows.map(r => ({
    ...r,
    total_commission: parseFloat(r.total_commission) || 0,
    total_paid: parseFloat(r.total_paid) || 0,
    total_paid_all: parseFloat(r.total_paid_all) || 0,
    payment_count: parseInt(r.payment_count) || 0,
    balance: (parseFloat(r.total_commission) || 0) - (parseFloat(r.total_paid_all) || 0),
    is_current: r.plot_id === numPlotId,
    agents_detail: (r.agents_detail || []).map(a => ({
      ...a,
      ...commissionSettlementView({...a,total_commission:a.original_commission ?? a.total_commission},a.received_amount,a.tds_amount),
      total_commission: parseFloat(a.total_commission) || 0,
      total_paid: parseFloat(a.total_paid) || 0,
      total_paid_all: parseFloat(a.total_paid_all) || 0,
      balance: parseFloat(a.balance) || 0,
      payment_count: parseInt(a.payment_count) || 0,
      payments: [],
    })),
  }));

  // commission_id → agent name across ALL bookings (for receipt token payload).
  const agentNameByCommission = {};
  for (const c of commissions) agentNameByCommission[c.id] = c.agent_name;
  for (const t of timeline) {
    for (const a of t.agents_detail) {
      if (a.commission_id != null) agentNameByCommission[a.commission_id] = a.agent_name;
    }
  }

  // Group payments by commission_id and attach a signed verifyUrl to each.
  const paymentsByCommission = {};
  for (const p of allPayments) {
    if (!paymentsByCommission[p.plot_commission_id]) {
      paymentsByCommission[p.plot_commission_id] = [];
    }
    const payment = {
      ...p,
      verifyUrl: buildVerifyUrl({
        t: ReceiptType.COMMISSION,
        i: p.id,
        pn: agentNameByCommission[p.plot_commission_id] || null,
        a: p.amount,
        d: p.date,
        pm: p.payment_mode || null,
        pl: commissions[0]?.plot_no || null,
        sn: siteRow?.name || commissions[0]?.site_name || null,
        sy: siteRow?.city || null,
        ss: siteRow?.state || null,
      }),
    };
    paymentsByCommission[p.plot_commission_id].push(payment);
  }

  // Attach each commission's payment ledger to its agent inside every booking
  // so the timeline can render previous bookings' payments inline (read-only).
  for (const t of timeline) {
    for (const a of t.agents_detail) {
      a.payments = paymentsByCommission[a.commission_id] || [];
      a.payment_count = a.payments.length;
    }
  }

  // Plot-level info from the viewed booking's meta (commission row if present,
  // else the plots-table fallback resolved above).
  const plotInfo = {
    plot_id: plotMeta.plot_id,
    plot_no: plotMeta.plot_no,
    plot_size: plotMeta.plot_size,
    plot_rate: plotMeta.plot_rate,
    buyer_name: plotMeta.buyer_name,
    commission_rate: plotMeta.commission_rate,
    plot_tag: plotMeta.plot_tag,
    unit_type: plotMeta.unit_type || 'plot',
    plot_commission: parseFloat(plotMeta.plot_commission) || 0,
    booking_cancelled_at: plotMeta.booking_cancelled_at || null,
    settlement_approval_status: plotMeta.settlement_approval_status || null,
    booking_settlement_commission: plotMeta.booking_settlement_commission == null ? null : num(plotMeta.booking_settlement_commission),
    site_name: plotMeta.site_name,
    site_id: plotMeta.site_id,
  };

  // Build agent sections for the CURRENT booking (full, editable ledgers)
  const agents = commissions.map(c => {
    const scopedPayments = paymentsByCommission[c.id] || [];
    const totalPaid = scopedPayments
      .filter(commissionPaymentMovesMoney)
      .reduce((sum, payment) => sum + (num(payment.amount) + num(payment.tds_amount)), 0);
    const totalPaidAll = totalPaid;
    return ({
    commission_id: c.id,
    agent_id: c.agent_id,
    agent_name: c.agent_name,
    agent_phone: c.agent_phone,
    ...commissionSettlementView({...c,total_commission:c.original_commission ?? c.total_commission},scopedPayments.filter(commissionPaymentMovesMoney).reduce((sum,p)=>sum+num(p.amount),0),scopedPayments.filter(commissionPaymentMovesMoney).reduce((sum,p)=>sum+num(p.tds_amount),0)),
    total_commission: c.total_commission,
    allocation_type: c.allocation_type || null,
    allocation_value: c.allocation_value == null ? null : Number(c.allocation_value),
    allocation_base: c.allocation_base == null ? null : Number(c.allocation_base),
    total_paid: totalPaid,
    total_paid_all: totalPaidAll,
    balance: (parseFloat(c.total_commission) || 0) - totalPaidAll,
    status: c.status,
    remarks: c.remarks,
    created_at: c.created_at,
    payments: scopedPayments,
    payment_count: scopedPayments.length,
    payment_history_count: Number(c.payment_history_count) || 0,
  });
  });

  // Plot-level totals for the CURRENT booking. Commission = the single DECIDED
  // plot commission (NEVER summed across agents), including when no agent is
  // assigned. Fall back to the largest agent commission when it is unset.
  const fixedCommission = parseFloat(plotMeta.plot_commission) || 0;
  const totalCommission = plotMeta.booking_settlement_commission != null && (!plotMeta.settlement_approval_status || plotMeta.settlement_approval_status==='approved') ? num(plotMeta.booking_settlement_commission) : fixedCommission > 0
    ? fixedCommission
    : Math.max(0, ...agents.map(a => parseFloat(a.total_commission) || 0));
  const totalPaid = agents.reduce((s, a) => s + a.total_paid, 0);
  const totalPaidAll = agents.reduce((s, a) => s + a.total_paid_all, 0);

  // ── Plot-wide grand totals (across EVERY booking/resale of this plot_no) ──
  // Commission is the single *decided* commission for the plot — NOT the sum
  // across bookings/agents (a plot decided at ₹1.3L must read ₹1.3L even after
  // a resale, never ₹2.6L). We take the largest decided commission seen on any
  // booking of this plot_no. Money given/paid IS summed across every agent and
  // booking, so the headline answers "of the plot's decided commission, how
  // much has actually gone out across everyone?".
  const lifecycleHistory = timeline.some(row=>row.booking_cancelled_at);
  const grand = timeline.reduce(
    (acc, t) => ({
      total_commission: lifecycleHistory ? acc.total_commission + t.total_commission : Math.max(acc.total_commission, t.total_commission),
      total_paid: acc.total_paid + t.total_paid,
      total_paid_all: acc.total_paid_all + t.total_paid_all,
      booking_count: acc.booking_count + 1,
    }),
    { total_commission: 0, total_paid: 0, total_paid_all: 0, booking_count: 0 }
  );
  grand.balance = grand.total_commission - grand.total_paid_all;
  const allocatedCommission = agents.reduce((sum, agent) => sum + num(agent.total_commission), 0);

  return {
    plot: plotInfo,
    agents,
    totals: { total_commission: totalCommission, allocated_commission: allocatedCommission, unallocated_commission: Math.max(0, totalCommission - allocatedCommission), total_paid: totalPaid, total_paid_all: totalPaidAll, balance: totalCommission - totalPaidAll },
    grand,
    is_resale: timeline.length > 1,
    timeline,
    entryVisibility,
  };
};

export const getPlotCommissionByPlot = asyncHandler(async (req, res) => {
  const numPlotId = parseInt(req.params.plotId);
  if (isNaN(numPlotId)) return res.status(400).json({ message: 'Invalid plot ID' });
  if (!req.query.site_id) return res.status(400).json({ message: 'site_id is required' });
  const entryVisibility = await resolveEntryVisibility(req.user, 'commissions', req.query.created_by);
  if (req.user.organization_id) await assertAllocationSite(pool, req.user, positiveId(req.query.site_id));
  const payload = await plotDetail(numPlotId, parseInt(req.query.site_id), entryVisibility);
  if (!payload) return res.status(404).json({ message: 'Plot not found' });
  res.json(payload);
});

/**
 * A land purchase (farmer) or land sale (land deal) shaped exactly like the plot detail
 * payload, so the same detail page renders it: one "sale" in the timeline, agents with
 * their payment ledgers, and `plot.subject` describing the land instead of a plot number.
 * Unlike a plot (one decided commission shared by its agents), each land agent has their
 * own decided amount, so the land total is the sum across agents.
 */
const landSubjectDetail = async (kind, subjectId, numSiteId, entryVisibility) => {
  const column = SUBJECT_COLUMNS[kind];
  const purchase = kind === 'land-purchase';
  const { rows: metaRows } = await pool.query(
    purchase
      ? `SELECT f.id, f.name, f.phone, f.total_amount AS amount, f.land_size_bigha AS area_bigha, f.land_size_gaz AS area_gaz,
                f.commission_amount AS suggested_commission, NULL::text AS land_name, NULL::date AS deal_date, s.name AS site_name
           FROM farmers f JOIN sites s ON s.id = f.site_id WHERE f.id = $1 AND f.site_id = $2`
      : `SELECT d.id, d.buyer_name AS name, d.buyer_phone AS phone, d.sale_amount AS amount, d.area_bigha, d.area_gaz,
                NULL::numeric AS suggested_commission, lf.name AS land_name, d.deal_date, s.name AS site_name
           FROM land_deals d LEFT JOIN farmers lf ON lf.id = d.farmer_id JOIN sites s ON s.id = d.site_id WHERE d.id = $1 AND d.site_id = $2`,
    [subjectId, numSiteId],
  );
  const meta = metaRows[0];
  if (!meta) return null;
  const subject = {
    kind, id: subjectId, column,
    label: `${purchase ? 'Land purchase' : 'Land sale'} · ${meta.name}`,
    counterparty: meta.name, counterparty_label: purchase ? 'Farmer' : 'Buyer', phone: meta.phone,
    amount: num(meta.amount), amount_label: purchase ? 'Purchase price' : 'Sale price',
    area: areaText(meta), area_bigha: num(meta.area_bigha), area_gaz: num(meta.area_gaz),
    land_name: meta.land_name, deal_date: meta.deal_date,
    suggested_commission: num(meta.suggested_commission),
    back: { path: '/farmers/commission', label: 'Land Commission' },
  };

  const [{ rows: commissions }, { rows: payments }, { rows: siteRows }] = await Promise.all([
    pool.query(
      `SELECT pc.*, m.full_name AS agent_name, m.phone AS agent_phone
         FROM plot_commissions_v2 pc JOIN members m ON m.id = pc.agent_id
        WHERE pc.${column} = $1 AND pc.site_id = $2
        ORDER BY pc.created_at ASC`,
      [subjectId, numSiteId],
    ),
    pool.query(
      `SELECT pcp.*, u.name AS created_by_name, a.name AS approved_by_name, aa.name AS assigned_admin_name
         FROM plot_commission_payments pcp
         JOIN plot_commissions_v2 pc ON pc.id = pcp.plot_commission_id
         LEFT JOIN users u ON pcp.created_by = u.id
         LEFT JOIN users a ON pcp.approved_by = a.id
         LEFT JOIN users aa ON aa.id = pcp.assigned_admin_id
        WHERE pc.${column} = $1 AND pc.site_id = $2
          AND ($3::text IS NULL OR pcp.created_by = ANY(string_to_array($3::text, ',')::int[]))
        ORDER BY pcp.date DESC, pcp.created_at DESC`,
      [subjectId, numSiteId, entryVisibility.creatorId],
    ),
    pool.query('SELECT name, city, state FROM sites WHERE id = $1', [numSiteId]),
  ]);
  const site = siteRows[0] || null;
  const agentName = Object.fromEntries(commissions.map((c) => [c.id, c.agent_name]));
  const byCommission = {};
  await attachModuleChequeDates(payments, pool, 'plot_commission_payments', numSiteId);
  for (const p of payments) {
    (byCommission[p.plot_commission_id] ||= []).push({
      ...p,
      verifyUrl: buildVerifyUrl({
        t: ReceiptType.COMMISSION, i: p.id, pn: agentName[p.plot_commission_id] || null, a: p.amount, d: p.date,
        pm: p.payment_mode || null, pl: subject.label, sn: site?.name || null, sy: site?.city || null, ss: site?.state || null,
      }),
    });
  }
  const agents = commissions.map((c) => {
    const rows = byCommission[c.id] || [];
    const paid = rows.filter(commissionPaymentMovesMoney).reduce((sum, p) => sum + num(p.amount) + num(p.tds_amount), 0);
    const decided = num(c.total_commission);
    return {
      commission_id: c.id, plot_id: null, agent_id: c.agent_id, agent_name: c.agent_name, agent_phone: c.agent_phone,
      total_commission: decided, total_paid: paid, total_paid_all: paid, balance: decided - paid,
      status: c.status, remarks: c.remarks, created_at: c.created_at, payments: rows, payment_count: rows.length,
    };
  });
  const totalCommission = agents.reduce((s, a) => s + a.total_commission, 0);
  const totalPaid = agents.reduce((s, a) => s + a.total_paid, 0);
  const totals = { total_commission: totalCommission, total_paid: totalPaid, total_paid_all: totalPaid, balance: totalCommission - totalPaid };
  return {
    plot: { plot_id: null, plot_no: null, buyer_name: subject.counterparty, plot_size: subject.area, site_name: meta.site_name, site_id: numSiteId, subject },
    subject,
    agents,
    totals,
    grand: { ...totals, booking_count: 1 },
    is_resale: false,
    timeline: [{ plot_id: null, buyer_name: subject.counterparty, agents_detail: agents, ...totals, payment_count: payments.length, is_current: true }],
    entryVisibility,
  };
};

/** GET /plot-commission/subject/:kind/:id?site_id=  — kind: plot | land-purchase | land-sale */
export const getCommissionBySubject = asyncHandler(async (req, res) => {
  const { kind } = req.params;
  const numId = parseInt(req.params.id);
  if (!SUBJECT_COLUMNS[kind] || isNaN(numId)) return res.status(400).json({ message: 'Invalid commission subject' });
  if (!req.query.site_id) return res.status(400).json({ message: 'site_id is required' });
  const numSiteId = parseInt(req.query.site_id);
  const entryVisibility = await resolveEntryVisibility(req.user, 'commissions', req.query.created_by);
  const payload = kind === 'plot'
    ? await plotDetail(numId, numSiteId, entryVisibility)
    : await landSubjectDetail(kind, numId, numSiteId, entryVisibility);
  if (!payload) return res.status(404).json({ message: 'Record not found' });
  res.json(payload);
});

/**
 * POST /plot-commission/payment
 * Record an installment payment.
 */
export const createPlotCommissionPayment = asyncHandler(async (req, res) => {
  const { master_id, date, amount, payment_mode, bank_name, transaction_id, remarks, voucher_number, voucher_url, assigned_admin_id, cheque_no } = req.body;

  if (!master_id || !amount) {
    return res.status(400).json({ message: 'master_id and amount are required' });
  }

  const masterIdInt = parseInt(master_id);
  const { rows: masterRows } = await pool.query('SELECT * FROM plot_commissions_v2 WHERE id=$1', [masterIdInt]);
  const master = masterRows[0];
  if (!master) return res.status(404).json({ message: 'Commission master not found' });
  await assertCommissionSite(req.user, master.site_id);
  const workflow = await getTdsWorkflow(master.site_id);
  const tds = parsePaymentTds(req.body, workflow[commissionTdsModule(master)]);
  const deductee = tds.tds_amount > 0 ? await resolvePaymentDeductee(req.body, master.site_id, null, { memberId: master.agent_id }) : await resolveTdsDeductee(req.body, master.site_id);
  const numericAmount = tds.amount;
  const grossAmount = numericAmount + tds.tds_amount;
  if (master.settlement_commission != null && numericAmount < 0) {
    const {rows:[paid]}=await pool.query(`SELECT COALESCE(SUM(amount),0) AS cash,COALESCE(SUM(COALESCE(tds_amount,0)),0) AS tax FROM plot_commission_payments WHERE plot_commission_id=$1 AND ${commissionPaymentPostsSql()}`,[masterIdInt]);
    const recovery=commissionSettlementView(master,paid.cash,paid.tax);
    if (Math.abs(numericAmount)>recovery.recoverable_amount+0.005) return res.status(400).json({code:'COMMISSION_RECOVERY_EXCEEDED',message:'Recovery cannot exceed the cash overpaid above this cancellation settlement. TDS needs a separate adjustment.',recoverable_amount:recovery.recoverable_amount});
  }
  const mode = payment_mode || 'CASH';
  const chequeStatus = mode.toUpperCase() === 'CHEQUE' ? 'PENDING' : null;
  const paymentDate = date || new Date().toISOString().split('T')[0];
  if (!isValidLedgerDate(paymentDate)) {
    return res.status(400).json({ message: 'Payment date must be a valid date between 1900 and 2100' });
  }

  // Single CTE round-trip: lookup master + insert payment + compute
  // balance_after_payment from the live SUM, all atomically. The previous
  // implementation was 2 SELECTs (master+totals via heavy aggregation) +
  // 1 INSERT = 3 round-trips. New status update still runs in parallel after.
  // Cap: a payout can never push the agent past the DECIDED commission. Pending
  // rows count too — otherwise two quick entries could both pass the check.
  // Credits (negative amounts = money received back) are never capped.
  const capCheck = await pool.query(
    `SELECT COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) AS total_commission,
            COALESCE(SUM(p.amount + p.tds_amount) FILTER (
              WHERE LOWER(COALESCE(p.status, 'approved')) <> 'rejected'
                AND (p.cheque_status IS NULL OR p.cheque_status NOT IN ('BOUNCED', 'RETURNED'))
            ), 0) AS committed
       FROM plot_commissions_v2 pc
       LEFT JOIN plot_commission_payments p ON p.plot_commission_id = pc.id
      WHERE pc.id = $1
      GROUP BY pc.id`,
    [masterIdInt]
  );
  const cap = capCheck.rows[0];
  if (!cap) return res.status(404).json({ message: 'Commission master not found' });
  const decided = parseFloat(cap.total_commission) || 0;
  const committed = parseFloat(cap.committed) || 0;
  if (numericAmount > 0 && committed + grossAmount > decided + 0.005) {
    return res.status(400).json({
      code: 'COMMISSION_EXCEEDED',
      decided, committed, remaining: Math.max(decided - committed, 0),
      message: `This payout would exceed the decided commission — decided ₹${decided.toLocaleString('en-IN')}, already paid/pending ₹${committed.toLocaleString('en-IN')}, remaining ₹${Math.max(decided - committed, 0).toLocaleString('en-IN')}. Raise the decided commission first if it has changed.`,
    });
  }

  const result = await pool.query(
    `WITH master AS (
       SELECT id, site_id, COALESCE((to_jsonb(plot_commissions_v2)->>'settlement_commission')::numeric,total_commission) AS total_commission,
              COALESCE((
                SELECT SUM(amount + tds_amount)
                FROM plot_commission_payments
                WHERE plot_commission_id = $1
                  AND ${commissionPaymentPostsSql()}
              ), 0) AS already_paid
       FROM plot_commissions_v2
       WHERE id = $1
     ),
     ins AS (
       INSERT INTO plot_commission_payments (
         site_id, plot_commission_id, date, amount, balance_after_payment,
         payment_mode, bank_name, transaction_id, remarks, status,
         voucher_number, voucher_url, assigned_admin_id, created_by,
         cheque_no, cheque_status, transaction_time, tds_amount, tds_rate, tds_mode, tds_section,
         tds_member_id, tds_deductee_name, tds_pan, tds_aadhaar${vaultInsertColumns('plot_commission_payments')}
       )
       SELECT
         m.site_id, $1, $2::date, $3::numeric,
         (m.total_commission - (m.already_paid + $3::numeric + $15::numeric)),
         $4::text, $5::text, $6::text, $7::text, 'pending',
         $8::text, $9::text, $10::int, $11::int,
         $12::text, $13::text, $14::time, $15::numeric, $16::numeric, $17::text, $18::text,
         $19::int, $20::text, $21::text, $22::text${vaultInsertValues('plot_commission_payments')}
       FROM master m
       RETURNING *
     )
     SELECT row_to_json(ins) AS payment FROM ins`,
    [
      masterIdInt,                                                // $1
      paymentDate,                                                 // $2
      numericAmount,                                              // $3
      mode,                                                       // $4
      bank_name ? bank_name.trim() : null,                        // $5
      transaction_id ? transaction_id.trim() : null,              // $6
      remarks ? remarks.trim() : null,                            // $7
      voucher_number ? voucher_number.trim() : null,              // $8
      voucher_url || null,                                        // $9
      assigned_admin_id ? parseInt(assigned_admin_id) : null,     // $10
      req.user.id,                                                // $11
      cheque_no ? cheque_no.trim() : null,                        // $12
      chequeStatus,                                               // $13
      transactionTimeForWrite(),                                  // $14
      tds.tds_amount, tds.tds_rate, tds.tds_mode, tds.tds_section,
      ...TDS_DEDUCTEE_FIELDS.map(key => deductee[key]),
    ]
  );

  const payment = result.rows[0]?.payment;
  if (!payment) {
    return res.status(404).json({ message: 'Commission master not found' });
  }

  // Auto-update status fire-and-forget (the row is already committed).
  // Pending payments don't change `Pending → Partial → Completed` derivation
  // (which only counts approved), so this is purely an observability touch
  // (`updated_at`). Run it in the background.
  autoUpdateCommissionStatus(masterIdInt, pool).catch(() => {});

  res.status(201).json({ payment, message: 'Payment recorded and is pending approval' });
});

/**
 * GET /plot-commission/analytics/:id
 * Get analytics for a specific commission.
 */
export const getPlotCommissionAnalytics = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const numId = parseInt(id);
  if (isNaN(numId)) return res.status(400).json({ message: 'Invalid commission ID' });
  
  const master = await plotCommissionV2Model.findByIdWithDetails(numId, pool);
  if (!master) return res.status(404).json({ message: 'Commission not found' });

  const payments = await plotCommissionPaymentModel.findByCommissionId(numId, pool);

  // Analytics calculations
  let cashPaid = 0;
  let bankPaid = 0;
  
  payments.forEach(p => {
    if (commissionPaymentMovesMoney(p)) {
      // Owner rule: only CASH belongs to the cash book. UPI, IMPS, RTGS,
      // NEFT, transfers, cheques, and any other explicit mode settle through
      // the bank book, matching ledger_bucket() and the Commission list.
      if (String(p.payment_mode || '').trim().toUpperCase() === 'CASH') cashPaid += parseFloat(p.amount);
      else bankPaid += parseFloat(p.amount);
    }
  });

  const analytics = {
    total_commission: parseFloat(master.total_commission),
    total_paid: parseFloat(master.total_paid),
    total_pending: parseFloat(master.balance),
    cash_paid: cashPaid,
    bank_paid: bankPaid,
    payment_timeline: payments.filter(commissionPaymentMovesMoney).map(p => ({
      date: p.date,
      amount: parseFloat(p.amount)
    })).reverse() // Chronological order
  };

  res.json({ analytics });
});

/**
 * PUT /plot-commission/:id
 * Update commission master details.
 */
export const updatePlotCommission = asyncHandler(async (req, res) => {
  const { total_commission, remarks } = req.body;
  const current = (await pool.query('SELECT pc.*,to_jsonb(pc)->>\'allocation_type\' AS allocation_type FROM plot_commissions_v2 pc WHERE pc.id=$1', [positiveId(req.params.id)])).rows[0];
  if (!current) return res.status(404).json({ message: 'Commission not found' });
  await assertCommissionSite(req.user, current.site_id);
  if (current.allocation_type) return res.status(409).json({ code: 'COMMISSION_USE_BREAKDOWN', message: 'Edit this dealer in the property commission breakdown so the split stays balanced.' });
  if (!Number.isFinite(Number(total_commission)) || Number(total_commission) <= 0) return res.status(400).json({ message: 'A positive commission amount is required' });

  // Atomic UPDATE — saves a SELECT round-trip. UPDATE returns the row or
  // none (404).
  const result = await pool.query(
    `UPDATE plot_commissions_v2
        SET total_commission = $1,
            remarks          = $2,
            updated_at       = NOW()
      WHERE id = $3
      RETURNING *`,
    [
      parseFloat(total_commission),
      remarks ? remarks.trim() : null,
      parseInt(req.params.id),
    ]
  );
  if (!result.rows[0]) return res.status(404).json({ message: 'Commission not found' });
  res.json({ master: result.rows[0], message: 'Commission updated successfully' });
});

/**
 * DELETE /plot-commission/:id
 * Delete commission and all associated payments.
 */
export const deletePlotCommission = asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Since we have ON DELETE CASCADE in the schema for plot_commission_payments, 
  // deleting the master will automatically delete payments.
  const deleted = await plotCommissionV2Model.delete(parseInt(id), pool);
  if (!deleted) return res.status(404).json({ message: 'Commission not found' });

  res.json({ message: 'Commission and all associated payments deleted' });
});

/**
 * PUT /plot-commission/payment/:id
 * Update an individual commission payment.
 */
export const updatePlotCommissionPayment = asyncHandler(async (req, res) => {
  const numId = parseInt(req.params.id);
  if (isNaN(numId)) return res.status(400).json({ message: 'Invalid payment ID' });
  const existing = await plotCommissionPaymentModel.findById(numId, pool);
  if (!existing || !(await canUserViewEntry(req.user, 'commissions', existing.created_by))) {
    return res.status(404).json({ message: 'Payment not found' });
  }

  await assertCommissionSite(req.user, existing.site_id);
  const master = (await pool.query('SELECT * FROM plot_commissions_v2 WHERE id=$1', [existing.plot_commission_id])).rows[0];
  const workflow = await getTdsWorkflow(existing.site_id);
  const tds = parsePaymentTds(req.body, workflow[commissionTdsModule(master)], existing);
  const deductee = tds.tds_amount > 0 ? await resolvePaymentDeductee(req.body, existing.site_id, existing, { memberId: master.agent_id }) : await resolveTdsDeductee(req.body, existing.site_id, existing);
  const { date, amount, payment_mode, bank_name, transaction_id, cheque_no, remarks, voucher_url, assigned_admin_id } = req.body;

  if (date !== undefined && !isValidLedgerDate(date)) {
    return res.status(400).json({ message: 'Payment date must be a valid date between 1900 and 2100' });
  }

  // Preserve lifecycle for unchanged instrument fields; material payment
  // edits require verification again through the shared status workflow.
  const fields = [];
  const values = [];
  const add = (col, val) => { fields.push(`${col} = $${fields.length + 1}`); values.push(val); };

  add('transaction_time', transactionTimeForWrite(existing.transaction_time ?? null));
  if (date !== undefined) add('date', date);
  add('amount', tds.amount);
  for (const key of ['tds_amount', 'tds_rate', 'tds_mode', 'tds_section']) add(key, tds[key]);
  for (const key of TDS_DEDUCTEE_FIELDS) add(key, deductee[key]);
  if (payment_mode !== undefined) add('payment_mode', payment_mode);
  if (bank_name !== undefined) add('bank_name', bank_name ? bank_name.trim() : null);
  if (transaction_id !== undefined) add('transaction_id', transaction_id ? transaction_id.trim() : null);
  if (cheque_no !== undefined) add('cheque_no', cheque_no ? cheque_no.trim() : null);
  if (remarks !== undefined) add('remarks', remarks ? remarks.trim() : null);
  if (voucher_url !== undefined) add('voucher_url', voucher_url || null);
  if (assigned_admin_id !== undefined) add('assigned_admin_id', assigned_admin_id ? parseInt(assigned_admin_id) : null);

  const chequeChanges = Object.fromEntries(fields.map((field, index) => [field.split('=')[0].trim(), values[index]]));
  add('cheque_status', chequeStatusForPaymentEdit(existing, chequeChanges));

  if (fields.length === 0) return res.status(400).json({ message: 'Nothing to update' });

  // Same cap as create: the edited amount plus every other live row must stay within the decided commission.
  if (tds.amount > 0) {
    const { rows: capRows } = await pool.query(
      `SELECT COALESCE((to_jsonb(pc)->>'settlement_commission')::numeric,pc.total_commission) AS total_commission,
              COALESCE(SUM(p.amount + p.tds_amount) FILTER (
                WHERE p.id <> $2
                  AND LOWER(COALESCE(p.status, 'approved')) <> 'rejected'
                  AND (p.cheque_status IS NULL OR p.cheque_status NOT IN ('BOUNCED', 'RETURNED'))
              ), 0) AS committed
         FROM plot_commissions_v2 pc
         LEFT JOIN plot_commission_payments p ON p.plot_commission_id = pc.id
        WHERE pc.id = $1
        GROUP BY pc.id`,
      [existing.plot_commission_id, numId]
    );
    const decided = parseFloat(capRows[0]?.total_commission) || 0;
    const committed = parseFloat(capRows[0]?.committed) || 0;
    if (committed + tds.amount + tds.tds_amount > decided + 0.005) {
      return res.status(400).json({
        code: 'COMMISSION_EXCEEDED',
        decided, committed, remaining: Math.max(decided - committed, 0),
        message: `This amount would exceed the decided commission — decided ₹${decided.toLocaleString('en-IN')}, other payouts ₹${committed.toLocaleString('en-IN')}, room left ₹${Math.max(decided - committed, 0).toLocaleString('en-IN')}.`,
      });
    }
  }

  fields.push(`status = 'pending'`, `approved_by = NULL`, `approved_at = NULL`);
  fields.push(`updated_at = NOW()`);
  values.push(numId);

  const result = await pool.query(
    `UPDATE plot_commission_payments
        SET ${fields.join(', ')}${vaultUpdateSet('plot_commission_payments')}
      WHERE id = $${values.length}
      RETURNING *`,
    values
  );

  const updated = result.rows[0];
  if (!updated) return res.status(404).json({ message: 'Payment not found' });

  if (existing.status === 'approved') {
    await reverseApprovedImprestDebit({
      createdBy: existing.created_by,
      amount: parseFloat(existing.amount) || 0,
      referenceId: existing.id,
      sourceModule: 'plot_commission_payment',
      remarks: `PLOT COMMISSION PAYMENT #${existing.id}: EDITED AND RETURNED TO APPROVAL`,
      reversedBy: req.user.id,
      siteId: existing.site_id,
    });
  }

  // Auto-update commission status in the background (response returns sooner).
  autoUpdateCommissionStatus(updated.plot_commission_id, pool).catch(() => {});

  res.json({ payment: updated, message: 'Payment updated successfully' });
});

/**
 * DELETE /plot-commission/payment/:id
 * Delete an individual commission payment.
 */
export const deletePlotCommissionPayment = asyncHandler(async (req, res) => {
  const numId = parseInt(req.params.id);
  if (isNaN(numId)) return res.status(400).json({ message: 'Invalid payment ID' });
  const existing = await plotCommissionPaymentModel.findById(numId, pool);
  if (!existing || !(await canUserViewEntry(req.user, 'commissions', existing.created_by))) {
    return res.status(404).json({ message: 'Payment not found' });
  }

  await assertCommissionSite(req.user, existing.site_id);

  // Atomic DELETE with the commission_id returned in the same round-trip.
  // Previously: SELECT plot_commission_id + DELETE (2 RTTs); now 1 RTT.
  const deleted = await pool.query(
    `DELETE FROM plot_commission_payments
      WHERE id = $1
      RETURNING plot_commission_id`,
    [numId]
  );
  if (deleted.rows.length === 0) {
    return res.status(404).json({ message: 'Payment not found' });
  }

  // Recalculate status in background — response is already on its way.
  autoUpdateCommissionStatus(deleted.rows[0].plot_commission_id, pool).catch(() => {});

  res.json({ message: 'Payment deleted successfully' });
});

/**
 * POST /plot-commission/payment/bulk-delete
 * Body: { ids: number[] }
 */
export const bulkDeletePlotCommissionPayments = asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map((id) => parseInt(id)).filter(Number.isInteger) : [];
  if (ids.length === 0) return res.status(400).json({ message: 'ids array is required' });
  const entryVisibility = await resolveEntryVisibility(req.user, 'commissions', null);

  const deleted = await pool.query(
    `DELETE FROM plot_commission_payments
      WHERE id = ANY($1::int[])
        AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
        AND ($3::boolean OR EXISTS (SELECT 1 FROM user_sites us WHERE us.user_id=$4 AND us.site_id=plot_commission_payments.site_id))
      RETURNING plot_commission_id`,
    [ids, entryVisibility.creatorId, ['admin', 'super_admin'].includes(req.user.role), req.user.id]
  );
  const commissionIds = [...new Set(deleted.rows.map((r) => r.plot_commission_id))];
  commissionIds.forEach((cid) => autoUpdateCommissionStatus(cid, pool).catch(() => {}));

  res.json({ message: `${deleted.rows.length} payment(s) deleted successfully`, deleted: deleted.rows.length });
});
