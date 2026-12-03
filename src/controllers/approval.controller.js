import { getPlotDocUrl } from '../utils/plotDocStorage.js';
import { createRequestHistoryReader, requestHistoryOptions, HISTORY_TABLES } from '../services/requestHistory.service.js';
import { operationalHistorySources } from '../services/operationalRequestHistory.service.js';
import { attachModuleChequeDates } from '../services/chequeDates.service.js';
import { accountWhatsAppHooks } from '../services/accountWhatsAppHooks.service.js';
import { chequeReadyForApproval, chequeReadySql } from '../utils/chequeWorkflow.js';
import asyncHandler from '../utils/asyncHandler.js';
import pool from '../config/db.js';
import { hasRelation, hasRelations } from '../utils/schemaProbe.js';
import permissionModel from '../models/Permission.model.js';
import {
  postApprovedImprestDebit,
  reverseApprovedImprestDebit,
} from '../services/imprestPosting.service.js';
import { notifyApprovedPlotPayment } from '../services/plotPaymentNotification.service.js';
import { CHEQUE_STATUSES, updateChequeStatusRecord } from '../services/chequeStatus.service.js';
import { decideTransferApproval } from './transactionTransfer.controller.js';
import { assertConstructionSiteAccess, assertConstructionProjectAccess, constructionCanViewAll, projectAccessPredicate, recordConstructionActivity } from '../services/constructionWorkflow.service.js';
import { translateVendorIntegrityError } from '../services/vendorPaymentIntegrity.service.js';
import { documentationPermission, enrichTransactionDocumentation } from '../services/transactionDocumentation.service.js';
import { signApprovalVoucherLinks } from '../services/approvalVoucherLinks.service.js';
import { signExpenseDocumentUrl } from '../utils/expenseDocumentUrls.js';
import { assertPartnerProfitSite, decidePartnerProfitPayments } from '../services/partnerPayments.service.js';

/**
 * Unified approval controller for all financial modules.
 * Handles approving/rejecting entries across:
 *   farmer_payments, plot_commissions, cash_flow_entries,
 *   firm_transactions, plot_payments, expenses, day_book
 */

const ALLOWED_TABLES = {
  farmer_payment: 'farmer_payments',
  plot_commission: 'plot_commissions', // Legacy
  plot_commission_payment: 'plot_commission_payments', // New v2
  cash_flow_entry: 'cash_flow_entries',
  firm_transaction: 'firm_transactions',
  plot_status: 'plot_status_approvals',
  plot_payment: 'plot_payments',
  plot_installment_payment: 'plot_installment_payments',
  expense: 'expenses',
  vendor_payment: 'vendor_payments',
  vendor_inventory_payment: 'vendor_inventory_payments',
  plot_registry_payment: 'plot_registry_payments',
  land_deal_payment: 'land_deal_payments', // Land Profit receipts (sub-module of farmers)
  partner_profit_payment: 'partner_profit_payments',
  misc_income_entry: 'misc_income_entries',
  daybook: 'day_book',
};

const SOURCE_BY_TABLE = Object.fromEntries(
  Object.entries(ALLOWED_TABLES).map(([source, table]) => [table, source])
);
const IMPREST_DEBIT_SOURCES = new Set([
  'expense', 'farmer_payment', 'plot_commission_payment', 'vendor_payment', 'vendor_inventory_payment', 'daybook',
]);
const HISTORY_PERMISSION_MODULES = ['daybook','plot_payments','farmers','misc_income','commissions','cashflow','firm_transactions',
  'expenses','vendors','plot_registry','construction','wallet','imprest','imprest_management'];

function getTableName(source) {
  const table = ALLOWED_TABLES[source];
  if (!table) throw new Error(`Invalid source: ${source}`);
  return table;
}

async function ensureInboundFirmTransferForApproval(entry, approverId) {
  if (!entry?.is_firm_to_firm_transfer) return;
  if ((entry.transfer_direction || '').toUpperCase() !== 'OUT') return;
  if (!entry.transfer_group_id || !entry.transfer_to_site_id || !entry.transfer_to_firm_id) return;

  const alreadyCreated = await pool.query(
    `SELECT id FROM firm_transactions WHERE transfer_group_id = $1 AND transfer_direction = 'IN' LIMIT 1`,
    [entry.transfer_group_id]
  );
  if (alreadyCreated.rows[0]) return;

  const sourceFirmRes = await pool.query(`SELECT id, name FROM firms WHERE id = $1`, [entry.firm_id]);
  const targetFirmRes = await pool.query(`SELECT id, name, site_id FROM firms WHERE id = $1`, [entry.transfer_to_firm_id]);

  const sourceFirm = sourceFirmRes.rows[0];
  const targetFirm = targetFirmRes.rows[0];
  if (!sourceFirm || !targetFirm) return;
  if (parseInt(targetFirm.site_id) !== parseInt(entry.transfer_to_site_id)) return;

  const transferAmount = Math.max(parseFloat(entry.debit) || 0, parseFloat(entry.credit) || 0);
  if (transferAmount <= 0) return;

  await pool.query(
    `INSERT INTO firm_transactions (
      firm_id,
      site_id,
      date,
      description,
      payment_mode,
      debit,
      credit,
      name,
      purpose,
      remark,
      cheque_no,
      created_by,
      voucher_url,
      assigned_admin_id,
      status,
      approved_by,
      approved_at,
      is_firm_to_firm_transfer,
      transfer_to_site_id,
      transfer_to_firm_id,
      transfer_group_id,
      transfer_direction,
      transaction_time
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'approved',$15,NOW(),true,$16,$17,$18,'IN',$19
    )`,
    [
      targetFirm.id,
      targetFirm.site_id,
      entry.date,
      `TRANSFER FROM ${sourceFirm.name}${entry.description ? ` - ${entry.description}` : ''}`,
      (entry.payment_mode || 'bank').toLowerCase() === 'cash' ? 'cash' : 'bank',
      0,
      transferAmount,
      sourceFirm.name,
      entry.purpose || 'FIRM TO FIRM TRANSFER',
      entry.remark || 'FIRM TO FIRM TRANSFER',
      entry.cheque_no || null,
      entry.created_by || null,
      entry.voucher_url || null,
      entry.assigned_admin_id || null,
      approverId,
      entry.site_id,
      entry.firm_id,
      entry.transfer_group_id,
      entry.transaction_time ?? null,
    ]
  );
}

async function reconcileInstallmentPayment(paymentId) {
  const paymentRes = await pool.query(
    `SELECT installment_id FROM plot_installment_payments WHERE id = $1`,
    [paymentId]
  );
  const installmentId = paymentRes.rows[0]?.installment_id;
  if (!installmentId) return;
  await pool.query(
    `UPDATE plot_installments pi
        SET paid_amount = paid.total,
            status = CASE
              WHEN paid.total >= pi.amount THEN 'paid'
              WHEN pi.due_date < CURRENT_DATE THEN 'overdue'
              WHEN paid.total > 0 THEN 'partially_paid'
              ELSE 'pending'
            END,
            updated_at = NOW()
       FROM (
         SELECT COALESCE(SUM(amount), 0)::numeric AS total
          FROM plot_installment_payments
          WHERE installment_id = $1
            AND financial_transaction_posts('credit', status, payment_mode, cheque_status)
       ) paid
      WHERE pi.id = $1`,
    [installmentId]
  );
}

async function resolveEntrySiteId(source, entry) {
  if (entry?.site_id) return entry.site_id;
  if (source === 'farmer_payment' && entry?.farmer_id) {
    const result = await pool.query('SELECT site_id FROM farmers WHERE id = $1', [entry.farmer_id]);
    return result.rows[0]?.site_id || null;
  }
  return null;
}

/**
 * For sub-admins, fetch allowed approval modules from user_approval_modules.
 * Admins get null (meaning all modules allowed).
 */
async function getAllowedModules(user, assignedOnly = false) {
  if (assignedOnly) return new Set();
  if (user.role === 'admin' || user.role === 'super_admin') return null; // all allowed
  try {
    const result = await pool.query(
      'SELECT module FROM user_approval_modules WHERE user_id = $1',
      [user.id]
    );
    return new Set(result.rows.map(r => r.module));
  } catch {
    // Table may not exist yet — deny all
    return new Set();
  }
}

// Assignment is a routing preference for administrators, not an authority
// boundary. An admin or super-admin must always be able to clear a pending
// financial approval when the assigned reviewer is unavailable.
const hasGlobalApprovalOverride = (user) => user?.role === 'admin' || user?.role === 'super_admin';

/** Check if a module key is allowed (handles daybook sub-types too) */
function isModuleAllowed(allowed, moduleKey) {
  if (!allowed) return true; // admin — all allowed
  // daybook sub-types → check the 'daybook' module
  if (moduleKey === 'daybook_farmer' || moduleKey === 'daybook_commission' || moduleKey === 'daybook_expense' || moduleKey === 'daybook_general') {
    return allowed.has('daybook');
  }
  if (moduleKey === 'vendor_inventory_payment') return allowed.has('vendor_payment') || allowed.has('vendors');
  if (moduleKey === 'plot_status') return allowed.has('plot_payment');
  if (moduleKey === 'land_deal_payment') return allowed.has('farmer_payment');
  return allowed.has(moduleKey);
}

/**
 * Decide whether a sub-admin's pending-list query should include a module at all,
 * and whether it should be scoped to "assigned to me" rows only.
 *   - admin / super_admin → { include: true, scoped: false } (always full access)
 *   - sub-admin with module grant → { include: true, scoped: false }
 *   - sub-admin WITHOUT module grant → { include: true, scoped: true }
 *     (they still see entries delegated specifically to them)
 * `scoped: true` means the caller should add `AND <alias>.assigned_admin_id = user.id`.
 */
function moduleVisibility(user, allowed, moduleKey) {
  if (!allowed) return { include: true, scoped: false };
  if (isModuleAllowed(allowed, moduleKey)) return { include: true, scoped: false };
  return { include: true, scoped: true };
}

const APPROVAL_PARTY_TARGETS = {
  farmer_payment: 'farmer_payment', cash_flow_entry: 'cashflow_entry',
  firm_transaction: 'firm_transaction', plot_payment: 'plot_payment', expense: 'expense',
  plot_commission_payment: 'commission_payment', plot_registry_payment: 'registry_payment',
  vendor_payment: 'vendor_payment', vendor_inventory_payment: 'vendor_inventory_payment',
  land_deal_payment: 'land_deal_payment', partner_profit_payment: 'partner_profit_payment', misc_income_entry: 'misc_income_entry',
};

function approvalPartyReference(entry) {
  let target = APPROVAL_PARTY_TARGETS[entry.source], id = entry.id;
  if (String(entry.source).startsWith('daybook')) {
    // Accounting mirrors retain their original transaction's client link.
    const native = [
      ['expense_id', 'expense'], ['farmer_payment_id', 'farmer_payment'],
      ['cash_flow_entry_id', 'cashflow_entry'], ['firm_transaction_id', 'firm_transaction'],
      ['plot_payment_id', 'plot_payment'], ['vendor_payment_id', 'vendor_payment'],
    ].find(([field]) => entry[field]);
    if (native) { target = native[1]; id = entry[native[0]]; }
    else target = 'daybook';
  }
  return target && Number.isSafeInteger(Number(id)) && Number(id) > 0
    && Number.isSafeInteger(Number(entry.site_id)) && Number(entry.site_id) > 0
    ? { target, source_id: Number(id), site_id: Number(entry.site_id) } : null;
}

async function attachApprovalClientLinks(entries) {
  const references = entries.map(approvalPartyReference).filter(Boolean);
  if (!references.length || !await hasRelation('transaction_party_links')) return;
  // Enrich only the rows already admitted by approval/site/assignment access.
  const requested = [...new Map(references.map(ref => [`${ref.target}:${ref.source_id}:${ref.site_id}`, ref])).values()];
  const { rows } = await pool.query(`SELECT l.source_key,l.source_id,l.site_id,l.member_id,m.full_name,m.phone
    FROM transaction_party_links l
    JOIN jsonb_to_recordset($1::jsonb) AS requested(target text,source_id integer,site_id integer)
      ON l.source_key=requested.target AND l.source_id=requested.source_id AND l.site_id=requested.site_id
    JOIN members m ON m.id=l.member_id AND m.site_id=l.site_id`, [JSON.stringify(requested)]);
  const links = new Map(rows.map(row => [`${row.source_key}:${row.source_id}:${row.site_id}`, row]));
  for (const entry of entries) {
    const ref = approvalPartyReference(entry);
    const link = ref && links.get(`${ref.target}:${ref.source_id}:${ref.site_id}`);
    if (link) Object.assign(entry, { linked_client_name: link.full_name, linked_client_id: link.member_id, linked_client_phone: link.phone });
  }
}

export const vendorApprovalScope = async (alias,req,params,{inventory=false}={}) => {
  const cached = req.user.permissionsByModule;
  const canViewAll = hasGlobalApprovalOverride(req.user) || (cached instanceof Map && cached.has('construction')
    ? cached.get('construction')?.can_view_all === true : await constructionCanViewAll(pool,req.user));
  const userIndex=params.push(req.user.id),orgIndex=params.push(req.user.organization_id),allIndex=params.push(canViewAll);
  const admin=hasGlobalApprovalOverride(req.user);
  const project=inventory?`(SELECT o.project_id FROM vendor_inventory_orders o WHERE o.id=${alias}.order_id)`:`(SELECT c.project_id FROM vendor_commitments c WHERE c.id=${alias}.commitment_id)`;
  return `EXISTS(SELECT 1 FROM sites vendor_site WHERE vendor_site.id=${alias}.site_id AND vendor_site.organization_id=$${orgIndex}) AND (${admin?'TRUE':'FALSE'} OR (EXISTS(SELECT 1 FROM user_sites permitted WHERE permitted.site_id=${alias}.site_id AND permitted.user_id=$${userIndex}) AND (${alias}.assigned_admin_id=$${userIndex} OR ${project} IS NULL OR EXISTS(SELECT 1 FROM construction_projects vendor_project WHERE vendor_project.id=${project} AND ${projectAccessPredicate('vendor_project',`$${userIndex}`,`$${allIndex}`)}))))`;
}

export const vendorApprovalVisibility = async req => moduleVisibility(req.user,await getAllowedModules(req.user,req.assignedApprovalsOnly),'vendor_payment');

/**
 * GET /approvals/pending
 * List all pending entries across all modules.
 * Sub-admins only see modules they've been granted.
 */
export const getApprovalVoucher = asyncHandler(async (req, res) => {
  const source = req.query.source;
  const id = Number(req.params.id), siteId = Number(req.query.site_id);
  if (!Object.hasOwn(ALLOWED_TABLES, source) || !Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(siteId) || siteId <= 0) {
    return res.status(400).json({ message: 'Invalid voucher reference.' });
  }
  if (source === 'partner_profit_payment' && !hasGlobalApprovalOverride(req.user)) {
    return res.status(403).json({ message: 'Administrator access is required for partner profit payments.' });
  }
  const table = ALLOWED_TABLES[source];
  const join = source === 'farmer_payment' ? 'JOIN farmers parent ON parent.id=t.farmer_id'
    : source === 'plot_installment_payment' ? 'JOIN plots parent ON parent.id=t.plot_id' : '';
  const site = join ? 'parent.site_id' : 't.site_id';
  const { rows } = await pool.query(`SELECT to_jsonb(t) AS entry,s.organization_id FROM ${table} t ${join}
    JOIN sites s ON s.id=${site} WHERE t.id=$1 AND s.id=$2`, [id, siteId]);
  const row = rows[0];
  if (!row || (req.user.role !== 'super_admin' && Number(row.organization_id) !== Number(req.user.organization_id || 1))) {
    return res.status(404).json({ message: 'Voucher not found.' });
  }
  if (!hasGlobalApprovalOverride(req.user)) {
    const access = await pool.query('SELECT 1 FROM user_sites WHERE user_id=$1 AND site_id=$2', [req.user.id, siteId]);
    const allowed = await getAllowedModules(req.user, req.assignedApprovalsOnly);
    const readableOwnRequest = Number(row.entry.created_by ?? row.entry.requested_by) === Number(req.user.id)
      && await documentationPermission(req.user, source);
    if (!access.rows.length || (Number(row.entry.assigned_admin_id) !== Number(req.user.id) && !isModuleAllowed(allowed, source) && !readableOwnRequest)) {
      return res.status(403).json({ message: 'Access denied to this voucher.' });
    }
    if (['vendor_payment', 'vendor_inventory_payment'].includes(source) && Number(row.entry.assigned_admin_id) !== Number(req.user.id)) {
      const params = [id, siteId];
      const scope = await vendorApprovalScope('t', req, params, { inventory: source === 'vendor_inventory_payment' });
      if (!(await pool.query(`SELECT 1 FROM ${table} t WHERE t.id=$1 AND t.site_id=$2 AND ${scope}`, params)).rows.length) {
        return res.status(403).json({ message: 'Access denied to this voucher.' });
      }
    }
  }
  const voucher = row.entry.voucher_url || row.entry.voucher_urls?.[0];
  if (!voucher) return res.status(404).json({ message: 'This transaction has no voucher.' });
  res.set('Cache-Control', 'private, no-store');
  res.json({ url: await signExpenseDocumentUrl(voucher) });
});

const listApprovalEntries = async (req, res, { history = false } = {}) => {
  const historyOptions = history ? requestHistoryOptions(req.query) : null;
  const historyReader = history ? createRequestHistoryReader(pool, historyOptions) : null;
  if (history) {
    const proof = req.requestHistoryAccess;
    const verified = proof && proof.siteId === historyOptions.siteId && proof.userId === Number(req.user.id)
      && proof.role === req.user.role && proof.organizationId === Number(req.user.organization_id);
    const {rows:[access]} = verified ? {rows:[proof]} : await pool.query(`SELECT EXISTS(SELECT 1 FROM sites s WHERE s.id=$1
      AND ($2::boolean OR s.organization_id=$3)
      AND ($4::boolean OR EXISTS(SELECT 1 FROM user_sites us WHERE us.site_id=s.id AND us.user_id=$5))) AS site_allowed,
      CASE WHEN $6::boolean THEN COALESCE((SELECT jsonb_agg(p) FROM user_permissions p
        WHERE p.user_id=$5 AND p.module=ANY($7::text[])),'[]'::jsonb) ELSE '[]'::jsonb END AS permissions`,
    [historyOptions.siteId, req.user.role==='super_admin', Number(req.user.organization_id)||1, hasGlobalApprovalOverride(req.user), req.user.id,
      req.user.role==='sub_admin',HISTORY_PERMISSION_MODULES]);
    if (!access?.site_allowed) return res.status(403).json({ message: 'This site is unavailable to your account.' });
    res.set('Cache-Control', 'private, no-store');
    await Promise.all([historyReader.prepare(), hasRelations(['transaction_transfer_approval_requests', 'plot_status_approvals', 'transaction_documentation',
      'transaction_party_links', 'edit_requests', 'seek_permissions', 'site_money_transfers', 'loyalty_vault_transfers', 'wallet_imprest_transfers',
      'imprest_expense_requests', 'imprest_returns', 'imprest_allocations'])]);
    if (req.user.role === 'sub_admin') {
      // One fresh snapshot for this request; no cross-request grant cache.
      if (!(req.user.permissionsByModule instanceof Map)) req.user.permissionsByModule = new Map();
      for(const module of HISTORY_PERMISSION_MODULES)req.user.permissionsByModule.delete(module);
      for (const permission of access.permissions) req.user.permissionsByModule.set(permission.module,permission);
      const missing=HISTORY_PERMISSION_MODULES.filter(module=>!req.user.permissionsByModule.has(module));
      // Preserve legacy auto-seeding only when a stored grant is actually absent.
      if(missing.length){const permissions=await permissionModel.getPermissions(req.user.id,missing);
        for(const[module,permission]of permissions)req.user.permissionsByModule.set(module,permission);}
    }
    historyOptions.authorizationScope = [req.user.id, req.user.role, req.user.organization_id, req.user.version,
      req.sessionId, [...(req.user.permissionsByModule || [])].map(([module, row]) =>
        [module,row?.can_read === true,row?.can_view_all === true]).sort(([a],[b]) => a.localeCompare(b))];
  }
  const { site_id, date_from, date_to, module: requestedModule, assigned_admin_id } = req.query;
  const module = requestedModule || (historyOptions?.source?.startsWith('daybook') ? 'daybook' : historyOptions?.source);
  // History never exposes decisions or module-wide sub-admin queues: its
  // visibility below is requester/reviewer based, independent of decision grants.
  const allowedModules = history ? hasGlobalApprovalOverride(req.user) ? null : new Set() : await getAllowedModules(req.user, req.assignedApprovalsOnly);
  const personalNotifications = (history || req.query.scope === 'notifications') && req.user.role === 'sub_admin';
  // One grant query instead of one per source below.
  if (!history && personalNotifications && req.user.permissionsByModule instanceof Map) {
    for (const [name, permission] of await permissionModel.getPermissions(req.user.id, HISTORY_PERMISSION_MODULES)) req.user.permissionsByModule.set(name, permission);
  }
  const ownReadableAliases = new Set();
  const notificationSources = { tar: 'transaction_transfer', pa: 'plot_status', fp: 'farmer_payment', ldp: 'land_deal_payment', mie: 'misc_income_entry',
    pc: 'plot_commission', pcp: 'plot_commission_payment', cfe: 'cash_flow_entry', ft: 'firm_transaction', pp: 'plot_payment',
    pip: 'plot_installment_payment', e: 'expense', vp: 'vendor_payment', prp: 'plot_registry_payment', vip: 'vendor_inventory_payment', d: 'daybook' };
  if (personalNotifications) {
    if (!/^\d+$/.test(String(site_id || '')) || Number(site_id) < 1) return res.status(400).json({ message: 'Select a valid site.' });
    if (!history) {
      const access = await pool.query('SELECT 1 FROM user_sites us JOIN sites s ON s.id=us.site_id WHERE us.user_id=$1 AND us.site_id=$2 AND s.organization_id=$3',
        [req.user.id, Number(site_id), Number(req.user.organization_id) || 1]);
      if (!access.rows.length) return res.status(403).json({ message: 'This site is unavailable to your account.' });
    }
    // Current module grants govern tracking one's own submissions; delegation
    // still grants access to that assigned review without a module-wide grant.
    await Promise.all(Object.entries(notificationSources).map(async ([alias, rawSource]) => {
      const source = rawSource === 'transaction_transfer' ? 'daybook' : rawSource === 'plot_status' ? 'plot_payment' : rawSource;
      if (await documentationPermission(req.user, source)) ownReadableAliases.add(alias);
    }));
  }

  const results = [];
  // The queue sources are independent reads: start each without waiting for the
  // last (a round trip apiece), then merge them below in declared order. Five at
  // a time, so one request cannot take the whole database pool.
  const reads = [], lanes = Array.from({ length: 5 }, () => Promise.resolve());
  const collectEntries = async (sql, params, map = row => row) => {
    if (history) return historyReader.add(sql, params, map);
    const index = reads.length % lanes.length;
    const run = lanes[index].then(() => pool.query(sql, params));
    lanes[index] = run.catch(() => {});
    reads.push(run.then(({ rows }) => ({ rows: rows.map(map) }), error => ({ error })));
  };

  // Helper to build WHERE clause.
  //   scopedAssigneeId: when set, forces assigned_admin_id = that user (used for sub-admins who
  //   don't hold a module grant but still need to see entries explicitly delegated to them).
  const buildWhere = (tableAlias, siteAlias, extraConditions = [], scopedAssigneeId = null, status = 'pending', dateColumn = 'date') => {
    const sAlias = siteAlias || tableAlias;
    const conditions = [history ? `${tableAlias}.status IN ('approved','rejected')` : `${tableAlias}.status = '${status}'`, history || personalNotifications ? 'TRUE' : chequeReadySql(tableAlias), ...extraConditions];
    const params = [];
    let idx = 1;
    if (site_id) {
      conditions.push(`${sAlias}.site_id = $${idx++}`);
      params.push(parseInt(site_id));
    }
    if (date_from) {
      conditions.push(`${tableAlias}.${dateColumn} >= $${idx++}`);
      params.push(date_from);
    }
    if (date_to) {
      conditions.push(`${tableAlias}.${dateColumn} <= $${idx++}`);
      params.push(date_to);
    }
    if (personalNotifications) {
      const viewer = idx++;
      params.push(Number(req.user.id));
      const creator = tableAlias === 'tar' ? 'requested_by' : 'created_by';
      const requester = history && historyReader.hasColumn(HISTORY_TABLES[notificationSources[tableAlias]], creator)
        ? `${tableAlias}.${creator} = $${viewer}`
        : `COALESCE(to_jsonb(${tableAlias})->>'created_by',to_jsonb(${tableAlias})->>'requested_by') = $${viewer}::text`;
      conditions.push(`(${tableAlias}.assigned_admin_id = $${viewer}${ownReadableAliases.has(tableAlias)
        ? ` OR ${requester}` : ''})`);
    } else if (scopedAssigneeId) {
      conditions.push(`${tableAlias}.assigned_admin_id = $${idx++}`);
      params.push(parseInt(scopedAssigneeId));
    } else if (assigned_admin_id) {
      if (assigned_admin_id === 'unassigned') {
        conditions.push(`${tableAlias}.assigned_admin_id IS NULL`);
      } else {
        conditions.push(`${tableAlias}.assigned_admin_id = $${idx++}`);
        params.push(parseInt(assigned_admin_id));
      }
    }
    return { where: conditions.join(' AND '), params };
  };

  // A paired transfer is reviewed as one request. Its two financial legs do
  // not exist yet, so the approval queue cannot accidentally approve one side.
  if ((!module || module === 'transaction_transfer') && await hasRelation('transaction_transfer_approval_requests')) {
    const scopedReviewer = req.user.role === 'sub_admin' ? req.user.id : null;
    const { where, params } = buildWhere('tar', 'tar', [], scopedReviewer, 'pending', 'transfer_date');
    await collectEntries(`
      SELECT tar.*,tar.transfer_date AS date,tar.amount AS debit,tar.amount AS credit,
        'INTERNAL' AS payment_mode,s.name AS site_name,
        requester.name AS created_by_name,reviewer.name AS assigned_admin_name,
        tar.target_label AS entity_name,'Balanced transfer' AS entity_type,
        tar.source_label AS entity_secondary,'transaction_transfer' AS source
      FROM transaction_transfer_approval_requests tar
      JOIN sites s ON s.id=tar.site_id
      LEFT JOIN users requester ON requester.id=tar.requested_by
      LEFT JOIN users reviewer ON reviewer.id=tar.assigned_admin_id
      WHERE ${where}
      ORDER BY tar.created_at DESC,tar.id DESC`, params, (row) => ({
      ...row,
      module_label: 'Transfer Entry',
      particular: `Transfer ${row.source_label} to ${row.target_label}`,
      entry_label: `${row.source_label} → ${row.target_label} · approval pending`,
    }));
  }

  const visPlot = moduleVisibility(req.user, allowedModules, 'plot_status');
  // Plot-status review needs migration 158; skip the source until it is run.
  if ((!module || module === 'plot_status') && visPlot.include && await hasRelation('plot_status_approvals')) {
    const { where, params } = buildWhere('pa', 'pa', [], visPlot.scoped ? req.user.id : null);
    await collectEntries(`
      SELECT pa.*, s.name AS site_name, u.name AS created_by_name, aa.name AS assigned_admin_name,
        pa.buyer_name AS entity_name, pa.plot_no AS entity_plot_no,
        'Plot status' AS entity_type, 'plot_status' AS source
      FROM plot_status_approvals pa JOIN sites s ON s.id = pa.site_id
      LEFT JOIN users u ON u.id = pa.created_by
      LEFT JOIN users aa ON aa.id = pa.assigned_admin_id
      WHERE ${where} ORDER BY pa.created_at DESC, pa.id DESC`, params, row => ({ ...row, module_label: 'Plot status approval',
      entry_label: `Plot ${row.plot_no} updated — ${row.plot_status === 'BOOKED' ? 'BOOKING' : row.plot_status} · Approval pending${row.scheme ? ` · Scheme: ${row.scheme}` : ''}`,
    }));
  }

  // 1. Farmer Payments (from farmer_payments table)
  const visFp = moduleVisibility(req.user, allowedModules, 'farmer_payment');
  if ((!module || module === 'farmer_payment') && visFp.include) {
    const { where, params } = buildWhere('fp', 'f', [], visFp.scoped ? req.user.id : null);
    const q = `
                  SELECT fp.*, f.name AS farmer_name, f.site_id,
                    f.name AS entity_name, 'Farmer / land owner'::text AS entity_type,
                    f.phone AS entity_phone, f.address AS entity_address,
                    NULL::text AS entity_plot_no,
                    s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
                    COALESCE(aa.name, aa.email) AS assigned_admin_name,
             'farmer_payment' AS source
      FROM farmer_payments fp
      JOIN farmers f ON fp.farmer_id = f.id
      JOIN sites s ON f.site_id = s.id
      LEFT JOIN users u ON fp.created_by = u.id
            LEFT JOIN users aa ON fp.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY fp.date DESC, fp.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: `${row.farmer_name} - ₹${row.amount}`,
      module_label: 'Lands Payment',
    }));
  }

  // 1b. Land sale receipts (Land Profit — sub-module of farmers, shares its grant and tab)
  const visLdp = moduleVisibility(req.user, allowedModules, 'land_deal_payment');
  if ((!module || module === 'farmer_payment' || module === 'land_deal_payment') && visLdp.include) {
    const { where, params } = buildWhere('ldp', 'ldp', [], visLdp.scoped ? req.user.id : null);
    const q = `
      SELECT ldp.*, d.buyer_name, d.deal_no, d.farmer_id,
             d.buyer_name AS entity_name, 'Land buyer'::text AS entity_type,
             d.buyer_phone AS entity_phone, NULL::text AS entity_address,
             NULL::text AS entity_plot_no,
             s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
             COALESCE(aa.name, aa.email) AS assigned_admin_name,
             'land_deal_payment' AS source
      FROM land_deal_payments ldp
      JOIN land_deals d ON d.id = ldp.land_deal_id
      JOIN sites s ON s.id = ldp.site_id
      LEFT JOIN users u ON ldp.created_by = u.id
      LEFT JOIN users aa ON ldp.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY ldp.date DESC, ldp.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: `LAND SALE - ${row.buyer_name} - ₹${row.amount}`,
      module_label: 'Land Sale Receipt',
    }));
  }

  if ((!module || module === 'partner_profit_payment') && hasGlobalApprovalOverride(req.user) && await hasRelation('partner_profit_payments')) {
    const { where, params } = buildWhere('ppp', 'ppp', [
      "to_jsonb(ppp)->>'approval_requested_at' IS NOT NULL",
      "to_jsonb(ppp)->>'entry_transfer_id' IS NULL",
    ]);
    const adminScope = params.push(req.user.role === 'super_admin');
    const organization = params.push(Number(req.user.organization_id) || 1);
    await collectEntries(`
      SELECT ppp.*, ppp.amount AS debit, m.full_name AS entity_name, 'Profit partner'::text AS entity_type,
             s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
             'partner_profit_payment' AS source, 'Partner Profit Payment' AS module_label
        FROM partner_profit_payments ppp
        JOIN sites s ON s.id = ppp.site_id
        JOIN members m ON m.id = ppp.member_id
        LEFT JOIN users u ON u.id = ppp.created_by
       WHERE ${where} AND ($${adminScope}::boolean OR s.organization_id=$${organization})
       ORDER BY ppp.date DESC, ppp.id DESC
    `, params);
  }

  // 1c. Miscellaneous income (its own approval module key: misc_income_entry)
  const visMie = moduleVisibility(req.user, allowedModules, 'misc_income_entry');
  if ((!module || module === 'misc_income_entry') && visMie.include) {
    const { where, params } = buildWhere('mie', 'mie', [], visMie.scoped ? req.user.id : null);
    const q = `
      SELECT mie.*, c.name AS category_name, c.color AS category_color,
             NULLIF(TRIM(mie.party_name), '') AS entity_name,
             ('Misc income · ' || c.name)::text AS entity_type,
             NULL::text AS entity_phone, NULL::text AS entity_address, NULL::text AS entity_plot_no,
             s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
             COALESCE(aa.name, aa.email) AS assigned_admin_name,
             'misc_income_entry' AS source
      FROM misc_income_entries mie
      JOIN misc_income_categories c ON c.id = mie.category_id
      JOIN sites s ON s.id = mie.site_id
      LEFT JOIN users u ON mie.created_by = u.id
      LEFT JOIN users aa ON mie.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY mie.date DESC, mie.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      // Debits are refunds: surface them as money out so the reviewer sees the direction.
      debit: row.direction === 'debit' ? row.amount : 0,
      credit: row.direction === 'debit' ? 0 : row.amount,
      entry_label: `${row.direction === 'debit' ? 'MISC INCOME REFUND' : 'MISC INCOME'} - ${row.category_name}${row.party_name ? ' - ' + row.party_name : ''} - ₹${row.amount}`,
      module_label: 'Misc Income',
    }));
  }

  // 2. Plot Commissions (Legacy)
  const visPc = moduleVisibility(req.user, allowedModules, 'plot_commission');
  if ((!module || module === 'plot_commission') && visPc.include) {
    const { where, params } = buildWhere('pc', 'pc', [], visPc.scoped ? req.user.id : null);
    const q = `
                  SELECT pc.*, pc.particular AS entity_name,
                    'Commission recipient'::text AS entity_type,
                    pc.plot_no AS entity_plot_no, pc.father_name AS entity_secondary,
                    s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
                    COALESCE(aa.name, aa.email) AS assigned_admin_name,
             'plot_commission' AS source
      FROM plot_commissions pc
      JOIN sites s ON pc.site_id = s.id
      LEFT JOIN users u ON pc.created_by = u.id
            LEFT JOIN users aa ON pc.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY pc.date DESC, pc.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: `${row.particular} - ₹${row.amount}`,
      module_label: 'Plot Commission (Legacy)',
    }));
  }

  // 2.5 Plot Commission Payments (V2)
  const visPcp = moduleVisibility(req.user, allowedModules, 'plot_commission_payment');
  if ((!module || module === 'plot_commission_payment') && visPcp.include) {
    const { where, params } = buildWhere('pcp', 'pcp', [], visPcp.scoped ? req.user.id : null);
    const q = `
                  SELECT pcp.*, s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
                    COALESCE(aa.name, aa.email) AS assigned_admin_name,
             p.plot_no, COALESCE(p.buyer_name, ld.buyer_name, lf.name) AS buyer_name, ag.full_name AS agent_name,
             ag.full_name AS entity_name, 'Commission agent'::text AS entity_type,
             p.plot_no AS entity_plot_no, COALESCE(p.buyer_name, ld.buyer_name, lf.name) AS entity_secondary,
             CASE WHEN pcm.plot_id IS NOT NULL THEN 'Plot commission'
                  WHEN pcm.farmer_id IS NOT NULL THEN 'Land purchase commission'
                  ELSE 'Land sale commission' END AS category,
             COALESCE('Plot ' || p.plot_no, 'Land purchase · ' || lf.name, 'Land sale · ' || ld.buyer_name) AS subject_label,
             'plot_commission_payment' AS source
      FROM plot_commission_payments pcp
      JOIN sites s ON pcp.site_id = s.id
      JOIN plot_commissions_v2 pcm ON pcp.plot_commission_id = pcm.id
      -- A commission's subject is a plot OR a land purchase OR a land sale (migration 155).
      LEFT JOIN plots p ON pcm.plot_id = p.id
      LEFT JOIN farmers lf ON lf.id = pcm.farmer_id
      LEFT JOIN land_deals ld ON ld.id = pcm.land_deal_id
      JOIN members ag ON pcm.agent_id = ag.id
      LEFT JOIN users u ON pcp.created_by = u.id
            LEFT JOIN users aa ON pcp.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY pcp.date DESC, pcp.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: `${row.agent_name} (${row.subject_label || 'Commission'}) - ₹${row.amount}`,
      module_label: row.plot_no ? 'Project Commission payment' : 'Land Commission payout',
    }));
  }

  // 3. Cash Flow Entries (exclude trigger-synced duplicates from other modules)
  const visCfe = moduleVisibility(req.user, allowedModules, 'cash_flow_entry');
  if ((!module || module === 'cash_flow_entry') && visCfe.include) {
    const { where, params } = buildWhere('cfe', 'cfe', [], visCfe.scoped ? req.user.id : null);
    const q = `
                  SELECT cfe.*, s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
                    COALESCE(aa.name, aa.email) AS assigned_admin_name,
             cfm.ledger_name, cfm.ledger_type, cfm.month, cfm.year, cfm.linked_user_id,
             lu.name AS linked_user_name, lu.email AS linked_user_email,
             COALESCE(NULLIF(TRIM(cfe.to_name), ''), tf.name, ff.name, NULLIF(TRIM(cfm.ledger_name), ''), lu.name) AS entity_name,
             CASE
               WHEN lu.id IS NOT NULL THEN 'Mapped ledger user'
               WHEN tf.id IS NOT NULL OR ff.id IS NOT NULL THEN 'Firm / account'
               WHEN cfe.to_name IS NOT NULL THEN 'Ledger party'
               ELSE 'Personal ledger'
             END AS entity_type,
             COALESCE(lu.email, cfe.to_name, tf.name, ff.name) AS entity_secondary,
             NULL::text AS entity_plot_no,
             'cash_flow_entry' AS source
      FROM cash_flow_entries cfe
      JOIN sites s ON cfe.site_id = s.id
      JOIN cash_flow_months cfm ON cfe.cash_flow_month_id = cfm.id
      LEFT JOIN users lu ON lu.id = cfm.linked_user_id
      LEFT JOIN firms ff ON ff.id = cfe.from_firm_id
      LEFT JOIN firms tf ON tf.id = cfe.to_firm_id
      LEFT JOIN users u ON cfe.created_by = u.id
            LEFT JOIN users aa ON cfe.assigned_admin_id = aa.id
      WHERE ${where}
        AND cfe.source_module IS NULL
      ORDER BY cfe.date DESC, cfe.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: `${row.particular} - Dr:₹${row.debit} Cr:₹${row.credit}`,
      module_label: 'Cash Flow',
    }));
  }

  // 4. Firm Transactions
  const visFt = moduleVisibility(req.user, allowedModules, 'firm_transaction');
  if ((!module || module === 'firm_transaction') && visFt.include) {
    const { where, params } = buildWhere('ft', 'ft', [], visFt.scoped ? req.user.id : null);
    const q = `
                  SELECT ft.*, s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
                    COALESCE(aa.name, aa.email) AS assigned_admin_name,
             fi.name AS firm_name,
             ts.name AS transfer_to_site_name,
             tf.name AS transfer_to_firm_name,
             COALESCE(ft.name, tf.name, fi.name) AS entity_name,
             CASE WHEN ft.is_firm_to_firm_transfer THEN 'Firm transfer' ELSE 'Firm transaction party' END AS entity_type,
             fi.name AS entity_secondary, NULL::text AS entity_plot_no,
             'firm_transaction' AS source
      FROM firm_transactions ft
      JOIN sites s ON ft.site_id = s.id
      JOIN firms fi ON ft.firm_id = fi.id
      LEFT JOIN sites ts ON ts.id = ft.transfer_to_site_id
      LEFT JOIN firms tf ON tf.id = ft.transfer_to_firm_id
      LEFT JOIN users u ON ft.created_by = u.id
            LEFT JOIN users aa ON ft.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY ft.date DESC, ft.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: row.is_firm_to_firm_transfer
        ? `${row.firm_name} -> ${row.transfer_to_firm_name || row.name || 'Target'} (${row.transfer_to_site_name || 'Site'}) - ₹${parseFloat(row.debit) || parseFloat(row.credit) || 0}`
        : `${row.firm_name}: ${row.description} - Dr:₹${row.debit} Cr:₹${row.credit}`,
      module_label: 'Firm Transaction',
    }));
  }

  // 5. Plot Payments
  const visPp = moduleVisibility(req.user, allowedModules, 'plot_payment');
  if ((!module || module === 'plot_payment') && visPp.include) {
    const { where, params } = buildWhere('pp', 'pp', [], visPp.scoped ? req.user.id : null);
    const q = `
                  SELECT pp.*, pp.payment_type AS payment_mode, s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
                    COALESCE(aa.name, aa.email) AS assigned_admin_name,
             p.plot_no, COALESCE(pp.buyer_name, p.buyer_name) AS buyer_name,
             COALESCE(NULLIF(TRIM(pp.buyer_name), ''), NULLIF(TRIM(p.buyer_name), ''), NULLIF(TRIM(pp.payment_from), '')) AS entity_name,
             'Plot buyer / payer'::text AS entity_type,
             p.plot_no AS entity_plot_no, pp.payment_from AS entity_secondary,
             'plot_payment' AS source
      FROM plot_payments pp
      JOIN sites s ON pp.site_id = s.id
      JOIN plots p ON pp.plot_id = p.id
      LEFT JOIN users u ON pp.created_by = u.id
            LEFT JOIN users aa ON pp.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY pp.date DESC, pp.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: `Plot ${row.plot_no} (${row.buyer_name || 'N/A'}) - ₹${row.amount}`,
      module_label: 'Plot Payment',
    }));
  }

  // 5b. Plot installment payments
  const visPip = moduleVisibility(req.user, allowedModules, 'plot_installment_payment');
  if ((!module || module === 'plot_installment_payment') && visPip.include) {
    const { where, params } = buildWhere('pip', 'p', [], visPip.scoped ? req.user.id : null, 'pending', 'payment_date');
    const q = `
      SELECT pip.*, pip.payment_date AS date, p.site_id, s.name AS site_name,
             COALESCE(u.name, u.email) AS created_by_name,
             COALESCE(aa.name, aa.email) AS assigned_admin_name,
             COALESCE(p.buyer_name, 'Plot ' || p.plot_no) AS entity_name,
             'Plot installment payer'::text AS entity_type,
             p.plot_no AS entity_plot_no, pi.installment_name AS entity_secondary,
             'plot_installment_payment' AS source
        FROM plot_installment_payments pip
        JOIN plot_installments pi ON pi.id = pip.installment_id
        JOIN plots p ON p.id = pip.plot_id
        JOIN sites s ON s.id = p.site_id
        LEFT JOIN users u ON u.id = pip.created_by
        LEFT JOIN users aa ON aa.id = pip.assigned_admin_id
       WHERE ${where}
       ORDER BY pip.payment_date DESC, pip.id DESC
    `;
    await collectEntries(q, params, (row) => ({
      ...row,
      entry_label: `Plot ${row.entity_plot_no || 'N/A'} installment - ₹${row.amount}`,
      module_label: 'Plot Installment Payment',
    }));
  }

  // 6. Expenses
  const visEx = moduleVisibility(req.user, allowedModules, 'expense');
  if ((!module || module === 'expense') && visEx.include) {
    const { where, params } = buildWhere('e', 'e', [], visEx.scoped ? req.user.id : null);
    const q = `
                  SELECT e.*, s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
                    COALESCE(aa.name, aa.email) AS assigned_admin_name,
             COALESCE(em.full_name, CASE WHEN e.debit > 0
               THEN COALESCE(NULLIF(TRIM(e.to_entity), ''), NULLIF(TRIM(e.from_entity), ''))
               ELSE COALESCE(NULLIF(TRIM(e.from_entity), ''), NULLIF(TRIM(e.to_entity), '')) END) AS entity_name,
             CASE
               WHEN em.id IS NOT NULL THEN COALESCE(em.member_type, 'Member')
               WHEN e.to_entity IS NOT NULL OR e.from_entity IS NOT NULL THEN 'Expense party'
               ELSE 'Request creator (party not recorded)'
             END AS entity_type,
             COALESCE(e.category, e.from_entity) AS entity_secondary,
             NULL::text AS entity_plot_no,
             'expense' AS source
      FROM expenses e
      JOIN sites s ON e.site_id = s.id
      LEFT JOIN users u ON e.created_by = u.id
      LEFT JOIN members em ON em.id = e.assigned_user_id
            LEFT JOIN users aa ON e.assigned_admin_id = aa.id
      WHERE ${where}
      ORDER BY e.date DESC, e.id DESC
    `;
    await collectEntries(q, params, row => ({
      ...row,
      entry_label: `${row.to_entity || row.remark || 'Expense'} - Dr:₹${row.debit} Cr:₹${row.credit}`,
      module_label: 'Expense',
    }));
  }

  // 7. Vendor payments
  const visVp = moduleVisibility(req.user, allowedModules, 'vendor_payment');
  if ((!module || module === 'vendor_payment') && visVp.include) {
    let { where, params } = buildWhere('vp', 'vp', [], visVp.scoped ? req.user.id : null, 'pending', 'payment_date');
    where += ` AND ${await vendorApprovalScope('vp',req,params)}`;
    const q = `
      SELECT vp.*, vp.payment_date AS date, s.name AS site_name,
             COALESCE(u.name, u.email) AS created_by_name,
             COALESCE(aa.name, aa.email) AS assigned_admin_name,
             vc.vendor_name AS entity_name, 'Vendor'::text AS entity_type,
             vc.work_title AS entity_secondary, NULL::text AS entity_plot_no,
             'vendor_payment' AS source
        FROM vendor_payments vp
        JOIN vendor_commitments vc ON vc.id = vp.commitment_id
        JOIN sites s ON s.id = vp.site_id
        LEFT JOIN users u ON u.id = vp.created_by
        LEFT JOIN users aa ON aa.id = vp.assigned_admin_id
       WHERE ${where}
       ORDER BY vp.payment_date DESC, vp.id DESC
    `;
    await collectEntries(q, params, (row) => ({
      ...row,
      entry_label: `${row.entity_name || 'Vendor'} - ₹${row.amount}`,
      module_label: 'Vendor Payment',
    }));
  }

  // 8. Standalone registry payments. Linked rows inherit the source plot
  // payment's approval and therefore must not create a duplicate request.
  const visPrp = moduleVisibility(req.user, allowedModules, 'plot_registry_payment');
  if ((!module || module === 'plot_registry_payment') && visPrp.include) {
    const { where, params } = buildWhere(
      'prp', 'prp', ['prp.source_plot_payment_id IS NULL'],
      visPrp.scoped ? req.user.id : null, 'pending', 'payment_date'
    );
    const q = `
      SELECT prp.*, prp.payment_date AS date, s.name AS site_name,
             COALESCE(u.name, u.email) AS created_by_name,
             COALESCE(aa.name, aa.email) AS assigned_admin_name,
             COALESCE(pr.customer_name, 'Plot ' || pr.plot_no) AS entity_name,
             'Registry payer'::text AS entity_type,
             pr.plot_no AS entity_plot_no, pr.farmer_name AS entity_secondary,
             'plot_registry_payment' AS source
        FROM plot_registry_payments prp
        JOIN plot_registries pr ON pr.id = prp.registry_id
        JOIN sites s ON s.id = prp.site_id
        LEFT JOIN users u ON u.id = prp.created_by
        LEFT JOIN users aa ON aa.id = prp.assigned_admin_id
       WHERE ${where}
       ORDER BY prp.payment_date DESC, prp.id DESC
    `;
    await collectEntries(q, params, (row) => ({
      ...row,
      entry_label: `Registry Plot ${row.entity_plot_no || 'N/A'} - ₹${row.amount}`,
      module_label: 'Registry Payment',
    }));
  }

  // 8b. Standalone inventory payments. Item allocations linked to a vendor
  // payment inherit that payment's decision and are not duplicate requests.
  const visVip = moduleVisibility(req.user, allowedModules, 'vendor_inventory_payment');
  if ((!module || module === 'vendor_inventory_payment') && visVip.include) {
    let { where, params } = buildWhere(
      'vip', 'vip', ['vip.source_vendor_payment_id IS NULL'],
      visVip.scoped ? req.user.id : null, 'pending', 'payment_date'
    );
    where += ` AND ${await vendorApprovalScope('vip',req,params,{inventory:true})}`;
    const q = `
      SELECT vip.*, vip.payment_date AS date, s.name AS site_name,
             COALESCE(u.name, u.email) AS created_by_name,
             COALESCE(aa.name, aa.email) AS assigned_admin_name,
             NULLIF(TRIM(vio.vendor_name), '') AS entity_name,
             'Vendor inventory'::text AS entity_type,
             vio.item_category AS category, vio.vendor_name AS party_name,
             vio.item_name AS entity_secondary, NULL::text AS entity_plot_no,
             'vendor_inventory_payment' AS source
        FROM vendor_inventory_payments vip
        JOIN vendor_inventory_orders vio ON vio.id = vip.order_id
        JOIN sites s ON s.id = vip.site_id
        LEFT JOIN users u ON u.id = vip.created_by
        LEFT JOIN users aa ON aa.id = vip.assigned_admin_id
       WHERE ${where}
       ORDER BY vip.payment_date DESC, vip.id DESC
    `;
    await collectEntries(q, params, (row) => ({
      ...row,
      entry_label: `${row.entity_name || 'Inventory payment'} - ₹${row.amount}`,
      module_label: 'Vendor Inventory Payment',
    }));
  }

  // 9. Day Book entries (farmer payments, commissions, expenses auto-created in day_book)
  const visDb = moduleVisibility(req.user, allowedModules, 'daybook');
  if (visDb.include) {
    const DAYBOOK_TYPE_MAP = {
      'FARMER PAYMENT': 'daybook_farmer',
      'PLOT COMMISSION': 'daybook_commission',
      'EXPENSE': 'daybook_expense',
      'GENERAL': 'daybook_general',
    };
    const DAYBOOK_LABEL_MAP = {
      'FARMER PAYMENT': 'Farmer Payment (DayBook)',
      'PLOT COMMISSION': 'Plot Commission (DayBook)',
      'EXPENSE': 'Expense (DayBook)',
      'GENERAL': 'General Entry (DayBook)',
    };

    // Map module filter to entry_type
    let entryTypeFilter = `d.entry_type NOT IN ('CASH FLOW', 'FIRM TRANSACTION', 'PLOT PAYMENT', 'VENDOR PAYMENT')`;
    if (module === 'farmer_payment') entryTypeFilter = `d.entry_type = 'FARMER PAYMENT'`;
    else if (module === 'plot_commission') entryTypeFilter = `d.entry_type = 'PLOT COMMISSION'`;
    else if (module === 'expense') entryTypeFilter = `d.entry_type = 'EXPENSE'`;
    else if (module && !['farmer_payment', 'plot_commission', 'expense', 'daybook'].includes(module)) entryTypeFilter = null;

    if (entryTypeFilter) {
      const { where, params } = buildWhere('d', 'd', [], visDb.scoped ? req.user.id : null);
      const q = `
            SELECT d.*, s.name AS site_name, COALESCE(u.name, u.email) AS created_by_name,
              COALESCE(aa.name, aa.email) AS assigned_admin_name,
              COALESCE(
                dm.full_name, df.name, dpc.particular, dlu.name,
                dpp.buyer_name, dp.buyer_name, dft.name, dfi.name,
                CASE WHEN d.debit > 0
                  THEN COALESCE(NULLIF(TRIM(d.to_entity), ''), NULLIF(TRIM(d.from_entity), ''))
                  ELSE COALESCE(NULLIF(TRIM(d.from_entity), ''), NULLIF(TRIM(d.to_entity), '')) END,
                dcfm.ledger_name
              ) AS entity_name,
              CASE
                WHEN dm.id IS NOT NULL THEN COALESCE(dm.member_type, 'Member')
                WHEN df.id IS NOT NULL THEN 'Farmer / land owner'
                WHEN dpc.id IS NOT NULL THEN 'Commission recipient'
                WHEN dlu.id IS NOT NULL THEN 'Mapped ledger user'
                WHEN dpp.id IS NOT NULL THEN 'Plot buyer / payer'
                WHEN dft.id IS NOT NULL THEN 'Firm transaction party'
                WHEN d.cash_flow_entry_id IS NOT NULL THEN 'Personal ledger'
                ELSE 'Day Book entity'
              END AS entity_type,
              COALESCE(dlu.email, dcfm.ledger_name, d.category) AS entity_secondary,
              COALESCE(dpc.plot_no, dp.plot_no)::text AS entity_plot_no,
               'daybook' AS source
        FROM day_book d
        JOIN sites s ON d.site_id = s.id
        LEFT JOIN users u ON d.created_by = u.id
        LEFT JOIN users aa ON d.assigned_admin_id = aa.id
        LEFT JOIN members dm ON dm.id = d.assigned_user_id
        LEFT JOIN farmer_payments dfp ON dfp.id = d.farmer_payment_id
        LEFT JOIN farmers df ON df.id = dfp.farmer_id
        LEFT JOIN plot_commissions dpc ON dpc.id = d.commission_id
        LEFT JOIN cash_flow_entries dcfe ON dcfe.id = d.cash_flow_entry_id
        LEFT JOIN cash_flow_months dcfm ON dcfm.id = dcfe.cash_flow_month_id
        LEFT JOIN users dlu ON dlu.id = dcfm.linked_user_id
        LEFT JOIN firm_transactions dft ON dft.id = d.firm_transaction_id
        LEFT JOIN firms dfi ON dfi.id = dft.firm_id
        LEFT JOIN plot_payments dpp ON dpp.id = d.plot_payment_id
        LEFT JOIN plots dp ON dp.id = dpp.plot_id
        -- Farmer Payments create matching Day Book entries for accounting.  The
        -- farmer payment itself is the approval request, so do not show that
        -- linked accounting mirror as a second request.
        WHERE ${where} AND ${entryTypeFilter}
          AND (d.entry_type <> 'FARMER PAYMENT' OR d.farmer_payment_id IS NULL)
        ORDER BY d.date DESC, d.id DESC
      `;
      await collectEntries(q, params, row => {
        const src = DAYBOOK_TYPE_MAP[row.entry_type] || 'daybook';
        return {
          ...row,
          source: src,
          entry_label: `${row.to_entity || row.particular || 'Entry'} - Dr:₹${row.debit || 0} Cr:₹${row.credit || 0}`,
          module_label: DAYBOOK_LABEL_MAP[row.entry_type] || 'Day Book',
        };
      });
    }
  }

  for (const read of await Promise.all(reads)) {
    if (read.error) throw read.error;
    results.push(...read.rows);
  }

  let historyTotal = 0, historyPage;
  if (history) {
    if (!historyOptions.source || ['edit_request','seek_permission','site_money_transfer','wallet_transfer','wallet_imprest_transfer','imprest','imprest_return','imprest_allocation'].includes(historyOptions.source)) {
      for (const source of await operationalHistorySources(pool, req.user, historyOptions.siteId, {source:historyOptions.source})) {
        await collectEntries(source.sql, source.params);
      }
    }
    const page = await historyReader.read();
    historyPage = page;
    historyTotal = page.total;
    results.splice(0, results.length, ...page.rows);
    if (historyOptions.summary) {
      return res.json({ entries: results, total: historyTotal, page: historyOptions.page, page_size: historyOptions.pageSize,
        has_more: page.hasMore, ...(historyOptions.cursorMode ? { next_cursor: page.nextCursor, snapshot: page.snapshot } : {}) });
    }
  }
  await Promise.all([
    attachModuleChequeDates(history ? results.filter(row => Object.hasOwn(ALLOWED_TABLES, row.source) || String(row.source).startsWith('daybook')) : results, pool, (row) => String(row.source).startsWith('daybook') ? 'day_book' : row.source),
    attachApprovalClientLinks(results),
    (async () => { if (await hasRelation('transaction_documentation')) await enrichTransactionDocumentation(results,req.user); })(),
  ]);

  // Sort combined results by date DESC
  if (!history) results.sort((a, b) => {
    const dA = new Date(a.source === 'plot_status' ? a.created_at : a.date), dB = new Date(b.source === 'plot_status' ? b.created_at : b.date);
    return dB - dA || b.id - a.id;
  });

  const entries = await signApprovalVoucherLinks(results, req.user, pool);
  if (!history && req.query.scope === 'notifications') {
    for (const entry of entries) {
      entry.can_decide = chequeReadyForApproval(entry) && (hasGlobalApprovalOverride(req.user)
        || Number(entry.assigned_admin_id) === Number(req.user.id)
        || (!entry.assigned_admin_id && !req.assignedApprovalsOnly && isModuleAllowed(allowedModules, entry.source)));
    }
  }
  if (history) {
    await Promise.all(entries.map(async entry => {
      entry.can_decide = false;
      if (entry.source === 'seek_permission') entry.attachments = (entry.attachments || []).map(({ name, type, size }) => ({ name, type, size }));
      if (entry.proof_photo_url) entry.proof_photo_url = await signExpenseDocumentUrl(entry.proof_photo_url);
      if (entry.proof_key) { entry.proof_url = await getPlotDocUrl(entry.proof_key); delete entry.proof_key; }
    }));
    return res.json({ entries, total: historyTotal, page: historyOptions.page, page_size: historyOptions.pageSize,
      has_more: historyPage.hasMore, ...(historyOptions.cursorMode ? { next_cursor: historyPage.nextCursor, snapshot: historyPage.snapshot } : {}) });
  }
  res.json({ entries, total: entries.length });
};

export const listAllPending = asyncHandler((req, res) => listApprovalEntries(req, res));
export const listRequestHistory = asyncHandler((req, res) => listApprovalEntries(req, res, { history: true }));

/**
 * GET /approvals/counts
 * Get pending counts per module.
 * Sub-admins only see counts for their allowed modules.
 */
export const getPendingCounts = asyncHandler(async (req, res) => {
  const { site_id } = req.query;
  const allowedModules = await getAllowedModules(req.user, req.assignedApprovalsOnly);

  // Build an "assigned to me" clause for sub-admins lacking module grants —
  // they still need counts for entries delegated directly to them.
  const isSubAdmin = req.user.role === 'sub_admin';
  const scopeClauseFor = (alias, moduleKey) => {
    const ready = ` AND ${chequeReadySql(alias)}`;
    if (!isSubAdmin) return ready;
    if (isModuleAllowed(allowedModules, moduleKey)) return ready;
    return `${ready} AND ${alias}.assigned_admin_id = ${parseInt(req.user.id)}`;
  };

  const siteFilter = site_id ? 'AND site_id = $1' : '';
  const fSiteFilter = site_id ? 'AND f.site_id = $1' : '';
  const params = site_id ? [parseInt(site_id)] : [];

  const vendorCountParams=[...params];
  const vendorCountScope=await vendorApprovalScope('vp',req,vendorCountParams);
  const inventoryCountParams=[...params];
  const inventoryCountScope=await vendorApprovalScope('vip',req,inventoryCountParams,{inventory:true});
  const queries = [
    pool.query(`SELECT COUNT(*)::int AS count FROM farmer_payments fp JOIN farmers f ON fp.farmer_id = f.id WHERE fp.status = 'pending' ${fSiteFilter}${scopeClauseFor('fp', 'farmer_payment')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM plot_commissions pc WHERE pc.status = 'pending' ${site_id ? 'AND pc.site_id = $1' : ''}${scopeClauseFor('pc', 'plot_commission')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM plot_commission_payments pcp WHERE pcp.status = 'pending' ${site_id ? 'AND pcp.site_id = $1' : ''}${scopeClauseFor('pcp', 'plot_commission_payment')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM cash_flow_entries cfe WHERE cfe.status = 'pending' AND cfe.source_module IS NULL ${site_id ? 'AND cfe.site_id = $1' : ''}${scopeClauseFor('cfe', 'cash_flow_entry')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM firm_transactions ft WHERE ft.status = 'pending' ${site_id ? 'AND ft.site_id = $1' : ''}${scopeClauseFor('ft', 'firm_transaction')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM plot_payments pp WHERE pp.status = 'pending' ${site_id ? 'AND pp.site_id = $1' : ''}${scopeClauseFor('pp', 'plot_payment')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM plot_installment_payments pip JOIN plots p ON p.id = pip.plot_id WHERE pip.status = 'pending' ${site_id ? 'AND p.site_id = $1' : ''}${scopeClauseFor('pip', 'plot_installment_payment')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM expenses e WHERE e.status = 'pending' ${site_id ? 'AND e.site_id = $1' : ''}${scopeClauseFor('e', 'expense')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM vendor_payments vp WHERE vp.status = 'pending' ${site_id ? 'AND vp.site_id = $1' : ''}${scopeClauseFor('vp', 'vendor_payment')} AND ${vendorCountScope}`, vendorCountParams),
    pool.query(`SELECT COUNT(*)::int AS count FROM vendor_inventory_payments vip WHERE vip.status = 'pending' AND vip.source_vendor_payment_id IS NULL ${site_id ? 'AND vip.site_id = $1' : ''}${scopeClauseFor('vip', 'vendor_inventory_payment')} AND ${inventoryCountScope}`, inventoryCountParams),
    pool.query(`SELECT COUNT(*)::int AS count FROM plot_registry_payments prp WHERE prp.status = 'pending' AND prp.source_plot_payment_id IS NULL ${site_id ? 'AND prp.site_id = $1' : ''}${scopeClauseFor('prp', 'plot_registry_payment')}`, params),
    // Linked farmer-payment Day Book rows are accounting mirrors, not separate
    // approval requests. Keep the count consistent with /approvals/pending.
    pool.query(`SELECT entry_type, COUNT(*)::int AS count FROM day_book d WHERE d.status = 'pending' AND d.entry_type NOT IN ('CASH FLOW', 'FIRM TRANSACTION', 'PLOT PAYMENT', 'VENDOR PAYMENT') AND (d.entry_type <> 'FARMER PAYMENT' OR d.farmer_payment_id IS NULL) ${site_id ? 'AND d.site_id = $1' : ''}${scopeClauseFor('d', 'daybook')} GROUP BY entry_type`, params),
    // Land sale receipts share the farmer tab (same grant), see fpCount below.
    pool.query(`SELECT COUNT(*)::int AS count FROM land_deal_payments ldp WHERE ldp.status = 'pending' ${site_id ? 'AND ldp.site_id = $1' : ''}${scopeClauseFor('ldp', 'land_deal_payment')}`, params),
    pool.query(`SELECT COUNT(*)::int AS count FROM misc_income_entries mie WHERE mie.status = 'pending' ${site_id ? 'AND mie.site_id = $1' : ''}${scopeClauseFor('mie', 'misc_income_entry')}`, params),
  ];

  const [fp, pc, pcp, cf, ft, pp, pip, ex, vp, vip, prp, db, ldp, mie] = await Promise.all(queries);

  // Day book counts by entry_type
  const dbMap = {};
  for (const row of db.rows) dbMap[row.entry_type] = row.count;

  // "Visible" check — admin / granted module / scoped sub-admin all count as visible.
  // Scoped queries above already restricted to assigned-to-me rows, so their raw count is safe.
  const a = (mod) => !allowedModules || isModuleAllowed(allowedModules, mod) || isSubAdmin;

  const fpCount = a('farmer_payment') ? fp.rows[0].count + ldp.rows[0].count + (a('daybook') ? (dbMap['FARMER PAYMENT'] || 0) : 0) : 0;
  const pcCount = a('plot_commission') || a('plot_commission_payment')
    ? (a('plot_commission') ? pc.rows[0].count : 0) + (a('plot_commission_payment') ? pcp.rows[0].count : 0) + (a('daybook') ? (dbMap['PLOT COMMISSION'] || 0) : 0)
    : 0;
  const exCount = a('expense') ? ex.rows[0].count + (a('daybook') ? (dbMap['EXPENSE'] || 0) : 0) : 0;
  const cfCount = a('cash_flow_entry') ? cf.rows[0].count + (a('daybook') ? Object.entries(dbMap)
    .filter(([et]) => !['FARMER PAYMENT', 'PLOT COMMISSION', 'EXPENSE'].includes(et))
    .reduce((sum, [, count]) => sum + count, 0) : 0) : 0;
  const ftCount = a('firm_transaction') ? ft.rows[0].count : 0;
  const plotStatusCount = await hasRelation('plot_status_approvals')
    ? await pool.query(`SELECT COUNT(*)::int AS count FROM plot_status_approvals pa WHERE pa.status = 'pending' ${site_id ? 'AND pa.site_id = $1' : ''}${scopeClauseFor('pa', 'plot_status')}`, params)
    : { rows: [{ count: 0 }] };
  const psCount = a('plot_status') ? plotStatusCount.rows[0].count : 0;
  const ppCount = a('plot_payment') ? pp.rows[0].count : 0;
  const pipCount = a('plot_installment_payment') ? pip.rows[0].count : 0;
  const vpCount = a('vendor_payment') ? vp.rows[0].count : 0;
  const vipCount = a('vendor_inventory_payment') ? vip.rows[0].count : 0;
  const prpCount = a('plot_registry_payment') ? prp.rows[0].count : 0;
  const mieCount = a('misc_income_entry') ? mie.rows[0].count : 0;
  const partnerProfitCount = !isSubAdmin && await hasRelation('partner_profit_payments')
    ? (await pool.query(`SELECT COUNT(*)::int AS count
        FROM partner_profit_payments ppp JOIN sites s ON s.id=ppp.site_id
       WHERE ppp.status='pending' AND to_jsonb(ppp)->>'approval_requested_at' IS NOT NULL
         AND to_jsonb(ppp)->>'entry_transfer_id' IS NULL ${site_id ? 'AND ppp.site_id=$1' : ''}
         AND ($${params.length + 1}::boolean OR s.organization_id=$${params.length + 2})`,
      [...params, req.user.role === 'super_admin', Number(req.user.organization_id) || 1])).rows[0].count
    : 0;
  const transferCount = await hasRelation('transaction_transfer_approval_requests')
    ? (await pool.query(
      `SELECT COUNT(*)::int AS count FROM transaction_transfer_approval_requests tar
        WHERE tar.status='pending' ${site_id ? 'AND tar.site_id=$1' : ''}${isSubAdmin ? ` AND tar.assigned_admin_id=${parseInt(req.user.id)}` : ''}`,
      params,
    )).rows[0].count
    : 0;

  const counts = {
    farmer_payment: fpCount,
    plot_commission: pcCount,
    cash_flow_entry: cfCount,
    firm_transaction: ftCount,
    plot_status: psCount,
    plot_payment: ppCount,
    plot_installment_payment: pipCount,
    expense: exCount,
    vendor_payment: vpCount,
    vendor_inventory_payment: vipCount,
    plot_registry_payment: prpCount,
    misc_income_entry: mieCount,
    partner_profit_payment: partnerProfitCount,
    transaction_transfer: transferCount,
    total: psCount + fpCount + pcCount + cfCount + ftCount + ppCount + pipCount + exCount + vpCount + vipCount + prpCount + mieCount + partnerProfitCount + transferCount,
  };

  res.json({ ...counts, allowed_modules: allowedModules ? Array.from(allowedModules) : null });
});

// Native payment and allocation decisions share one database transaction;
// triggers own all ledger, wallet, TDS and imprest effects within that commit.
export const decideVendorPayment = async (req,entryId,decision) => {
  if(!Number.isSafeInteger(Number(entryId))||Number(entryId)<=0)throw Object.assign(new Error('Invalid payment id'),{statusCode:400});
  const db=await pool.connect();
  try{
    await db.query('BEGIN');
    const identity=(await db.query('SELECT * FROM vendor_payments WHERE id=$1',[entryId])).rows[0];
    if(!identity)throw Object.assign(new Error('Entry not found'),{statusCode:404});
    await assertConstructionSiteAccess(db,req.user,identity.site_id);
    const parent=(await db.query('SELECT * FROM vendor_commitments WHERE id=$1 FOR UPDATE',[identity.commitment_id])).rows[0];
    const entry=(await db.query('SELECT * FROM vendor_payments WHERE id=$1 FOR UPDATE',[entryId])).rows[0];
    const assigned=Number(entry.assigned_admin_id)===Number(req.user.id);
    if(!hasGlobalApprovalOverride(req.user)&&!assigned){
      if(entry.assigned_admin_id)throw Object.assign(new Error('This entry is assigned to another user for approval'),{statusCode:403});
      if(!isModuleAllowed(await getAllowedModules(req.user,req.assignedApprovalsOnly),'vendor_payment'))throw Object.assign(new Error('You do not have permission to approve this module'),{statusCode:403});
      if(parent?.project_id)await assertConstructionProjectAccess(db,req.user,parent.project_id,entry.site_id);
    }
    const next=decision==='approve'?'approved':'rejected';
    if(entry.status===next){await db.query('COMMIT');return{entry,replayed:true,message:`vendor_payment already ${next}`};}
    if(entry.cancelled_at||entry.status==='rejected'||(decision==='approve'&&entry.status!=='pending'))throw Object.assign(new Error('This payment has already been decided; refresh the approval queue'),{statusCode:409});
    if(decision==='approve'&&parent.status!=='open')throw Object.assign(new Error('Reopen this commitment before approving its pending payments'),{statusCode:409});
    if(decision==='approve'&&!chequeReadyForApproval(entry))throw Object.assign(new Error('Clear the cheque in Pending Cheque Matching before approving it.'),{statusCode:409});
    const result=await db.query(`UPDATE vendor_payments SET status=$2,approved_by=$3,approved_at=NOW(),updated_at=NOW() WHERE id=$1 RETURNING *`,[entryId,next,req.user.id]);
    await db.query(`UPDATE vendor_inventory_payments SET status=$2,approved_by=$3,approved_at=NOW(),cheque_status=$4,cheque_no=$5,updated_at=NOW() WHERE source_vendor_payment_id=$1`,[entryId,next,req.user.id,result.rows[0].cheque_status,result.rows[0].cheque_no]);
    if(parent?.project_id)await recordConstructionActivity(db,{projectId:parent.project_id,actorId:req.user.id,action:`payment_${next}`,entityType:'vendor_payment',entityId:Number(entryId),details:{amount:entry.amount}});
    await db.query('COMMIT');return{entry:result.rows[0],replayed:false,message:`vendor_payment ${next} successfully`};
  }catch(error){await db.query('ROLLBACK');throw translateVendorIntegrityError(error);}
  finally{db.release();}
}

/**
 * PUT /approvals/:id/approve
 * Approve a single entry. source query param specifies the module.
 */
async function reviewPartnerProfitPayment(req, res, status) {
  if (!/^\d+$/.test(req.params.id) || Number(req.params.id) < 1 || Number(req.params.id) > 2147483647) {
    return res.status(400).json({ message: 'Invalid profit payment ID.' });
  }
  const [entry] = await decidePartnerProfitPayments([req.params.id], req.user, status);
  if (!entry) return res.status(409).json({ message: 'This profit payment is no longer available for approval. Refresh the queue.' });
  return res.json({ entry, message: `Partner profit payment ${status}.` });
}

export const approveEntry = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { source } = req.query;
  if(source==='vendor_payment')return res.json(await decideVendorPayment(req,id,'approve'));
  if (source === 'partner_profit_payment') return reviewPartnerProfitPayment(req, res, 'approved');

  if (source === 'transaction_transfer') {
    const result = await decideTransferApproval({ id, reviewer: req.user, decision: 'approve' });
    return res.json(result);
  }

  if (!source || !ALLOWED_TABLES[source]) {
    return res.status(400).json({ message: 'A valid financial source query param is required' });
  }

  const table = getTableName(source);
  const entryId = parseInt(id);

  // Check current status + assignment up-front — assignment overrides module-level permission,
  // so a sub-admin can approve an entry that was explicitly delegated to them even without a
  // blanket module grant.
  const check = await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [entryId]);
  if (!check.rows[0]) return res.status(404).json({ message: 'Entry not found' });
  if(source==='vendor_inventory_payment'&&check.rows[0].source_vendor_payment_id)return res.status(409).json({message:'Review the source vendor payment; this record only allocates it to an inventory item'});
  if(source==='cash_flow_entry'&&check.rows[0].source_module)return res.status(409).json({message:'Approve the owning source transaction instead of its cash-flow mirror'});
  if (check.rows[0].status === 'approved') return res.status(400).json({ message: 'Entry is already approved' });
  if (!chequeReadyForApproval(check.rows[0])) return res.status(409).json({ message: 'Clear the cheque in Pending Cheque Matching before approving it.' });

  const assignedTo = check.rows[0].assigned_admin_id ? parseInt(check.rows[0].assigned_admin_id) : null;
  const isAssignedToCaller = assignedTo === parseInt(req.user.id);

  if (!hasGlobalApprovalOverride(req.user) && !isAssignedToCaller) {
    if (assignedTo) {
      return res.status(403).json({ message: 'This entry is assigned to another user for approval' });
    }
    const allowedModules = await getAllowedModules(req.user, req.assignedApprovalsOnly);
    if (!isModuleAllowed(allowedModules, source)) {
      return res.status(403).json({ message: 'You do not have permission to approve this module' });
    }
  }

  const result = await pool.query(
    `UPDATE ${table} SET status = 'approved', approved_by = $2, approved_at = NOW(), updated_at = NOW() WHERE id = $1 AND ${chequeReadySql(table)} AND status = 'pending'${req.assignedApprovalsOnly ? ' AND assigned_admin_id = $2' : ''} RETURNING *`,
    [entryId, req.user.id]
  );

  if (!result.rows[0]) return res.status(409).json({ message: 'This request has already been decided. Refresh the approval queue.' });
  const entry = result.rows[0];

  if (source === 'firm_transaction') {
    await ensureInboundFirmTransferForApproval(entry, req.user.id);
  }
  if (source === 'plot_installment_payment') {
    await reconcileInstallmentPayment(entryId);
  }
  if (source === 'vendor_payment') {
    await pool.query(
      `UPDATE vendor_inventory_payments
          SET status = 'approved', approved_by = $2, approved_at = NOW(),
              cheque_status = $3, cheque_no = $4, updated_at = NOW()
        WHERE source_vendor_payment_id = $1`,
      [entryId, req.user.id, entry.cheque_status || null, entry.cheque_no || null]
    );
  }
  if (source === 'plot_payment'
    && !['BOUNCED', 'RETURNED'].includes(String(entry.cheque_status || '').toUpperCase())) {
    notifyApprovedPlotPayment(entry).catch((error) => {
      console.error('[Approval] Plot payment notification failed:', error?.message || error);
    });
  }

  if (IMPREST_DEBIT_SOURCES.has(source)) {
    const siteId = await resolveEntrySiteId(source, entry);
    await postApprovedImprestDebit({
      createdBy: entry.created_by,
      amount: parseFloat(entry.debit || entry.amount) || 0,
      referenceId: entryId,
      sourceModule: source,
      remarks: `${source.toUpperCase()} #${entryId}`,
      approvedBy: req.user.id,
      siteId,
      proofKey: entry.imprest_proof_key,
    });
  }

  // Update overall commission status if full amount paid
  if (source === 'plot_commission_payment') {
      try {
          // get the total paid vs total commission
          const sumQuery = `
             SELECT
                pcm.id, CASE WHEN EXISTS(SELECT 1 FROM plots history_plot WHERE history_plot.id=pcm.plot_id AND (CASE WHEN to_jsonb(history_plot) ? 'approval_status' THEN COALESCE(to_jsonb(history_plot)->>'approval_status','pending') ELSE 'approved' END)='approved') THEN COALESCE((to_jsonb(pcm)->>'settlement_commission')::numeric,pcm.total_commission) ELSE pcm.total_commission END AS total_commission,
                COALESCE(SUM(pcp.amount + pcp.tds_amount), 0) as total_paid
             FROM plot_commissions_v2 pcm
             LEFT JOIN plot_commission_payments pcp ON pcm.id = pcp.plot_commission_id
               AND financial_transaction_posts(CASE WHEN pcp.amount < 0 THEN 'credit' ELSE 'debit' END, pcp.status, pcp.payment_mode, pcp.cheque_status)
             WHERE pcm.id = $1
             GROUP BY pcm.id
          `;
          const sumRes = await pool.query(sumQuery, [entry.plot_commission_id]);
          if (sumRes.rows.length > 0) {
              const { id, total_commission, total_paid } = sumRes.rows[0];
              const newStatus = Number(total_paid) >= Number(total_commission) ? 'Completed' : Number(total_paid) > 0 ? 'Partial' : 'Pending';
              await pool.query(`UPDATE plot_commissions_v2 SET status = $1 WHERE id = $2`, [newStatus, id]);
          }
      } catch (err) {
         console.error('[Approval] Failed to calculate commission master status:', err.message);
      }
  }

  await accountWhatsAppHooks.paymentApproved(source, entry);
  if (source === 'plot_status') {
    await accountWhatsAppHooks.plotBooked(
      { ...entry, status: entry.plot_status, approval_status: entry.status },
      entry.approval_original_data,
    );
  }
  res.json({ entry, message: `${source} approved successfully` });
});

/**
 * PUT /approvals/:id/reject
 * Reject a single entry. source query param specifies the module.
 */
export const rejectEntry = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { source } = req.query;
  if(source==='vendor_payment')return res.json(await decideVendorPayment(req,id,'reject'));
  if (source === 'partner_profit_payment') return reviewPartnerProfitPayment(req, res, 'rejected');

  if (source === 'transaction_transfer') {
    const result = await decideTransferApproval({ id, reviewer: req.user, decision: 'reject' });
    return res.json(result);
  }

  if (!source || !ALLOWED_TABLES[source]) {
    return res.status(400).json({ message: 'source query param is required' });
  }

  const table = getTableName(source);
  const entryId = parseInt(id);

  const check = await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [entryId]);
  if (!check.rows[0]) return res.status(404).json({ message: 'Entry not found' });
  if(source==='vendor_inventory_payment'&&check.rows[0].source_vendor_payment_id)return res.status(409).json({message:'Review the source vendor payment; this record only allocates it to an inventory item'});
  if(source==='cash_flow_entry'&&check.rows[0].source_module)return res.status(409).json({message:'Reject the owning source transaction instead of its cash-flow mirror'});
  if (check.rows[0].status === 'rejected') return res.status(400).json({ message: 'Entry is already rejected' });

  const assignedTo = check.rows[0].assigned_admin_id ? parseInt(check.rows[0].assigned_admin_id) : null;
  const isAssignedToCaller = assignedTo === parseInt(req.user.id);

  if (!hasGlobalApprovalOverride(req.user) && !isAssignedToCaller) {
    if (assignedTo) {
      return res.status(403).json({ message: 'This entry is assigned to another user for approval' });
    }
    const allowedModules = await getAllowedModules(req.user, req.assignedApprovalsOnly);
    if (!isModuleAllowed(allowedModules, source)) {
      return res.status(403).json({ message: 'You do not have permission to reject this module' });
    }
  }

  const wasApproved = check.rows[0].status === 'approved';

  const result = await pool.query(
    `UPDATE ${table} SET status = 'rejected', approved_by = $2, approved_at = NOW(), updated_at = NOW() WHERE id = $1${source === 'plot_status' ? " AND status = 'pending'" : ''}${req.assignedApprovalsOnly ? ' AND assigned_admin_id = $2' : ''} RETURNING *`,
    [entryId, req.user.id]
  );

  if (!result.rows[0]) return res.status(409).json({ message: 'This request has already been decided. Refresh the approval queue.' });
  if (source === 'plot_installment_payment') {
    await reconcileInstallmentPayment(entryId);
  }
  if (source === 'vendor_payment') {
    await pool.query(
      `UPDATE vendor_inventory_payments
          SET status = 'rejected', approved_by = $2, approved_at = NOW(), updated_at = NOW()
        WHERE source_vendor_payment_id = $1`,
      [entryId, req.user.id]
    );
  }

  // Reverse imprest deduction if entry was previously approved.
  const IMPREST_SOURCES = ['expense', 'farmer_payment', 'plot_commission_payment', 'vendor_payment', 'daybook'];
  if (wasApproved && IMPREST_SOURCES.includes(source)) {
    const entry = result.rows[0];
    const debitAmount = parseFloat(entry.debit || entry.amount) || 0;
    const siteId = await resolveEntrySiteId(source, entry);
    await reverseApprovedImprestDebit({
      createdBy: entry.created_by,
      amount: debitAmount,
      referenceId: entryId,
      sourceModule: source,
      remarks: `${source.toUpperCase()} #${entryId}`,
      reversedBy: req.user.id,
      siteId,
    });
  }

  // Update overall commission status if plot_commission_payment was rejected
  if (source === 'plot_commission_payment') {
    const entry = result.rows[0];
    if (entry.plot_commission_id) {
      try {
        const sumQuery = `
          SELECT
            pcm.id, CASE WHEN EXISTS(SELECT 1 FROM plots history_plot WHERE history_plot.id=pcm.plot_id AND (CASE WHEN to_jsonb(history_plot) ? 'approval_status' THEN COALESCE(to_jsonb(history_plot)->>'approval_status','pending') ELSE 'approved' END)='approved') THEN COALESCE((to_jsonb(pcm)->>'settlement_commission')::numeric,pcm.total_commission) ELSE pcm.total_commission END AS total_commission,
            COALESCE(SUM(pcp.amount + pcp.tds_amount), 0) as total_paid
          FROM plot_commissions_v2 pcm
          LEFT JOIN plot_commission_payments pcp ON pcm.id = pcp.plot_commission_id
            AND financial_transaction_posts(CASE WHEN pcp.amount < 0 THEN 'credit' ELSE 'debit' END, pcp.status, pcp.payment_mode, pcp.cheque_status)
          WHERE pcm.id = $1
          GROUP BY pcm.id
        `;
        const sumRes = await pool.query(sumQuery, [entry.plot_commission_id]);
        if (sumRes.rows.length > 0) {
          const { id, total_commission, total_paid } = sumRes.rows[0];
          const newStatus = Number(total_paid) >= Number(total_commission) ? 'Completed' : Number(total_paid) > 0 ? 'Partial' : 'Pending';
          await pool.query(`UPDATE plot_commissions_v2 SET status = $1 WHERE id = $2`, [newStatus, id]);
        }
      } catch (err) {
        console.error('[Approval] Failed to update commission status after rejection:', err.message);
      }
    }
  }

  res.json({ entry: result.rows[0], message: `${source} rejected` });
});

/**
 * PUT /approvals/:id/voucher
 * Attach an already-uploaded voucher/bill URL to an entry, from the pending
 * lookout queue — every source table carries a `voucher_url` column, so one
 * write clears the "missing voucher" flag regardless of module.
 * Body: { voucher_url }
 */
export const attachVoucher = asyncHandler(async (req, res) => {
  if (req.query.source === 'plot_status') return res.status(400).json({ message: 'Plot status approvals do not have payment vouchers' });
  const { id } = req.params;
  const { source } = req.query;
  const { voucher_url } = req.body;

  if (!source || !ALLOWED_TABLES[source]) {
    return res.status(400).json({ message: 'source query param is required' });
  }
  if (!voucher_url || typeof voucher_url !== 'string') {
    return res.status(400).json({ message: 'voucher_url is required' });
  }
  if (source === 'partner_profit_payment' && !hasGlobalApprovalOverride(req.user)) {
    return res.status(403).json({ message: 'Administrator access is required for partner profit payments.' });
  }

  const table = getTableName(source);
  const entryId = parseInt(id);

  const siteColumn = source === 'partner_profit_payment' ? ', site_id' : '';
  const check = await pool.query(`SELECT id, assigned_admin_id${siteColumn} FROM ${table} WHERE id = $1`, [entryId]);
  if (!check.rows[0]) return res.status(404).json({ message: 'Entry not found' });
  if (source === 'partner_profit_payment') await assertPartnerProfitSite(req.user, check.rows[0].site_id);

  const assignedTo = check.rows[0].assigned_admin_id ? parseInt(check.rows[0].assigned_admin_id) : null;
  const isAssignedToCaller = assignedTo === parseInt(req.user.id);
  if (!hasGlobalApprovalOverride(req.user) && !isAssignedToCaller) {
    if (assignedTo) {
      return res.status(403).json({ message: 'This entry is assigned to another user' });
    }
    const allowedModules = await getAllowedModules(req.user);
    if (!isModuleAllowed(allowedModules, source)) {
      return res.status(403).json({ message: 'You do not have permission to update this module' });
    }
  }

  const result = await pool.query(
    `UPDATE ${table} SET voucher_url = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
    [entryId, voucher_url]
  );
  res.json({ entry: result.rows[0], message: 'Voucher attached' });
});

/**
 * POST /approvals/bulk-approve
 * Approve multiple entries across modules at once.
 * Body: { items: [{ id, source }, ...] }
 */
export const bulkApprove = asyncHandler(async (req, res) => {
  const { items } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: 'items array is required' });
  }

  // Group by source table
  const grouped = {};
  for (const item of items) {
    if (!ALLOWED_TABLES[item.source] || item.source==='vendor_payment' || item.source === 'partner_profit_payment') continue;
    const table = getTableName(item.source);
    if (!grouped[table]) grouped[table] = [];
    grouped[table].push(parseInt(item.id));
  }

  let totalApproved = 0;
  let skippedEntries = 0;
  for(const item of items.filter(item=>item.source==='vendor_payment')){
    try{const result=await decideVendorPayment(req,item.id,'approve');if(result.replayed)skippedEntries++;else totalApproved++;}
    catch(error){if([403,404,409].includes(error.statusCode))skippedEntries++;else throw error;}
  }
  const affectedCommissions = new Set();
  const canOverrideAssignment = hasGlobalApprovalOverride(req.user);
  const partnerProfitIds = items.filter(item => item.source === 'partner_profit_payment').map(item => item.id);
  if (partnerProfitIds.length) {
    const partnerPayments = canOverrideAssignment ? await decidePartnerProfitPayments(partnerProfitIds, req.user, 'approved') : [];
    totalApproved += partnerPayments.length;
    skippedEntries += partnerProfitIds.length - partnerPayments.length;
  }

  for (const item of items.filter((entry) => entry.source === 'transaction_transfer')) {
    await decideTransferApproval({ id: item.id, reviewer: req.user, decision: 'approve' });
    totalApproved += 1;
  }

  for (const [table, ids] of Object.entries(grouped)) {
    if (ids.length === 0) continue;
    const assignmentClause = canOverrideAssignment
      ? ''
      : req.assignedApprovalsOnly ? ' AND assigned_admin_id = $3'
      : ' AND (assigned_admin_id IS NULL OR assigned_admin_id = $3)';
    const result = await pool.query(
      `UPDATE ${table} SET status = 'approved', approved_by = $2, approved_at = NOW(), updated_at = NOW()
       WHERE id = ANY($1::int[]) AND status = 'pending' AND ${chequeReadySql(table)}${table==='cash_flow_entries'?' AND source_module IS NULL':table==='vendor_inventory_payments'?' AND source_vendor_payment_id IS NULL':''}${assignmentClause}
       RETURNING *`,
      canOverrideAssignment ? [ids, req.user.id] : [ids, req.user.id, req.user.id]
    );

    if (table === 'firm_transactions') {
      for (const row of result.rows) {
        await ensureInboundFirmTransferForApproval(row, req.user.id);
      }
    }
    if (table === 'plot_installment_payments') {
      for (const row of result.rows) await reconcileInstallmentPayment(row.id);
    }
    if (table === 'vendor_payments' && result.rows.length > 0) {
      await pool.query(
        `UPDATE vendor_inventory_payments vip
            SET status = 'approved', approved_by = $2, approved_at = NOW(),
                cheque_status = vp.cheque_status, cheque_no = vp.cheque_no, updated_at = NOW()
           FROM vendor_payments vp
          WHERE vip.source_vendor_payment_id = vp.id
            AND vp.id = ANY($1::int[])`,
        [result.rows.map((row) => row.id), req.user.id]
      );
    }
    if (table === 'plot_payments') {
      for (const row of result.rows) {
        if (!['BOUNCED', 'RETURNED'].includes(String(row.cheque_status || '').toUpperCase())) {
          notifyApprovedPlotPayment(row).catch((error) => {
            console.error('[Approval] Plot payment notification failed:', error?.message || error);
          });
        }
      }
    }
    const sourceKey = SOURCE_BY_TABLE[table];
    if (IMPREST_DEBIT_SOURCES.has(sourceKey)) {
      for (const row of result.rows) {
        const siteId = await resolveEntrySiteId(sourceKey, row);
        await postApprovedImprestDebit({
          createdBy: row.created_by,
          amount: parseFloat(row.debit || row.amount) || 0,
          referenceId: row.id,
          sourceModule: sourceKey,
          remarks: `${sourceKey.toUpperCase()} #${row.id}`,
          approvedBy: req.user.id,
          siteId,
          proofKey: row.imprest_proof_key,
        });
      }
    }

    // Track plot commission payments for status update
    if (table === 'plot_commission_payments') {
      for (const row of result.rows) {
        if (row.plot_commission_id) {
          affectedCommissions.add(row.plot_commission_id);
        }
      }
    }
    for (const row of result.rows) {
      await accountWhatsAppHooks.paymentApproved(sourceKey, row);
      if (sourceKey === 'plot_status') {
        await accountWhatsAppHooks.plotBooked(
          { ...row, status: row.plot_status, approval_status: row.status },
          row.approval_original_data,
        );
      }
    }
    totalApproved += result.rowCount;
    skippedEntries += (ids.length - result.rowCount);
  }

  // Update commission statuses for all affected commissions
  if (affectedCommissions.size > 0) {
    try {
      for (const commissionId of affectedCommissions) {
        const sumQuery = `
          SELECT
            pcm.id, CASE WHEN EXISTS(SELECT 1 FROM plots history_plot WHERE history_plot.id=pcm.plot_id AND (CASE WHEN to_jsonb(history_plot) ? 'approval_status' THEN COALESCE(to_jsonb(history_plot)->>'approval_status','pending') ELSE 'approved' END)='approved') THEN COALESCE((to_jsonb(pcm)->>'settlement_commission')::numeric,pcm.total_commission) ELSE pcm.total_commission END AS total_commission,
            COALESCE(SUM(pcp.amount + pcp.tds_amount), 0) as total_paid
          FROM plot_commissions_v2 pcm
          LEFT JOIN plot_commission_payments pcp ON pcm.id = pcp.plot_commission_id
            AND financial_transaction_posts(CASE WHEN pcp.amount < 0 THEN 'credit' ELSE 'debit' END, pcp.status, pcp.payment_mode, pcp.cheque_status)
          WHERE pcm.id = $1
          GROUP BY pcm.id
        `;
        const sumRes = await pool.query(sumQuery, [commissionId]);
        if (sumRes.rows.length > 0) {
          const { id, total_commission, total_paid } = sumRes.rows[0];
          const newStatus = Number(total_paid) >= Number(total_commission) ? 'Completed' : Number(total_paid) > 0 ? 'Partial' : 'Pending';
          await pool.query(`UPDATE plot_commissions_v2 SET status = $1 WHERE id = $2`, [newStatus, id]);
        }
      }
    } catch (err) {
      console.error('[Approval] Failed to update commission statuses in bulk approve:', err.message);
    }
  }

  const msg = skippedEntries > 0
    ? `${totalApproved} entries approved, ${skippedEntries} skipped (uncleared, already decided, or assigned to another approver)`
    : `${totalApproved} entries approved successfully`;
  res.json({ message: msg, count: totalApproved, skippedEntries });
});

/**
 * POST /approvals/bulk-reject
 * Reject multiple entries across modules at once.
 * Body: { items: [{ id, source }, ...] }
 */
export const bulkReject = asyncHandler(async (req, res) => {
  const { items } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: 'items array is required' });
  }

  const grouped = {};
  for (const item of items) {
    if (!ALLOWED_TABLES[item.source] || item.source==='vendor_payment' || item.source === 'partner_profit_payment') continue;
    const table = getTableName(item.source);
    if (!grouped[table]) grouped[table] = [];
    grouped[table].push(parseInt(item.id));
  }

  let totalRejected = 0;
  let skippedAssignedToOthers = 0;
  for(const item of items.filter(item=>item.source==='vendor_payment')){
    try{const result=await decideVendorPayment(req,item.id,'reject');if(result.replayed)skippedAssignedToOthers++;else totalRejected++;}
    catch(error){if([403,404,409].includes(error.statusCode))skippedAssignedToOthers++;else throw error;}
  }
  const affectedCommissions = new Set();
  const canOverrideAssignment = hasGlobalApprovalOverride(req.user);
  const partnerProfitIds = items.filter(item => item.source === 'partner_profit_payment').map(item => item.id);
  if (partnerProfitIds.length) {
    const partnerPayments = canOverrideAssignment ? await decidePartnerProfitPayments(partnerProfitIds, req.user, 'rejected') : [];
    totalRejected += partnerPayments.length;
    skippedAssignedToOthers += partnerProfitIds.length - partnerPayments.length;
  }

  for (const item of items.filter((entry) => entry.source === 'transaction_transfer')) {
    await decideTransferApproval({ id: item.id, reviewer: req.user, decision: 'reject' });
    totalRejected += 1;
  }

  for (const [table, ids] of Object.entries(grouped)) {
    if (ids.length === 0) continue;
    const assignmentClause = canOverrideAssignment
      ? ''
      : req.assignedApprovalsOnly ? ' AND assigned_admin_id = $3'
      : ' AND (assigned_admin_id IS NULL OR assigned_admin_id = $3)';
    const result = await pool.query(
      `UPDATE ${table} SET status = 'rejected', approved_by = $2, approved_at = NOW(), updated_at = NOW()
       WHERE id = ANY($1::int[]) AND status = 'pending'${table==='cash_flow_entries'?' AND source_module IS NULL':table==='vendor_inventory_payments'?' AND source_vendor_payment_id IS NULL':''}${assignmentClause}
       RETURNING *`,
      canOverrideAssignment ? [ids, req.user.id] : [ids, req.user.id, req.user.id]
    );

    // Track plot commission payments for status update
    if (table === 'plot_commission_payments') {
      for (const row of result.rows) {
        if (row.plot_commission_id) {
          affectedCommissions.add(row.plot_commission_id);
        }
      }
    }
    if (table === 'plot_installment_payments') {
      for (const row of result.rows) await reconcileInstallmentPayment(row.id);
    }
    if (table === 'vendor_payments' && result.rows.length > 0) {
      await pool.query(
        `UPDATE vendor_inventory_payments
            SET status = 'rejected', approved_by = $2, approved_at = NOW(), updated_at = NOW()
          WHERE source_vendor_payment_id = ANY($1::int[])`,
        [result.rows.map((row) => row.id), req.user.id]
      );
    }

    totalRejected += result.rowCount;
    skippedAssignedToOthers += (ids.length - result.rowCount);
  }

  // Update commission statuses for all affected commissions
  if (affectedCommissions.size > 0) {
    try {
      for (const commissionId of affectedCommissions) {
        const sumQuery = `
          SELECT
            pcm.id, CASE WHEN EXISTS(SELECT 1 FROM plots history_plot WHERE history_plot.id=pcm.plot_id AND (CASE WHEN to_jsonb(history_plot) ? 'approval_status' THEN COALESCE(to_jsonb(history_plot)->>'approval_status','pending') ELSE 'approved' END)='approved') THEN COALESCE((to_jsonb(pcm)->>'settlement_commission')::numeric,pcm.total_commission) ELSE pcm.total_commission END AS total_commission,
            COALESCE(SUM(pcp.amount + pcp.tds_amount), 0) as total_paid
          FROM plot_commissions_v2 pcm
          LEFT JOIN plot_commission_payments pcp ON pcm.id = pcp.plot_commission_id
            AND financial_transaction_posts(CASE WHEN pcp.amount < 0 THEN 'credit' ELSE 'debit' END, pcp.status, pcp.payment_mode, pcp.cheque_status)
          WHERE pcm.id = $1
          GROUP BY pcm.id
        `;
        const sumRes = await pool.query(sumQuery, [commissionId]);
        if (sumRes.rows.length > 0) {
          const { id, total_commission, total_paid } = sumRes.rows[0];
          const newStatus = Number(total_paid) >= Number(total_commission) ? 'Completed' : Number(total_paid) > 0 ? 'Partial' : 'Pending';
          await pool.query(`UPDATE plot_commissions_v2 SET status = $1 WHERE id = $2`, [newStatus, id]);
        }
      }
    } catch (err) {
      console.error('[Approval] Failed to update commission statuses in bulk reject:', err.message);
    }
  }

  const msg = skippedAssignedToOthers > 0
    ? `${totalRejected} entries rejected, ${skippedAssignedToOthers} skipped (assigned to other admins)`
    : `${totalRejected} entries rejected`;
  res.json({ message: msg, count: totalRejected, skippedAssignedToOthers });
});

// ══════════════════════════════════════════════════
//  CHEQUE STATUS UPDATE (Admin)
// ══════════════════════════════════════════════════

/**
 * GET /approvals/cheques
 * List all cheque entries across modules (for admin cheque management tab).
 * Query: ?site_id=X&status=PENDING|CLEARED|BOUNCED|RETURNED|all
 */
export const listChequeEntries = asyncHandler(async (req, res) => {
  const { site_id, status } = req.query;

  const statusFilter = status && status !== 'all' ? status.toUpperCase() : null;
  // Migration 104 adds this link so an inventory allocation is not listed a
  // second time beside its parent vendor payment. Older databases do not have
  // the column yet; detect that shape so the whole cheque dashboard remains
  // usable while they are upgraded.
  const inventoryColumnResult = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'vendor_inventory_payments'
          AND column_name = 'source_vendor_payment_id'
     ) AS has_source_vendor_payment_id,
     EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'vendor_inventory_payments'
          AND column_name = 'cheque_status'
     ) AS has_cheque_status`
  );
  const inventoryColumns = inventoryColumnResult.rows[0] || {};
  const inventorySourceFilter = inventoryColumns.has_source_vendor_payment_id
    ? ' AND t.source_vendor_payment_id IS NULL'
    : '';
  const inventorySupportsChequeStatus = Boolean(inventoryColumns.has_cheque_status);

  // Build UNION ALL query across all relevant tables
  const queries = [];
  const params = [];
  let paramIdx = 0;

  const addQuery = (table, source, labelExpr, siteCol = 'site_id') => {
    paramIdx++;
    const siteParam = site_id ? `AND t.${siteCol} = $${paramIdx}` : '';
    const statusParam = statusFilter ? `AND t.cheque_status = $${paramIdx + (site_id ? 0 : 0)}` : '';

    // Build WHERE parts dynamically
    const whereParts = ['t.cheque_status IS NOT NULL'];
    if (site_id) { params.push(parseInt(site_id)); whereParts.push(`t.${siteCol} = $${params.length}`); }
    if (statusFilter) { params.push(statusFilter); whereParts.push(`t.cheque_status = $${params.length}`); }

    const debitCol = table === 'firm_transactions' ? 'debit' : table === 'plot_commission_payments' ? 'amount' : table === 'plot_payments' ? 'amount' : table === 'plot_registry_payments' ? 'amount' : 'debit';
    const creditCol = table === 'firm_transactions' ? 'credit' : table === 'plot_commission_payments' ? '0' : table === 'plot_payments' ? '0' : table === 'plot_registry_payments' ? '0' : 'credit';

    queries.push(`
      SELECT t.id, '${source}' AS source, ${labelExpr} AS entry_label,
        COALESCE(t.${debitCol}, 0)::numeric AS debit, COALESCE(t.${creditCol}, 0)::numeric AS credit,
        t.cheque_no, t.cheque_status, t.date,
        t.${siteCol} AS site_id, s.name AS site_name,
        t.created_at, t.updated_at
      FROM ${table} t
      LEFT JOIN sites s ON s.id = t.${siteCol}
      WHERE ${whereParts.join(' AND ')}
    `);
  };

  // Reset params for each call — we'll use a simpler approach
  params.length = 0;

  // Build all sub-queries with shared param indices
  const whereParts = (siteCol = 'site_id') => {
    const parts = ["UPPER(COALESCE(t.cheque_status, '')) <> ''"];
    if (site_id) parts.push(`t.${siteCol} = $1`);
    if (statusFilter) parts.push(`UPPER(COALESCE(t.cheque_status, '')) = $${site_id ? 2 : 1}`);
    return parts.join(' AND ');
  };

  const allParams = [];
  if (site_id) allParams.push(parseInt(site_id));
  if (statusFilter) allParams.push(statusFilter);

  const vendorChequeScope=await vendorApprovalScope('t',req,allParams);
  const inventoryChequeScope=await vendorApprovalScope('t',req,allParams,{inventory:true});
  const unionParts = [
    `SELECT t.id, 'plot_commission' AS source, 'Commission - ' || COALESCE(t.particular, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      t.plot_no, NULL::text AS booked_by
    FROM plot_commissions t LEFT JOIN sites s ON s.id = t.site_id
    WHERE ${whereParts()}`,

    `SELECT t.id, 'farmer_payment' AS source, COALESCE(t.particular, '') || ' - ' || COALESCE(f.name, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      f.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM farmer_payments t
    LEFT JOIN farmers f ON f.id = t.farmer_id
    LEFT JOIN sites s ON s.id = f.site_id
    WHERE UPPER(COALESCE(t.cheque_status, '')) <> ''${site_id ? ` AND f.site_id = $1` : ''}${statusFilter ? ` AND UPPER(COALESCE(t.cheque_status, '')) = $${site_id ? 2 : 1}` : ''}`,

    `SELECT t.id, 'plot_commission_payment' AS source, 'Commission Payment #' || t.id AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      pc.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM plot_commission_payments t
    LEFT JOIN plot_commissions_v2 pc ON pc.id = t.plot_commission_id
    LEFT JOIN sites s ON s.id = pc.site_id
    WHERE UPPER(COALESCE(t.cheque_status, '')) <> ''${site_id ? ` AND pc.site_id = $1` : ''}${statusFilter ? ` AND UPPER(COALESCE(t.cheque_status, '')) = $${site_id ? 2 : 1}` : ''}`,

    `SELECT t.id, 'firm_transaction' AS source, COALESCE(t.description, '') || CASE WHEN t.name IS NOT NULL THEN ' - ' || t.name ELSE '' END AS entry_label,
      COALESCE(GREATEST(t.debit, t.credit), 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM firm_transactions t
    LEFT JOIN sites s ON s.id = t.site_id
    WHERE ${whereParts()}`,

    `SELECT t.id, 'plot_payment' AS source, 'Plot Payment - ' || COALESCE(p.plot_no, '') || ' ' || COALESCE(p.buyer_name, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      p.plot_no, t.booked_by
    FROM plot_payments t
    LEFT JOIN sites s ON s.id = t.site_id
    LEFT JOIN plots p ON p.id = t.plot_id
    WHERE ${whereParts()}`,

    `SELECT t.id, 'plot_installment_payment' AS source, 'Plot Installment - ' || COALESCE(p.plot_no, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.payment_date AS date,
      p.site_id, s.name AS site_name, t.created_at,
      p.plot_no, NULL::text AS booked_by
    FROM plot_installment_payments t
    LEFT JOIN plots p ON p.id = t.plot_id
    LEFT JOIN sites s ON s.id = p.site_id
    WHERE UPPER(COALESCE(t.cheque_status, '')) <> ''${site_id ? ` AND p.site_id = $1` : ''}${statusFilter ? ` AND UPPER(COALESCE(t.cheque_status, '')) = $${site_id ? 2 : 1}` : ''}`,

    `SELECT t.id, 'expense' AS source, COALESCE(t.remark, t.category, '') AS entry_label,
      COALESCE(GREATEST(t.debit, t.credit), 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM expenses t
    LEFT JOIN sites s ON s.id = t.site_id
    WHERE ${whereParts()}`,

    `SELECT t.id, 'vendor_payment' AS source, 'Vendor - ' || COALESCE(vc.vendor_name, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.payment_date AS date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM vendor_payments t
    LEFT JOIN sites s ON s.id = t.site_id
    LEFT JOIN vendor_commitments vc ON vc.id = t.commitment_id
    WHERE ${whereParts()} AND ${vendorChequeScope}`,

    ...(inventorySupportsChequeStatus ? [`SELECT t.id, 'vendor_inventory_payment' AS source, 'Inventory - ' || COALESCE(vio.item_name, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.payment_date AS date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM vendor_inventory_payments t
    LEFT JOIN sites s ON s.id = t.site_id
    LEFT JOIN vendor_inventory_orders vio ON vio.id = t.order_id
    WHERE ${whereParts()}${inventorySourceFilter} AND ${inventoryChequeScope}`] : []),

    `SELECT t.id, 'cash_flow_entry' AS source, COALESCE(t.particular, '') AS entry_label,
      COALESCE(GREATEST(t.debit, t.credit), 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM cash_flow_entries t
    LEFT JOIN sites s ON s.id = t.site_id
    WHERE ${whereParts()} AND t.source_module IS NULL`,

    `SELECT t.id, 'plot_registry_payment' AS source, 'Registry Payment #' || t.id AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.payment_date AS date,
      r.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM plot_registry_payments t
    LEFT JOIN plot_registries r ON r.id = t.registry_id
    LEFT JOIN sites s ON s.id = r.site_id
    WHERE UPPER(COALESCE(t.cheque_status, '')) <> ''${site_id ? ` AND r.site_id = $1` : ''}${statusFilter ? ` AND UPPER(COALESCE(t.cheque_status, '')) = $${site_id ? 2 : 1}` : ''}`,

    `SELECT t.id, 'land_deal_payment' AS source, 'Land Sale - ' || COALESCE(d.buyer_name, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM land_deal_payments t
    LEFT JOIN land_deals d ON d.id = t.land_deal_id
    LEFT JOIN sites s ON s.id = t.site_id
    WHERE ${whereParts()}`,

    `SELECT t.id, 'misc_income_entry' AS source, 'Misc Income - ' || COALESCE(c.name, '') || COALESCE(' - ' || t.party_name, '') AS entry_label,
      COALESCE(t.amount, 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM misc_income_entries t
    LEFT JOIN misc_income_categories c ON c.id = t.category_id
    LEFT JOIN sites s ON s.id = t.site_id
    WHERE ${whereParts()}`,

    `SELECT t.id, 'daybook' AS source, COALESCE(t.particular, '') AS entry_label,
      COALESCE(GREATEST(t.debit, t.credit), 0)::numeric AS amount, t.cheque_no, t.cheque_status, t.date,
      t.site_id, s.name AS site_name, t.created_at,
      NULL::text AS plot_no, NULL::text AS booked_by
    FROM day_book t
    LEFT JOIN sites s ON s.id = t.site_id
    WHERE ${whereParts()} AND t.farmer_payment_id IS NULL AND t.commission_id IS NULL AND t.cash_flow_entry_id IS NULL AND t.firm_transaction_id IS NULL AND t.plot_payment_id IS NULL AND t.vendor_payment_id IS NULL`,
  ];

  const fullQuery = unionParts.join('\nUNION ALL\n') + '\nORDER BY created_at DESC';

  const result = await pool.query(fullQuery, allParams);

  await attachModuleChequeDates(result.rows, pool);
  await attachApprovalClientLinks(result.rows);

  // Count by status
  const statusCounts = { PENDING: 0, CLEARED: 0, BOUNCED: 0, RETURNED: 0 };
  result.rows.forEach(r => {
    const normalizedStatus = String(r.cheque_status || '').toUpperCase();
    if (statusCounts[normalizedStatus] !== undefined) statusCounts[normalizedStatus]++;
  });

  res.json({ entries: result.rows, counts: statusCounts, total: result.rows.length });
});

/**
 * PATCH /approvals/cheque-status
 * Update cheque_status for a payment entry (admin only).
 * Body: { id, source, cheque_status }
 * Valid cheque_status values: PENDING, CLEARED, BOUNCED, RETURNED
 */
export const updateChequeStatus = asyncHandler(async (req, res) => {
  // Preserve the original accounting debit/credit values. The shared command
  // changes cheque metadata only; ledger views exclude bounced/returned rows.
  const { id, source, cheque_status, cheque_no, cheque_transaction_date } = req.body;

  if (!id || !source || !cheque_status) {
    return res.status(400).json({ message: 'id, source, and cheque_status are required' });
  }

  const normalizedStatus = String(cheque_status).toUpperCase();
  if (!CHEQUE_STATUSES.includes(normalizedStatus)) {
    return res.status(400).json({ message: `cheque_status must be one of: ${CHEQUE_STATUSES.join(', ')}` });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await updateChequeStatusRecord(client, {
      source,
      entryId: id,
      status: normalizedStatus,
      chequeNo: cheque_no,
      chequeTransactionDate: cheque_transaction_date,
      requireTransactionDate: true,
      authorizeSite: async (siteId) => {
        if (['admin', 'super_admin'].includes(req.user.role)) return;
        const allowed = await client.query('SELECT 1 FROM user_sites WHERE user_id = $1 AND site_id = $2 LIMIT 1', [req.user.id, siteId]);
        if (!allowed.rows.length) throw Object.assign(new Error('Access denied to this site'), { statusCode: 403 });
      },
    });
    await client.query('COMMIT');
    await accountWhatsAppHooks.chequeCommitted(source, result);
    res.json({ entry: result.after, message: `Cheque status updated to ${normalizedStatus}` });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});
