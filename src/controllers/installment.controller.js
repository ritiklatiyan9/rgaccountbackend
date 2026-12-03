import asyncHandler from '../utils/asyncHandler.js';
import { installmentModel, installmentPaymentModel } from '../models/Installment.model.js';
import { plotModel } from '../models/Plot.model.js';
import pool from '../config/db.js';
import { indiaDate, loadOverduePolicy } from '../services/installmentOverduePolicy.service.js';
import { isUnnNovemberBooking, unnShopInstallmentDeadlines, UNN_SHOP_GRACE_DAYS } from '../services/unnShopInstallmentTerms.js';
import { resolveEntryVisibility } from '../services/entryVisibility.service.js';
import {
  allocateInstallmentPayments,
  sumDirectPayments,
} from '../services/installmentAllocation.service.js';

const plotPaymentPosts = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `financial_transaction_posts('credit', ${p}status, ${p}payment_type, ${p}cheque_status)`;
};

/** Read-only policy summary for the payment and tracker workspaces. */
export const installmentOverduePolicy = asyncHandler(async (req, res) => {
  const siteId = Number(req.query.site_id);
  const policy = await loadOverduePolicy(siteId, pool);
  const settings = (await pool.query(
    `SELECT s.enabled,t.status AS template_status FROM account_whatsapp_stage_settings s
     LEFT JOIN account_whatsapp_templates t ON t.site_id=s.site_id AND t.name=s.template_name AND t.archived_at IS NULL
     WHERE s.site_id=$1 AND s.event='INSTALLMENT_OVERDUE'`, [siteId],
  )).rows[0];
  res.json({ policy, automation_enabled: process.env.WHATSAPP_ENABLED === 'true' && Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID && settings?.enabled && settings?.template_status === 'APPROVED') });
});

const applyProjectInterestPolicy = (plot, policy) => {
  if (policy?.kind === 'annual_interest') Object.assign(plot, {
    interest_enabled: true, interest_rate: policy.annual_rate, interest_type: 'per_year',
  });
  return plot;
};
const installmentPaymentPosts = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `financial_transaction_posts('credit', ${p}status, ${p}payment_mode, ${p}cheque_status)`;
};

let hasGracePeriodColumnCache = null;
const hasGracePeriodColumn = async () => {
  if (hasGracePeriodColumnCache !== null) return hasGracePeriodColumnCache;
  const { rows } = await pool.query(
    `SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_name = 'plots' AND column_name = 'grace_period_days'
    ) AS exists_col`
  );
  hasGracePeriodColumnCache = !!rows[0]?.exists_col;
  return hasGracePeriodColumnCache;
};

// ══════════════════════════════════════════════════
//  INTEREST CALCULATION HELPERS
// ══════════════════════════════════════════════════

function calculateInterest(remainingAmount, rate, type, fromDate, toDate) {
  if (!rate || rate <= 0 || remainingAmount <= 0) return 0;
  const from = new Date(indiaDate(fromDate));
  const to = new Date(indiaDate(toDate));
  if (to <= from) return 0;

  const diffMs = to - from;
  const diffDays = diffMs / (1000 * 60 * 60 * 24);

  let periods = 0;
  switch (type) {
    case 'per_day':     periods = diffDays; break;
    case 'per_month':   periods = diffDays / 30; break;
    case 'per_quarter': periods = diffDays / 90; break;
    case 'per_year':    periods = diffDays / 365; break;
    default:            periods = diffDays / 30; break;
  }

  return Math.round(remainingAmount * (rate / 100) * periods * 100) / 100;
}

// ══════════════════════════════════════════════════
//  PAYMENT REMINDERS
// ══════════════════════════════════════════════════

/**
 * Build the full, deduplicated reminder list for a site (no pagination).
 * Single source of truth — used by the reminders API and by the SMS reminder
 * job, so both agree on who is overdue/due and by how much.
 */
export const buildPaymentReminders = async (site_id, creatorId = null) => {
  const todayStr = indiaDate();
  const todayMs = new Date(todayStr).getTime();
  const DAY = 86400000;
  const fmt = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 });

  // 1. All plots in the site with remaining balance
  const plotRes = await pool.query(
    `SELECT p.id, p.unit_type, p.unit_details, p.plot_no, p.block, p.buyer_name, p.sale_price,
            p.booking_date, p.booking_by, p.interest_enabled,
            p.interest_rate, p.interest_type, p.assigned_admin_id
     FROM plots p
     WHERE p.site_id = $1
       AND UPPER(COALESCE(p.status, '')) NOT IN ('AVAILABLE', 'CANCELLED')
     ORDER BY p.plot_no ASC`,
    [parseInt(site_id)]
  );
  if (plotRes.rows.length === 0) return [];

  const plotIds = plotRes.rows.map(r => r.id);

  // 2. Installments
  const instRes = await pool.query(
    `SELECT id, plot_id, installment_name, amount, due_date, sort_order
     FROM plot_installments WHERE plot_id = ANY($1)
     ORDER BY plot_id, sort_order ASC, due_date ASC`,
    [plotIds]
  );
  const instByPlot = {};
  for (const i of instRes.rows) {
    if (!instByPlot[i.plot_id]) instByPlot[i.plot_id] = [];
    instByPlot[i.plot_id].push(i);
  }

  // 3. Posted receipts. Normal plot payments are the canonical FIFO pool;
  // legacy directly-linked installment receipts retain their exact assignment.
  const [payRes, instPayRes] = await Promise.all([pool.query(
    `SELECT plot_id, COALESCE(SUM(amount), 0) AS total_received
     FROM plot_payments WHERE plot_id = ANY($1)
       AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
       AND ${plotPaymentPosts()} GROUP BY plot_id`,
    [plotIds, creatorId]
  ), pool.query(
    `SELECT plot_id, installment_id, COALESCE(SUM(amount), 0) AS paid_direct
       FROM plot_installment_payments
      WHERE plot_id = ANY($1)
        AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
        AND ${installmentPaymentPosts()}
      GROUP BY plot_id, installment_id`,
    [plotIds, creatorId]
  )]);
  const genericReceivedMap = {};
  const directPaidByPlot = {};
  const directTotalMap = {};
  for (const r of payRes.rows) genericReceivedMap[r.plot_id] = parseFloat(r.total_received) || 0;
  for (const r of instPayRes.rows) {
    if (!directPaidByPlot[r.plot_id]) directPaidByPlot[r.plot_id] = {};
    const amount = parseFloat(r.paid_direct) || 0;
    directPaidByPlot[r.plot_id][r.installment_id] = amount;
    directTotalMap[r.plot_id] = (directTotalMap[r.plot_id] || 0) + amount;
  }

  // 4. Last payment date per plot
  const lastPayRes = await pool.query(
    `SELECT plot_id, MAX(payment_date) AS last_payment_date
       FROM (
         SELECT plot_id, date AS payment_date
           FROM plot_payments
          WHERE plot_id = ANY($1)
            AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
            AND ${plotPaymentPosts()}
         UNION ALL
         SELECT plot_id, payment_date
           FROM plot_installment_payments
          WHERE plot_id = ANY($1)
            AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
            AND ${installmentPaymentPosts()}
       ) posted
      GROUP BY plot_id`,
    [plotIds, creatorId]
  );
  const lastPayMap = {};
  for (const r of lastPayRes.rows) lastPayMap[r.plot_id] = r.last_payment_date;

  // 5. Individual payments per plot (for pattern detection)
  const allPayRes = await pool.query(
    `SELECT plot_id, date, amount
       FROM (
         SELECT plot_id, date, amount
           FROM plot_payments
          WHERE plot_id = ANY($1)
            AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
            AND ${plotPaymentPosts()}
         UNION ALL
         SELECT plot_id, payment_date AS date, amount
           FROM plot_installment_payments
          WHERE plot_id = ANY($1)
            AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
            AND ${installmentPaymentPosts()}
       ) posted
      ORDER BY plot_id, date ASC`,
    [plotIds, creatorId]
  );
  const paymentsByPlot = {};
  for (const r of allPayRes.rows) {
    if (!paymentsByPlot[r.plot_id]) paymentsByPlot[r.plot_id] = [];
    paymentsByPlot[r.plot_id].push({ date: r.date, amount: parseFloat(r.amount) || 0 });
  }

  // 6. Generate reminders
  const reminders = [];

  for (const plot of plotRes.rows) {
    const installments = instByPlot[plot.id] || [];
    const salePrice = parseFloat(plot.sale_price) || 0;
    const totalReceived = (genericReceivedMap[plot.id] || 0) + (directTotalMap[plot.id] || 0);
    const lastPayDate = lastPayMap[plot.id] || null;

    const enriched = allocateInstallmentPayments(installments, {
      genericPaid: genericReceivedMap[plot.id] || 0,
      directPaidByInstallment: directPaidByPlot[plot.id] || {},
      asOf: new Date(todayStr),
    }).installments;

    // Overall remaining
    const totalRemaining = installments.length > 0
      ? enriched.reduce((s, i) => s + i.remaining, 0)
      : Math.max(salePrice - totalReceived, 0);

    // Skip fully paid
    if (totalRemaining <= 0) continue;

    // A. Overdue installments
    for (const inst of enriched) {
      if (inst.remaining > 0 && new Date(inst.due_date).getTime() < todayMs) {
        const daysOverdue = Math.floor((todayMs - new Date(inst.due_date).getTime()) / DAY);
        let severity = 'low';
        if (daysOverdue > 90) severity = 'critical';
        else if (daysOverdue > 30) severity = 'high';
        else if (daysOverdue > 7) severity = 'medium';

        reminders.push({
          type: 'overdue',
          severity,
          priority: daysOverdue > 90 ? 1 : daysOverdue > 30 ? 2 : 3,
          plot_id: plot.id,
          plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
          block: plot.block,
          buyer_name: plot.buyer_name,
          assigned_admin_id: plot.assigned_admin_id,
          installment_name: inst.installment_name,
          due_date: inst.due_date,
          days_overdue: daysOverdue,
          amount_due: inst.remaining,
          total_remaining: totalRemaining,
          last_payment_date: lastPayDate,
          message: `${inst.installment_name} is ${daysOverdue} days overdue — ₹${fmt(inst.remaining)} pending from ${plot.buyer_name || 'Unknown'}`,
        });
      }
    }

    // B. Upcoming due (within 7 days)
    for (const inst of enriched) {
      const dueDateMs = new Date(inst.due_date).getTime();
      if (inst.remaining > 0 && dueDateMs >= todayMs && dueDateMs <= todayMs + 15 * DAY) {
        const daysUntil = Math.floor((dueDateMs - todayMs) / DAY);
        reminders.push({
          type: 'upcoming',
          severity: daysUntil <= 1 ? 'high' : 'medium',
          priority: 4,
          plot_id: plot.id,
          plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
          block: plot.block,
          buyer_name: plot.buyer_name,
          assigned_admin_id: plot.assigned_admin_id,
          installment_name: inst.installment_name,
          due_date: inst.due_date,
          days_until: daysUntil,
          amount_due: inst.remaining,
          total_remaining: totalRemaining,
          last_payment_date: lastPayDate,
          message: `${inst.installment_name} due ${daysUntil === 0 ? 'today' : `in ${daysUntil} day${daysUntil > 1 ? 's' : ''}`} — ₹${fmt(inst.remaining)} from ${plot.buyer_name || 'Unknown'}`,
        });
      }
    }

    // C. Inactive — no payment for 30+ days with remaining balance (one reminder per plot)
    if (lastPayDate) {
      const daysSincePay = Math.floor((todayMs - new Date(lastPayDate).getTime()) / DAY);
      if (daysSincePay >= 15 && totalRemaining > 0) {
        reminders.push({
          type: 'inactive',
          severity: daysSincePay > 90 ? 'critical' : daysSincePay > 60 ? 'high' : 'medium',
          priority: daysSincePay > 90 ? 1 : daysSincePay > 60 ? 2 : 5,
          plot_id: plot.id,
          plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
          block: plot.block,
          buyer_name: plot.buyer_name,
          assigned_admin_id: plot.assigned_admin_id,
          days_since_payment: daysSincePay,
          total_remaining: totalRemaining,
          last_payment_date: lastPayDate,
          message: `No payment in ${daysSincePay} days — ₹${fmt(totalRemaining)} remaining from ${plot.buyer_name || 'Unknown'}`,
        });
      }
    } else if (totalRemaining > 0 && plot.booking_date) {
      // No payment ever made
      const daysSinceBooking = Math.floor((todayMs - new Date(plot.booking_date).getTime()) / DAY);
      if (daysSinceBooking >= 15) {
        reminders.push({
          type: 'inactive',
          severity: daysSinceBooking > 60 ? 'critical' : 'high',
          priority: 1,
          plot_id: plot.id,
          plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
          block: plot.block,
          buyer_name: plot.buyer_name,
          assigned_admin_id: plot.assigned_admin_id,
          days_since_payment: daysSinceBooking,
          total_remaining: totalRemaining,
          last_payment_date: null,
          message: `No payment received since booking (${daysSinceBooking} days) — ₹${fmt(totalRemaining)} pending from ${plot.buyer_name || 'Unknown'}`,
        });
      }
    }
    // D. Low progress — paid < 20% of sale price & booking 30+ days ago
    if (salePrice > 0 && plot.booking_date) {
      const pctPaid = (totalReceived / salePrice) * 100;
      const daysSinceBooking = Math.floor((todayMs - new Date(plot.booking_date).getTime()) / DAY);
      if (pctPaid < 20 && daysSinceBooking >= 30) {
        reminders.push({
          type: 'low_progress',
          severity: pctPaid < 5 ? 'critical' : pctPaid < 10 ? 'high' : 'medium',
          priority: pctPaid < 5 ? 1 : 3,
          plot_id: plot.id,
          plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
          block: plot.block,
          buyer_name: plot.buyer_name,
          assigned_admin_id: plot.assigned_admin_id,
          pct_paid: Math.round(pctPaid),
          total_remaining: totalRemaining,
          last_payment_date: lastPayDate,
          message: `Only ${Math.round(pctPaid)}% paid after ${daysSinceBooking} days — ₹${fmt(totalRemaining)} remaining from ${plot.buyer_name || 'Unknown'}`,
        });
      }
    }

    // E. Slow payer — 2+ installments paid after their due dates
    const plotPayments = paymentsByPlot[plot.id] || [];
    if (enriched.length >= 2 && plotPayments.length >= 2) {
      let lateCount = 0;
      let cumPaid = 0;
      for (const inst of enriched) {
        const instAmt = parseFloat(inst.amount) || 0;
        const dueMs = new Date(inst.due_date).getTime();
        // Find when this installment was fully covered
        let coveredDate = null;
        let running = 0;
        for (const pay of plotPayments) {
          running += pay.amount;
          if (running >= cumPaid + instAmt) {
            coveredDate = new Date(pay.date).getTime();
            break;
          }
        }
        cumPaid += instAmt;
        if (coveredDate && coveredDate > dueMs + 3 * DAY) lateCount++; // 3-day grace period
      }
      if (lateCount >= 2) {
        reminders.push({
          type: 'slow_payer',
          severity: lateCount >= 4 ? 'critical' : lateCount >= 3 ? 'high' : 'medium',
          priority: lateCount >= 4 ? 1 : 4,
          plot_id: plot.id,
          plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
          block: plot.block,
          buyer_name: plot.buyer_name,
          assigned_admin_id: plot.assigned_admin_id,
          late_count: lateCount,
          total_remaining: totalRemaining,
          last_payment_date: lastPayDate,
          message: `${lateCount} installments paid late — pattern of delayed payments from ${plot.buyer_name || 'Unknown'}`,
        });
      }
    }

    // F. Large gap — irregular payments (gap > 60 days between consecutive payments)
    if (plotPayments.length >= 2) {
      let maxGap = 0;
      for (let i = 1; i < plotPayments.length; i++) {
        const gap = Math.floor((new Date(plotPayments[i].date).getTime() - new Date(plotPayments[i - 1].date).getTime()) / DAY);
        if (gap > maxGap) maxGap = gap;
      }
      if (maxGap >= 60 && totalRemaining > 0) {
        reminders.push({
          type: 'irregular',
          severity: maxGap >= 120 ? 'high' : 'medium',
          priority: 5,
          plot_id: plot.id,
          plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
          block: plot.block,
          buyer_name: plot.buyer_name,
          assigned_admin_id: plot.assigned_admin_id,
          max_gap_days: maxGap,
          total_remaining: totalRemaining,
          last_payment_date: lastPayDate,
          message: `Irregular payments — ${maxGap}-day gap detected between payments from ${plot.buyer_name || 'Unknown'}`,
        });
      }
    }

    // G. No installments setup — has balance but no installment plan
    if (installments.length === 0 && totalRemaining > 0 && salePrice > 0) {
      reminders.push({
        type: 'no_plan',
        severity: 'medium',
        priority: 6,
        plot_id: plot.id,
        plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
        block: plot.block,
        buyer_name: plot.buyer_name,
        assigned_admin_id: plot.assigned_admin_id,
        total_remaining: totalRemaining,
        last_payment_date: lastPayDate,
        message: `No installment plan setup — ₹${fmt(totalRemaining)} remaining from ${plot.buyer_name || 'Unknown'}`,
      });
    }
  }

  // Sort by priority, then severity
  const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
  reminders.sort((a, b) => a.priority - b.priority || severityOrder[a.severity] - severityOrder[b.severity]);

  // Deduplicate: remove inactive/low_progress/irregular if plot already has overdue
  const overdueIds = new Set(reminders.filter(r => r.type === 'overdue').map(r => r.plot_id));
  let deduped = reminders.filter(r => {
    if (overdueIds.has(r.plot_id) && ['inactive', 'irregular'].includes(r.type)) return false;
    return true;
  });
  // Also remove irregular if plot has slow_payer (more specific)
  const slowIds = new Set(deduped.filter(r => r.type === 'slow_payer').map(r => r.plot_id));
  deduped = deduped.filter(r => !(r.type === 'irregular' && slowIds.has(r.plot_id)));

  return deduped;
};

/** GET /plots/payment-reminders?site_id=X&page=1&limit=10 */
export const paymentReminders = asyncHandler(async (req, res) => {
  const { site_id, page = 1, limit = 10 } = req.query;
  if (!site_id) return res.status(400).json({ message: 'site_id is required' });

  const visibility = await resolveEntryVisibility(req.user, 'plot_payments', req.query.created_by);
  const deduped = await buildPaymentReminders(site_id, visibility.creatorId);

  // Summary
  const summary = {
    total: deduped.length,
    overdue: deduped.filter(r => r.type === 'overdue').length,
    inactive: deduped.filter(r => r.type === 'inactive').length,
    upcoming: deduped.filter(r => r.type === 'upcoming').length,
    low_progress: deduped.filter(r => r.type === 'low_progress').length,
    slow_payer: deduped.filter(r => r.type === 'slow_payer').length,
    irregular: deduped.filter(r => r.type === 'irregular').length,
    no_plan: deduped.filter(r => r.type === 'no_plan').length,
  };

  // Paginate
  const pg = parseInt(page) || 1;
  const lim = parseInt(limit) || 10;
  const start = (pg - 1) * lim;
  const paginated = deduped.slice(start, start + lim);

  res.json({
    reminders: paginated,
    pagination: { totalItems: deduped.length, totalPages: Math.ceil(deduped.length / lim), currentPage: pg, itemsPerPage: lim },
    summary,
  });
});

// ══════════════════════════════════════════════════
//  PLOT INSTALLMENT SETTINGS
// ══════════════════════════════════════════════════

/** PUT /plots/:id/installment-settings — Update installment & interest config on plot */
export async function installmentSettingsForWrite(body, siteId) {
  const { installments_enabled, interest_enabled, interest_rate, interest_type, grace_period_days, penalty_enabled, penalty_rate, penalty_type, free_to_sale_days } = body;
  const updateData = {};
  if (installments_enabled !== undefined) updateData.installments_enabled = !!installments_enabled;
  if (interest_enabled !== undefined) updateData.interest_enabled = !!interest_enabled;
  if (interest_rate !== undefined) updateData.interest_rate = parseFloat(interest_rate) || 0;
  if (interest_type !== undefined) {
    const validTypes = ['per_day', 'per_month', 'per_quarter', 'per_year'];
    updateData.interest_type = validTypes.includes(interest_type) ? interest_type : 'per_month';
  }
  if (grace_period_days !== undefined && await hasGracePeriodColumn()) {
    updateData.grace_period_days = Math.max(0, parseInt(grace_period_days) || 0);
  }
  if (penalty_enabled !== undefined) updateData.penalty_enabled = !!penalty_enabled;
  if (penalty_rate !== undefined) updateData.penalty_rate = parseFloat(penalty_rate) || 0;
  if (penalty_type !== undefined) {
    const validPenaltyTypes = ['per_day', 'per_week', 'per_month', 'percentage'];
    updateData.penalty_type = validPenaltyTypes.includes(penalty_type) ? penalty_type : 'per_day';
  }
  if (free_to_sale_days !== undefined) updateData.free_to_sale_days = Math.max(0, parseInt(free_to_sale_days) || 0);
  return applyProjectInterestPolicy(updateData, await loadOverduePolicy(siteId, pool));
}

export const updateInstallmentSettings = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const plot = await plotModel.findById(parseInt(id), pool);
  if (!plot) return res.status(404).json({ message: 'Plot not found' });
  const updateData = await installmentSettingsForWrite(req.body, plot.site_id);
  if (Object.keys(updateData).length === 0) return res.status(400).json({ message: 'Nothing to update' });

  const updated = await plotModel.update(parseInt(id), updateData, pool);
  res.json({ plot: updated });
});

// ══════════════════════════════════════════════════
//  INSTALLMENTS CRUD
// ══════════════════════════════════════════════════

/** GET /plots/:id/installments — List installments for a plot */
export const listInstallments = asyncHandler(async (req, res) => {
  const { id } = req.params;
  // Agreement preparation reads the contractual schedule only. The normal
  // tracker can update booking status and calculate collection balances.
  if (req.query.view === 'agreement') {
    const { rows } = await pool.query(
      'SELECT id, plot_id, installment_name, amount, due_date, sort_order FROM plot_installments WHERE plot_id = $1 ORDER BY sort_order, due_date, id',
      [id],
    );
    return res.json({ installments: rows });
  }
  const plot = await plotModel.findById(parseInt(id), pool);
  if (!plot) return res.status(404).json({ message: 'Plot not found' });
  applyProjectInterestPolicy(plot, await loadOverduePolicy(plot.site_id, pool));

  const installments = await installmentModel.findByPlotId(parseInt(id), pool);
  const todayIso = indiaDate();
  const today = new Date(todayIso);

  // Canonical plot receipts waterfall in schedule order. Any older directly
  // linked installment receipts keep their assignment and are applied first.
  const visibility = await resolveEntryVisibility(req.user, 'plot_payments', req.query.created_by);
  const [totalRes, directRes] = await Promise.all([pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS total_received FROM plot_payments
      WHERE plot_id = $1
        AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
        AND ${plotPaymentPosts()}`,
    [parseInt(id), visibility.creatorId]
  ), pool.query(
    `SELECT installment_id, COALESCE(SUM(amount), 0) AS paid_direct
       FROM plot_installment_payments
      WHERE plot_id = $1
        AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
        AND ${installmentPaymentPosts()}
      GROUP BY installment_id`,
    [parseInt(id), visibility.creatorId]
  )]);
  const directPaidByInstallment = Object.fromEntries(
    directRes.rows.map((row) => [row.installment_id, parseFloat(row.paid_direct) || 0])
  );
  const allocation = allocateInstallmentPayments(installments, {
    genericPaid: parseFloat(totalRes.rows[0].total_received) || 0,
    directPaidByInstallment,
    asOf: today,
  });

  const novemberBooking = isUnnNovemberBooking(plot);
  const graceDays = novemberBooking ? UNN_SHOP_GRACE_DAYS : parseInt(plot.grace_period_days) || 15;
  const freeSaleDays = parseInt(plot.free_to_sale_days) || 0;

  const enriched = allocation.installments.map(inst => {
    const remaining = inst.remaining;
    let interest = 0;
    if (plot.interest_enabled && remaining > 0 && new Date(inst.due_date) < today) {
      interest = calculateInterest(remaining, parseFloat(plot.interest_rate), plot.interest_type, inst.due_date, today);
    }

    const dueDt = new Date(inst.due_date);
    const daysOverdue = dueDt < today ? Math.floor((today - dueDt) / (1000 * 60 * 60 * 24)) : 0;
    const deadlines = novemberBooking ? unnShopInstallmentDeadlines(inst.due_date) : null;

    // Free-to-sale: after grace_period + free_to_sale_days, plot eligible for cancellation
    const ftsThreshold = graceDays + freeSaleDays;
    const freeToSaleEligible = remaining > 0 && (deadlines
      ? todayIso >= deadlines.cancellationEligible : freeSaleDays > 0 && daysOverdue > ftsThreshold);
    const underCancellation = deadlines ? freeToSaleEligible : remaining > 0 && daysOverdue > graceDays;

    return {
      ...inst,
      remaining_amount: remaining,
      interest_due: interest,
      days_overdue: daysOverdue,
      grace_period_days: graceDays,
      under_cancellation: underCancellation,
      free_to_sale_eligible: freeToSaleEligible,
      ...(deadlines && {
        grace_end_date: deadlines.graceEnds,
        penalty_start_date: deadlines.penaltyStarts,
        cancellation_eligible_date: deadlines.cancellationEligible,
      }),
    };
  });

  // Auto move plot into UNDER CANCELLATION after grace window if not manually cancelled.
  // If free_to_sale_days is set, use grace + free_to_sale threshold; otherwise just grace period.
  const shouldUnderCancellation = novemberBooking || freeSaleDays > 0
    ? enriched.some((i) => i.free_to_sale_eligible)
    : enriched.some((i) => i.under_cancellation);
  const currentStatus = String(plot.status || '').toUpperCase();
  const protectedStatuses = ['CANCELLED', 'RESALE', 'TRANSFERRED'];

  const canUpdateCancellation = novemberBooking
    ? ['BOOKED', 'UNDER CANCELLATION'].includes(currentStatus) && plot.approval_status === 'approved' && visibility.creatorId == null
    : !protectedStatuses.includes(currentStatus);
  if (canUpdateCancellation) {
    if (shouldUnderCancellation && currentStatus !== 'UNDER CANCELLATION') {
      await plotModel.update(parseInt(id), { status: 'UNDER CANCELLATION' }, pool);
      plot.status = 'UNDER CANCELLATION';
    }
    if (!shouldUnderCancellation && currentStatus === 'UNDER CANCELLATION') {
      await plotModel.update(parseInt(id), { status: 'BOOKED' }, pool);
      plot.status = 'BOOKED';
    }
  }

  res.json({ installments: enriched, plot });
});

/** POST /plots/:id/installments — Create installment(s) for a plot */
const scheduleDate = value => value instanceof Date
  ? [value.getFullYear(), value.getMonth() + 1, value.getDate()].map(part => String(part).padStart(2, '0')).join('-')
  : String(value || '').slice(0, 10);

const isUnnShop = plot => String(plot.site_id) === '7' && plot.unit_type === 'shop';
const hasUnnBookingAnchor = (plot, first) => isUnnShop(plot) && first?.booking_anchor === true;

export const bookingScheduleError = (plot, installments) => {
  const basePrice = Number(plot?.sale_price) || 0;
  const plc = Math.max(Number(plot?.plc_charges) || 0, 0);
  const salePaise = Math.round((basePrice + plc) * 100);
  const salePrice = salePaise / 100;
  const storedFirst = Number(plot?.first_installment) || 0;
  const fullPriceQuarter = Math.round(salePaise / 4) / 100;
  const basePriceQuarter = Math.round(basePrice * 25) / 100;
  const isCanonicalFirst = storedFirst === fullPriceQuarter || storedFirst === basePriceQuarter;
  const first = installments[0];
  const flexible = plot && hasUnnBookingAnchor(plot, first);
  if (!flexible && (salePrice <= 0 || !isCanonicalFirst)) return '';
  const bookingDate = scheduleDate(plot.booking_date);
  const unnTerms = isUnnShop(plot);
  if (installments.length < 2) return 'A booking plan needs installment 1 plus at least one later installment.';
  const dueDate = scheduleDate(first?.due_date);
  const dueMillis = Date.parse(`${dueDate}T00:00:00Z`);
  const firstOffset = (dueMillis - Date.parse(`${bookingDate}T00:00:00Z`)) / 86_400_000;
  const validFirstDate = unnTerms ? firstOffset >= 0 && firstOffset <= 15 : dueDate === bookingDate;
  const firstAmount = Number(first?.amount);
  if (flexible) {
    if (!validFirstDate || new Date(dueMillis).toISOString().slice(0, 10) !== dueDate) return 'Installment 1 must be due within 15 days of booking.';
    if (!(firstAmount > 0 && firstAmount < salePrice)) return 'Installment 1 must be a positive amount below the sale price.';
  } else if (!validFirstDate || firstAmount !== storedFirst) {
    return unnTerms ? 'Installment 1 must be 25% of the sale price and due within 15 days of booking.'
      : 'Installment 1 must be 25% of the sale price on the booking date.';
  }
  const scheduled = installments.reduce((sum, row) => sum + Math.round(Number(row?.amount) * 100), 0);
  if (scheduled !== salePaise) return 'The installment schedule must cover the full sale price.';
  return '';
};

async function syncUnnBookingAmount(plot, first, userId, client) {
  const changes = plot.installments_enabled ? {} : { installments_enabled: true };
  if (Number(first.amount) !== Number(plot.first_installment)) {
    changes.first_installment = Number(first.amount);
    changes.approval_requested_by = userId;
  }
  if (Object.keys(changes).length) await plotModel.update(plot.id, changes, client);
}

export const createInstallments = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { installments } = req.body; // Array of { installment_name, amount, due_date }

  if (!Array.isArray(installments) || installments.length === 0)
    return res.status(400).json({ message: 'At least one installment is required' });

  if (installments.some(inst => !Number.isFinite(Number(inst?.amount)) || !(Number(inst.amount) > 0) || !inst.due_date)) {
    return res.status(400).json({ message: 'Each installment must have a positive amount and a due date' });
  }
  const plotId = parseInt(id, 10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [plot] } = await client.query('SELECT * FROM plots WHERE id = $1 FOR UPDATE', [plotId]);
    if (!plot) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Plot not found' }); }
    const existing = await installmentModel.findByPlotId(plotId, client);
    const first = installments[0];
    const anchored = hasUnnBookingAnchor(plot, first);
    if (anchored && existing.length) {
      const same = existing.length === installments.length && existing.every((row, index) => {
        const incoming = installments[index];
        return Number(row.amount) === Number(incoming.amount) && scheduleDate(row.due_date) === scheduleDate(incoming.due_date)
          && row.installment_name === (incoming.installment_name || `Installment ${index + 1}`);
      });
      await client.query('ROLLBACK');
      return same ? res.json({ installments: existing })
        : res.status(409).json({ message: 'This shop already has an installment schedule. Open Edit Shop to update it.' });
    }
    const scheduleError = existing.length === 0 ? bookingScheduleError(plot, installments) : '';
    if (scheduleError) { await client.query('ROLLBACK'); return res.status(400).json({ message: scheduleError }); }
    let nextOrder = existing.length ? Math.max(...existing.map(row => row.sort_order)) + 1 : 1;
    const created = [];
    for (const inst of installments) {
      created.push(await installmentModel.create({
        plot_id: plotId, installment_name: inst.installment_name || `Installment ${nextOrder}`,
        amount: Number(inst.amount), due_date: inst.due_date, status: 'pending', paid_amount: 0, sort_order: nextOrder++,
      }, client));
    }
    if (anchored) await syncUnnBookingAmount(plot, first, req.user.id, client);
    else if (!plot.installments_enabled) await plotModel.update(plotId, { installments_enabled: true }, client);
    await client.query('COMMIT');
    res.status(201).json({ installments: created });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

/** PUT /plots/:id/installments — Replace the whole schedule in one step.
 *
 * Receipts are allocated to installments at read time (see
 * allocateInstallmentPayments), so swapping the rows cannot lose money.
 * The one thing that would is a row with directly linked
 * plot_installment_payments: the FK cascades, so such a row is kept and the
 * request is refused unless it is sent back unchanged (matched by id). */
export const replaceInstallments = asyncHandler(async (req, res) => {
  const plotId = parseInt(req.params.id);
  const { installments } = req.body;
  if (!Array.isArray(installments) || installments.length === 0 || installments.length > 120)
    return res.status(400).json({ message: 'Send between 1 and 120 installments' });
  for (const inst of installments) {
    if (!(parseFloat(inst?.amount) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(String(inst?.due_date || '')))
      return res.status(400).json({ message: 'Each installment needs a positive amount and a due date' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const plot = (await client.query('SELECT id, site_id, unit_type, installments_enabled, sale_price, plc_charges, first_installment, booking_date::text FROM plots WHERE id = $1 FOR UPDATE', [plotId])).rows[0];
    if (!plot) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Plot not found' }); }
    const scheduleError = bookingScheduleError(plot, installments);
    if (scheduleError) { await client.query('ROLLBACK'); return res.status(400).json({ message: scheduleError }); }

    const { rows: linked } = await client.query(
      `SELECT DISTINCT installment_id FROM plot_installment_payments WHERE plot_id = $1 AND installment_id IS NOT NULL`, [plotId]);
    const first = installments[0];
    const anchored = hasUnnBookingAnchor(plot, first);
    if (anchored) {
      const { rows: [current] } = await client.query(`SELECT id, installment_name, amount, due_date::text, paid_amount
        FROM plot_installments WHERE plot_id = $1 ORDER BY sort_order, due_date, id LIMIT 1 FOR UPDATE`, [plotId]);
      const changed = current && (Number(current.id) !== Number(first.id) || Number(current.amount) !== Number(first.amount)
        || scheduleDate(current.due_date) !== scheduleDate(first.due_date) || current.installment_name !== first.installment_name);
      if (changed) {
        const { rows: [receipts] } = await client.query(`SELECT COALESCE(SUM(amount), 0) > 0 AS received FROM plot_payments
          WHERE plot_id = $1 AND ${plotPaymentPosts()}`, [plotId]);
        if (Number(current.paid_amount) > 0 || receipts.received || linked.some(row => Number(row.installment_id) === Number(current.id))) {
          await client.query('ROLLBACK');
          return res.status(409).json({ message: 'Installment 1 has payments against it and is locked.' });
        }
      }
    }
    const keptIds = new Set(installments.map((inst) => parseInt(inst.id)).filter(Number.isInteger));
    const missing = linked.map((row) => row.installment_id).filter((id) => !keptIds.has(id));
    if (missing.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Some installments already have payments recorded against them and cannot be removed. Edit those rows instead.' });
    }

    await client.query(`DELETE FROM plot_installments WHERE plot_id = $1 AND id <> ALL($2::int[])`, [plotId, [...keptIds]]);
    const saved = [];
    let order = 1;
    for (const inst of installments) {
      const data = {
        installment_name: inst.installment_name || `Installment ${order}`,
        amount: parseFloat(inst.amount),
        due_date: inst.due_date,
        sort_order: order++,
      };
      const id = parseInt(inst.id);
      const row = Number.isInteger(id) && keptIds.has(id)
        ? (await client.query(
            `UPDATE plot_installments SET installment_name=$2, amount=$3, due_date=$4, sort_order=$5, updated_at=NOW()
              WHERE id=$1 AND plot_id=$6 RETURNING *`, [id, data.installment_name, data.amount, data.due_date, data.sort_order, plotId])).rows[0]
        : (await client.query(
            `INSERT INTO plot_installments (plot_id, installment_name, amount, due_date, sort_order, status, paid_amount)
             VALUES ($1,$2,$3,$4,$5,'pending',0) RETURNING *`, [plotId, data.installment_name, data.amount, data.due_date, data.sort_order])).rows[0];
      if (row) saved.push(row);
    }
    if (anchored) await syncUnnBookingAmount(plot, first, req.user.id, client);
    else if (!plot.installments_enabled) await client.query('UPDATE plots SET installments_enabled = TRUE WHERE id = $1', [plotId]);
    await installmentModel.refreshStatuses(plotId, client);
    await client.query('COMMIT');
    res.json({ installments: saved });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

/** PUT /plots/installments/:instId — Update a single installment */
export const updateInstallment = asyncHandler(async (req, res) => {
  const { instId } = req.params;
  const { installment_name, amount, due_date, sort_order } = req.body;

  const inst = await installmentModel.findById(parseInt(instId), pool);
  if (!inst) return res.status(404).json({ message: 'Installment not found' });

  const updateData = {};
  if (installment_name !== undefined) updateData.installment_name = installment_name;
  if (amount !== undefined) updateData.amount = parseFloat(amount) || 0;
  if (due_date !== undefined) updateData.due_date = due_date;
  if (sort_order !== undefined) updateData.sort_order = parseInt(sort_order);

  if (Object.keys(updateData).length === 0) return res.status(400).json({ message: 'Nothing to update' });

  const updated = await installmentModel.update(parseInt(instId), updateData, pool);
  res.json({ installment: updated });
});

/** DELETE /plots/installments/:instId — Delete an installment */
export const deleteInstallment = asyncHandler(async (req, res) => {
  const { instId } = req.params;
  const inst = await installmentModel.findById(parseInt(instId), pool);
  if (!inst) return res.status(404).json({ message: 'Installment not found' });

  await installmentModel.delete(parseInt(instId), pool);
  res.json({ message: 'Installment deleted' });
});

// ══════════════════════════════════════════════════
//  RECORD PAYMENT AGAINST INSTALLMENTS
// ══════════════════════════════════════════════════

/** POST /plots/:id/installment-payment — Record a payment, auto-apply to earliest unpaid */
export const recordInstallmentPayment = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { amount, payment_date, payment_mode, reference, notes, installment_id, assigned_admin_id } = req.body;

  if (!amount || parseFloat(amount) <= 0)
    return res.status(400).json({ message: 'A positive payment amount is required' });

  const plot = await plotModel.findById(parseInt(id), pool);
  if (!plot) return res.status(404).json({ message: 'Plot not found' });

  await installmentModel.refreshStatuses(parseInt(id), pool);

  let remaining = parseFloat(amount);
  const payments = [];

  if (installment_id) {
    // Pay specific installment
    const inst = await installmentModel.findById(parseInt(installment_id), pool);
    if (!inst || inst.plot_id !== parseInt(id))
      return res.status(404).json({ message: 'Installment not found for this plot' });

    const canPay = Math.min(remaining, inst.amount - inst.paid_amount);
    if (canPay <= 0) return res.status(400).json({ message: 'This installment is already fully paid' });

    const paymentRow = await installmentPaymentModel.create({
      installment_id: inst.id,
      plot_id: parseInt(id),
      amount: canPay,
      payment_date: payment_date || new Date().toISOString().split('T')[0],
      payment_mode: payment_mode || null,
      reference: reference || null,
      notes: notes || null,
      status: 'pending',
      assigned_admin_id: assigned_admin_id ? parseInt(assigned_admin_id) : null,
      cheque_no: req.body.cheque_no ? String(req.body.cheque_no).trim() : null,
      cheque_status: String(payment_mode || '').trim().toUpperCase() === 'CHEQUE' ? 'PENDING' : null,
      created_by: req.user.id,
    }, pool);
    payments.push(paymentRow);

    remaining -= canPay;
  } else {
    // Auto-apply to earliest unpaid installments
    const installments = await installmentModel.findByPlotId(parseInt(id), pool);
    const unpaid = installments.filter(i => i.paid_amount < i.amount);

    for (const inst of unpaid) {
      if (remaining <= 0) break;
      const canPay = Math.min(remaining, inst.amount - inst.paid_amount);

      const paymentRow = await installmentPaymentModel.create({
        installment_id: inst.id,
        plot_id: parseInt(id),
        amount: canPay,
        payment_date: payment_date || new Date().toISOString().split('T')[0],
        payment_mode: payment_mode || null,
        reference: reference || null,
        notes: notes || null,
        status: 'pending',
        assigned_admin_id: assigned_admin_id ? parseInt(assigned_admin_id) : null,
        cheque_no: req.body.cheque_no ? String(req.body.cheque_no).trim() : null,
        cheque_status: String(payment_mode || '').trim().toUpperCase() === 'CHEQUE' ? 'PENDING' : null,
        created_by: req.user.id,
      }, pool);
      payments.push(paymentRow);

      remaining -= canPay;
    }
  }

  // Pending receipts remain visible but do not change paid_amount/status. The
  // approval controller reconciles the installment when the receipt is posted.

  const applied = parseFloat(amount) - remaining;
  res.status(201).json({
    payments,
    applied,
    unapplied: remaining,
  });

});

/** GET /plots/:id/installment-payments — All payments for a plot's installments */
export const listInstallmentPayments = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const visibility = await resolveEntryVisibility(req.user, 'plot_payments', req.query.created_by);
  const payments = await installmentPaymentModel.findByPlotId(parseInt(id), pool, visibility.creatorId);
  res.json({ payments });
});

// ══════════════════════════════════════════════════
//  PAYMENT MANAGEMENT DASHBOARD (admin overview)
// ══════════════════════════════════════════════════

/** GET /plots/payment-management — Aggregated view of all plots with installment data */
export const paymentManagementList = asyncHandler(async (req, res) => {
  const { site_id, status, search, due_filter, date_from, date_to } = req.query;

  if (!site_id) return res.status(400).json({ message: 'site_id is required' });
  const visibility = await resolveEntryVisibility(req.user, 'plot_payments', req.query.created_by);
  const creatorId = visibility.creatorId;

  const today = indiaDate();

  // ── Fetch all plots for this site ──
  let plotQuery = `
    SELECT p.id, p.unit_type, p.unit_details, p.plot_no, p.block, p.buyer_name, p.sale_price, p.plc_charges, p.status AS plot_status,
           p.installments_enabled, p.interest_enabled, p.interest_rate, p.interest_type,
           p.booking_date, p.booking_by, p.assigned_admin_id
    FROM plots p
    WHERE p.site_id = $1
      AND UPPER(COALESCE(p.status, '')) NOT IN ('AVAILABLE', 'CANCELLED')
  `;
  const plotParams = [parseInt(site_id)];
  let pIdx = 2;

  if (search) {
    plotQuery += ` AND (p.plot_no ILIKE $${pIdx} OR p.buyer_name ILIKE $${pIdx} OR p.booking_by ILIKE $${pIdx} OR p.block ILIKE $${pIdx})`;
    plotParams.push(`%${search}%`);
    pIdx++;
  }
  plotQuery += ` ORDER BY p.plot_no ASC`;

  const plotResult = await pool.query(plotQuery, plotParams);
  const overduePolicy = await loadOverduePolicy(Number(site_id), pool);
  for (const plot of plotResult.rows) applyProjectInterestPolicy(plot, overduePolicy);

  const EMPTY_SUMMARY = {
    total_count: 0, paid_count: 0, pending_count: 0, partial_count: 0, overdue_count: 0,
    outstanding_amount: 0, overdue_amount: 0, due_this_month_amount: 0, due_this_month_count: 0,
    interest_due: 0, collected_this_month: 0,
    aging: { d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 },
  };
  if (plotResult.rows.length === 0) {
    return res.json({ plots: [], summary: EMPTY_SUMMARY, collections: [] });
  }

  const plotIds = plotResult.rows.map(r => r.id);

  // ── Fetch all installments for these plots in one query ──
  const instResult = await pool.query(
    `SELECT id, plot_id, installment_name, amount, due_date, sort_order
     FROM plot_installments
     WHERE plot_id = ANY($1)
     ORDER BY plot_id, sort_order ASC, due_date ASC`,
    [plotIds]
  );

  // ── Total received per plot — plot_payments UNION plot_installment_payments,
  // same dual-source rule as payment-analytics (either alone undercounts). ──
  const payResult = await pool.query(
    `SELECT plot_id, COALESCE(SUM(amount), 0) AS total_received
     FROM (
       SELECT pp.plot_id, pp.amount FROM plot_payments pp
        WHERE pp.plot_id = ANY($1) AND ($2::text IS NULL OR pp.created_by = ANY(string_to_array($2::text, ',')::int[]))
          AND ${plotPaymentPosts('pp')}
       UNION ALL
       SELECT pip.plot_id, pip.amount FROM plot_installment_payments pip
        WHERE pip.plot_id = ANY($1) AND ($2::text IS NULL OR pip.created_by = ANY(string_to_array($2::text, ',')::int[]))
          AND ${installmentPaymentPosts('pip')}
     ) u
     GROUP BY plot_id`,
    [plotIds, creatorId]
  );
  const receivedMap = {};
  for (const r of payResult.rows) receivedMap[r.plot_id] = parseFloat(r.total_received) || 0;

  const directResult = await pool.query(
    `SELECT plot_id, installment_id, COALESCE(SUM(amount), 0) AS paid_direct
       FROM plot_installment_payments
      WHERE plot_id = ANY($1)
        AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
        AND ${installmentPaymentPosts()}
      GROUP BY plot_id, installment_id`,
    [plotIds, creatorId]
  );
  const directPaidByPlot = {};
  for (const row of directResult.rows) {
    if (!directPaidByPlot[row.plot_id]) directPaidByPlot[row.plot_id] = {};
    directPaidByPlot[row.plot_id][row.installment_id] = parseFloat(row.paid_direct) || 0;
  }

  // ── Collections trend: last 6 calendar months, both payment tables ──
  const collectionsResult = await pool.query(
    `SELECT to_char(date_trunc('month', d), 'YYYY-MM') AS month, COALESCE(SUM(amount), 0)::numeric AS amount
     FROM (
       SELECT pp.date AS d, pp.amount FROM plot_payments pp
        WHERE pp.site_id = $1 AND pp.date >= date_trunc('month', CURRENT_DATE) - INTERVAL '5 months'
          AND ($2::text IS NULL OR pp.created_by = ANY(string_to_array($2::text, ',')::int[]))
          AND ${plotPaymentPosts('pp')}
       UNION ALL
       SELECT pip.payment_date AS d, pip.amount FROM plot_installment_payments pip
        JOIN plots p ON p.id = pip.plot_id
        WHERE p.site_id = $1 AND pip.payment_date >= date_trunc('month', CURRENT_DATE) - INTERVAL '5 months'
          AND ($2::text IS NULL OR pip.created_by = ANY(string_to_array($2::text, ',')::int[]))
          AND ${installmentPaymentPosts('pip')}
     ) u
     GROUP BY 1 ORDER BY 1`,
    [parseInt(site_id), creatorId]
  );
  const collections = collectionsResult.rows.map((r) => ({ month: r.month, amount: parseFloat(r.amount) || 0 }));

  // ── Group installments by plot and compute dynamic paid/status ──
  const instByPlot = {};
  for (const inst of instResult.rows) {
    if (!instByPlot[inst.plot_id]) instByPlot[inst.plot_id] = [];
    instByPlot[inst.plot_id].push(inst);
  }

  const plots = [];

  for (const plot of plotResult.rows) {
    const installments = instByPlot[plot.id] || [];
    const salePrice = parseFloat(plot.sale_price) || 0;
    const directPaid = directPaidByPlot[plot.id] || {};
    const directTotal = sumDirectPayments(installments, directPaid);
    const allocation = allocateInstallmentPayments(installments, {
      genericPaid: Math.max((receivedMap[plot.id] || 0) - directTotal, 0),
      directPaidByInstallment: directPaid,
      asOf: new Date(today),
    });

    let totalInstAmount = 0, totalPaid = 0, totalRemaining = 0;
    let paidCount = 0, overdueCount = 0;
    let nextDueDate = null, nextDueAmount = null;
    let interestDue = 0;

    if (installments.length > 0) {
      for (const inst of allocation.installments) {
        const instAmt = parseFloat(inst.amount) || 0;
        const paidAmt = inst.paid;
        const remaining = inst.remaining;
        const instStatus = inst.status;

        totalInstAmount += instAmt;
        totalPaid += paidAmt;
        totalRemaining += remaining;
        if (instStatus === 'paid') paidCount++;
        if (instStatus === 'overdue') overdueCount++;

        // Track next due
        if (instStatus !== 'paid' && !nextDueDate) {
          nextDueDate = inst.due_date;
          nextDueAmount = remaining;
        }

        // Interest calculation for overdue
        if (plot.interest_enabled && remaining > 0 && new Date(inst.due_date) < new Date(today)) {
          interestDue += calculateInterest(remaining, parseFloat(plot.interest_rate), plot.interest_type, inst.due_date, today);
        }
      }
    } else {
      // No installments — compute from plot_payments directly
      totalPaid = receivedMap[plot.id] || 0;
      totalRemaining = Math.max(salePrice - totalPaid, 0);
    }

    const installmentCount = installments.length;

    // Derive overall plot status
    let plotInstStatus = 'pending';
    if (salePrice > 0 && totalRemaining <= 0) plotInstStatus = 'paid';
    else if (overdueCount > 0) plotInstStatus = 'overdue';
    else if (totalPaid > 0 && totalRemaining > 0) plotInstStatus = 'partially_paid';

    // Apply filters
    if (status && status !== 'all') {
      if (status === 'paid' && plotInstStatus !== 'paid') continue;
      if (status === 'overdue' && plotInstStatus !== 'overdue') continue;
      if (status === 'partially_paid' && plotInstStatus !== 'partially_paid') continue;
      if (status === 'pending' && plotInstStatus !== 'pending') continue;
    }

    if (due_filter && due_filter !== 'all' && nextDueDate) {
      const ndd = new Date(nextDueDate);
      const todayDate = new Date(today);
      if (due_filter === 'today' && ndd.toISOString().split('T')[0] !== today) continue;
      if (due_filter === 'this_week') {
        const weekEnd = new Date(todayDate); weekEnd.setDate(weekEnd.getDate() + (7 - weekEnd.getDay()));
        if (ndd < todayDate || ndd > weekEnd) continue;
      }
      if (due_filter === 'this_month') {
        const monthEnd = new Date(todayDate.getFullYear(), todayDate.getMonth() + 1, 0);
        if (ndd < todayDate || ndd > monthEnd) continue;
      }
      if (due_filter === 'overdue' && overdueCount === 0) continue;
    } else if (due_filter && due_filter !== 'all' && !nextDueDate) {
      if (due_filter !== 'overdue') continue;
      if (due_filter === 'overdue' && overdueCount === 0) continue;
    }

    if (date_from && nextDueDate && new Date(nextDueDate) < new Date(date_from)) continue;
    if (date_to && nextDueDate && new Date(nextDueDate) > new Date(date_to)) continue;

    plots.push({
      ...plot,
      total_installment_amount: totalInstAmount,
      total_paid: totalPaid,
      total_remaining: totalRemaining,
      installment_count: installmentCount,
      paid_count: paidCount,
      overdue_count: overdueCount,
      next_due_date: nextDueDate,
      next_due_amount: nextDueAmount,
      interest_due: interestDue,
    });
  }

  // Sort: overdue first, then by next_due_date
  plots.sort((a, b) => {
    if (a.overdue_count > 0 && b.overdue_count === 0) return -1;
    if (a.overdue_count === 0 && b.overdue_count > 0) return 1;
    if (a.next_due_date && b.next_due_date) return new Date(a.next_due_date) - new Date(b.next_due_date);
    if (a.next_due_date) return -1;
    if (b.next_due_date) return 1;
    return 0;
  });

  // ── Summary: compute from all plots (unfiltered) for the summary cards.
  // Alongside counts, accumulate the ₹ figures the tracker header shows:
  // outstanding, overdue (with 30/60/90 aging), due-this-month, interest. ──
  let sumTotal = 0, sumPaid = 0, sumPending = 0, sumPartial = 0, sumOverdue = 0;
  let amtOutstanding = 0, amtOverdue = 0, amtDueThisMonth = 0, dueThisMonthCount = 0, amtInterest = 0;
  const aging = { d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0 };
  const todayDate = new Date(today);
  const monthStart = new Date(todayDate.getFullYear(), todayDate.getMonth(), 1);
  const monthEnd = new Date(todayDate.getFullYear(), todayDate.getMonth() + 1, 0);

  for (const plot of plotResult.rows) {
    const installments = instByPlot[plot.id] || [];
    const sp = parseFloat(plot.sale_price) || 0;
    const rp = receivedMap[plot.id] || 0;
    let tp = 0, tr = 0, oc = 0;
    if (installments.length > 0) {
      const directPaid = directPaidByPlot[plot.id] || {};
      const directTotal = sumDirectPayments(installments, directPaid);
      const summaryAllocation = allocateInstallmentPayments(installments, {
        genericPaid: Math.max(rp - directTotal, 0),
        directPaidByInstallment: directPaid,
        asOf: todayDate,
      });
      for (const inst of summaryAllocation.installments) {
        const remaining = inst.remaining;
        tr += remaining;
        tp += inst.paid;
        if (inst.status === 'overdue') oc++;

        if (remaining > 0) {
          const due = new Date(inst.due_date);
          if (due < todayDate) {
            amtOverdue += remaining;
            const days = Math.floor((todayDate - due) / 86400000);
            if (days <= 30) aging.d1_30 += remaining;
            else if (days <= 60) aging.d31_60 += remaining;
            else if (days <= 90) aging.d61_90 += remaining;
            else aging.d90_plus += remaining;
            if (plot.interest_enabled) {
              amtInterest += calculateInterest(remaining, parseFloat(plot.interest_rate), plot.interest_type, inst.due_date, today);
            }
          }
          if (due >= monthStart && due <= monthEnd) {
            amtDueThisMonth += remaining;
            dueThisMonthCount++;
          }
        }
      }
    } else {
      tp = rp;
      tr = Math.max(sp - tp, 0);
    }
    amtOutstanding += tr;
    sumTotal++;
    if (sp > 0 && tr <= 0) sumPaid++;
    else if (oc > 0) sumOverdue++;
    else if (tp > 0) sumPartial++;
    else sumPending++;
  }

  const thisMonthKey = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}`;
  const collectedThisMonth = collections.find((c) => c.month === thisMonthKey)?.amount || 0;

  res.json({
    plots,
    summary: {
      total_count: sumTotal,
      paid_count: sumPaid,
      pending_count: sumPending,
      partial_count: sumPartial,
      overdue_count: sumOverdue,
      outstanding_amount: amtOutstanding,
      overdue_amount: amtOverdue,
      due_this_month_amount: amtDueThisMonth,
      due_this_month_count: dueThisMonthCount,
      interest_due: amtInterest,
      collected_this_month: collectedThisMonth,
      aging,
    },
    collections,
  });
});

// ══════════════════════════════════════════════════
//  PAYMENT ANALYTICS
// ══════════════════════════════════════════════════

/** GET /plots/payment-analytics?site_id=X&mode=...&installment_no=...&month=...&year=...&date_from=...&date_to=... */
export const paymentAnalytics = asyncHandler(async (req, res) => {
  const { site_id, mode, installment_no, month, year, date_from, date_to } = req.query;
  if (!site_id) return res.status(400).json({ message: 'site_id is required' });
  const visibility = await resolveEntryVisibility(req.user, 'plot_payments', req.query.created_by);
  const creatorId = visibility.creatorId;

  const todayStr = indiaDate();
  const today = new Date(todayStr);
  const todayMs = today.getTime();
  const DAY = 86400000;

  // ── 1. Fetch all BOOKED / active plots ──
  const plotRes = await pool.query(
    `SELECT p.id, p.unit_type, p.unit_details, p.plot_no, p.block, p.buyer_name, p.sale_price,
            p.installments_enabled, p.interest_enabled, p.interest_rate, p.interest_type,
            p.booking_date, p.booking_by, p.status AS plot_status
     FROM plots p
     WHERE p.site_id = $1
       AND p.status NOT IN ('CANCELLED','AVAILABLE')
     ORDER BY p.plot_no ASC`,
    [parseInt(site_id)]
  );
  if (plotRes.rows.length === 0) return res.json({ results: [], summary: {} });
  const overduePolicy = await loadOverduePolicy(Number(site_id), pool);
  for (const plot of plotRes.rows) applyProjectInterestPolicy(plot, overduePolicy);

  const plotIds = plotRes.rows.map(r => r.id);

  // ── 2. Fetch installments ──
  const instRes = await pool.query(
    `SELECT id, plot_id, installment_name, amount, due_date, sort_order
     FROM plot_installments WHERE plot_id = ANY($1)
     ORDER BY plot_id, sort_order ASC, due_date ASC`,
    [plotIds]
  );
  const instByPlot = {};
  for (const i of instRes.rows) {
    if (!instByPlot[i.plot_id]) instByPlot[i.plot_id] = [];
    instByPlot[i.plot_id].push(i);
  }

  // ── 3. Total received per plot ──
  // Mirror the PlotPayments page: sum BOTH plot_payments and plot_installment_payments
  // (excluding bounced/returned cheques on each side). Without the second leg, plots
  // that have only installment-tracked payments incorrectly show ₹0 received.
  const payRes = await pool.query(
    `SELECT plot_id, SUM(amount) AS total_received FROM (
        SELECT plot_id, amount FROM plot_payments
         WHERE plot_id = ANY($1)
           AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
           AND ${plotPaymentPosts()}
        UNION ALL
        SELECT plot_id, amount FROM plot_installment_payments
         WHERE plot_id = ANY($1)
           AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
           AND ${installmentPaymentPosts()}
     ) combined
     GROUP BY plot_id`,
    [plotIds, creatorId]
  );
  const receivedMap = {};
  for (const r of payRes.rows) receivedMap[r.plot_id] = parseFloat(r.total_received) || 0;

  // ── 3b. Direct per-installment payments (linked via installment_id) ──
  const instPayRes = await pool.query(
    `SELECT installment_id, COALESCE(SUM(amount), 0) AS paid_direct
     FROM plot_installment_payments
     WHERE plot_id = ANY($1)
       AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
       AND ${installmentPaymentPosts()}
     GROUP BY installment_id`,
    [plotIds, creatorId]
  );
  const directPaidByInst = {};
  for (const r of instPayRes.rows) directPaidByInst[r.installment_id] = parseFloat(r.paid_direct) || 0;

  // ── 4. Last payment date per plot (across both sources) ──
  const lastPayRes = await pool.query(
    `SELECT plot_id, MAX(d) AS last_payment_date FROM (
        SELECT plot_id, date AS d FROM plot_payments WHERE plot_id = ANY($1)
          AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
          AND ${plotPaymentPosts()}
        UNION ALL
        SELECT plot_id, payment_date AS d FROM plot_installment_payments WHERE plot_id = ANY($1)
          AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
          AND ${installmentPaymentPosts()}
     ) combined
     GROUP BY plot_id`,
    [plotIds, creatorId]
  );
  const lastPayMap = {};
  for (const r of lastPayRes.rows) lastPayMap[r.plot_id] = r.last_payment_date;

  // ── 5. Payments per plot with dates (used by `no_payment_since` mode) ──
  const allPayRes = await pool.query(
    `SELECT plot_id, date, amount FROM plot_payments WHERE plot_id = ANY($1)
       AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
       AND ${plotPaymentPosts()}
     UNION ALL
     SELECT plot_id, payment_date AS date, amount FROM plot_installment_payments WHERE plot_id = ANY($1)
       AND ($2::text IS NULL OR created_by = ANY(string_to_array($2::text, ',')::int[]))
       AND ${installmentPaymentPosts()}
     ORDER BY plot_id, date ASC`,
    [plotIds, creatorId]
  );
  const paymentsByPlot = {};
  for (const r of allPayRes.rows) {
    if (!paymentsByPlot[r.plot_id]) paymentsByPlot[r.plot_id] = [];
    paymentsByPlot[r.plot_id].push(r);
  }

  // Shared allocation keeps analytics identical to the tracker and reminders.
  const enrichInstallments = (plotId) => {
    const installments = instByPlot[plotId] || [];
    const totalReceived = receivedMap[plotId] || 0;
    const directTotal = sumDirectPayments(installments, directPaidByInst);
    return allocateInstallmentPayments(installments, {
      genericPaid: Math.max(totalReceived - directTotal, 0),
      directPaidByInstallment: directPaidByInst,
      asOf: today,
    }).installments;
  };

  const results = [];

  for (const plot of plotRes.rows) {
    const salePrice = parseFloat(plot.sale_price) || 0;
    const totalReceived = receivedMap[plot.id] || 0;
    const installments = instByPlot[plot.id] || [];
    const enriched = enrichInstallments(plot.id);
    const lastPayDate = lastPayMap[plot.id] || null;
    const plotPayments = paymentsByPlot[plot.id] || [];

    const totalRemaining = installments.length > 0
      ? enriched.reduce((s, i) => s + i.remaining, 0)
      : Math.max(salePrice - totalReceived, 0);

    // Compute interest for overdue installments
    let interestDue = 0;
    if (plot.interest_enabled) {
      for (const inst of enriched) {
        if (inst.remaining > 0 && new Date(inst.due_date) < today) {
          interestDue += calculateInterest(inst.remaining, parseFloat(plot.interest_rate), plot.interest_type, inst.due_date, todayStr);
        }
      }
    }

    const base = {
      plot_id: plot.id,
      plot_no: plot.plot_no,
          unit_type: plot.unit_type || 'plot',
          unit_details: plot.unit_details || {},
      block: plot.block,
      buyer_name: plot.buyer_name,
      sale_price: salePrice,
      total_received: totalReceived,
      total_remaining: totalRemaining,
      interest_due: interestDue,
      plot_status: plot.plot_status,
      booking_date: plot.booking_date,
      last_payment_date: lastPayDate,
      installment_count: installments.length,
    };

    // ── MODE: installment_pending — filter by specific installment number ──
    if (mode === 'installment_pending') {
      const instNo = parseInt(installment_no) || 1;
      const inst = enriched[instNo - 1];
      if (!inst) continue; // plot doesn't have that installment
      if (inst.remaining <= 0) continue; // already paid
      results.push({
        ...base,
        installment_name: inst.installment_name || `Installment ${instNo}`,
        installment_amount: parseFloat(inst.amount),
        installment_paid: inst.paid,
        installment_remaining: inst.remaining,
        installment_due_date: inst.due_date,
        installment_status: inst.status,
        days_overdue: inst.status === 'overdue' ? Math.floor((todayMs - new Date(inst.due_date).getTime()) / DAY) : 0,
      });
      continue;
    }

    // ── MODE: overall_pending — anyone with balance remaining ──
    if (mode === 'overall_pending') {
      if (totalRemaining <= 0) continue;
      const overdueInsts = enriched.filter(i => i.status === 'overdue');
      results.push({
        ...base,
        overdue_count: overdueInsts.length,
        next_due_date: enriched.find(i => i.remaining > 0 && new Date(i.due_date) >= today)?.due_date || null,
      });
      continue;
    }

    // ── MODE: month_pending — installments due in a specific month/year that remain unpaid ──
    if (mode === 'month_pending') {
      const targetMonth = parseInt(month) || (today.getMonth() + 1);
      const targetYear = parseInt(year) || today.getFullYear();

      const matchingInsts = enriched.filter(i => {
        const d = new Date(i.due_date);
        return (d.getMonth() + 1) === targetMonth && d.getFullYear() === targetYear && i.remaining > 0;
      });
      if (matchingInsts.length === 0) continue;

      results.push({
        ...base,
        matching_installments: matchingInsts.map(i => ({
          name: i.installment_name,
          amount: parseFloat(i.amount),
          paid: i.paid,
          remaining: i.remaining,
          due_date: i.due_date,
          status: i.status,
        })),
        month_total_due: matchingInsts.reduce((s, i) => s + parseFloat(i.amount), 0),
        month_total_remaining: matchingInsts.reduce((s, i) => s + i.remaining, 0),
      });
      continue;
    }

    // ── MODE: overdue_till_date — anyone who has NOT paid till today (any overdue installment) ──
    if (mode === 'overdue_till_date') {
      const overdueInsts = enriched.filter(i => i.remaining > 0 && new Date(i.due_date) < today);
      if (overdueInsts.length === 0) continue;
      const totalOverdueAmount = overdueInsts.reduce((s, i) => s + i.remaining, 0);
      const maxOverdueDays = Math.max(...overdueInsts.map(i => Math.floor((todayMs - new Date(i.due_date).getTime()) / DAY)));

      results.push({
        ...base,
        overdue_installments: overdueInsts.map(i => ({
          name: i.installment_name,
          amount: parseFloat(i.amount),
          paid: i.paid,
          remaining: i.remaining,
          due_date: i.due_date,
          days_overdue: Math.floor((todayMs - new Date(i.due_date).getTime()) / DAY),
        })),
        overdue_count: overdueInsts.length,
        total_overdue_amount: totalOverdueAmount,
        max_overdue_days: maxOverdueDays,
      });
      continue;
    }

    // ── MODE: custom_range — installments due in a custom date range with pending amounts ──
    if (mode === 'custom_range') {
      const from = date_from ? new Date(date_from) : new Date('1970-01-01');
      const to = date_to ? new Date(date_to) : new Date('2099-12-31');

      const matchingInsts = enriched.filter(i => {
        const d = new Date(i.due_date);
        return d >= from && d <= to && i.remaining > 0;
      });
      if (matchingInsts.length === 0) continue;

      results.push({
        ...base,
        matching_installments: matchingInsts.map(i => ({
          name: i.installment_name,
          amount: parseFloat(i.amount),
          paid: i.paid,
          remaining: i.remaining,
          due_date: i.due_date,
          status: i.status,
        })),
        range_total_due: matchingInsts.reduce((s, i) => s + parseFloat(i.amount), 0),
        range_total_remaining: matchingInsts.reduce((s, i) => s + i.remaining, 0),
      });
      continue;
    }

    // ── MODE: no_payment_since — plots with no payment in specific months ──
    if (mode === 'no_payment_since') {
      const targetMonth = parseInt(month) || (today.getMonth() + 1);
      const targetYear = parseInt(year) || today.getFullYear();
      const monthStart = new Date(targetYear, targetMonth - 1, 1);
      const monthEnd = new Date(targetYear, targetMonth, 0);

      const hasPayInMonth = plotPayments.some(p => {
        const d = new Date(p.date);
        return d >= monthStart && d <= monthEnd;
      });
      if (hasPayInMonth) continue;
      if (totalRemaining <= 0) continue;

      results.push({
        ...base,
        overdue_count: enriched.filter(i => i.status === 'overdue').length,
      });
      continue;
    }

    // Default: return all with pending
    if (!mode || mode === 'all') {
      if (totalRemaining <= 0) continue;
      const overdueInsts = enriched.filter(i => i.status === 'overdue');
      results.push({
        ...base,
        overdue_count: overdueInsts.length,
        installments_detail: enriched.filter(i => i.remaining > 0).map(i => ({
          name: i.installment_name,
          amount: parseFloat(i.amount),
          paid: i.paid,
          remaining: i.remaining,
          due_date: i.due_date,
          status: i.status,
        })),
      });
    }
  }

  // Sort: overdue first, then by remaining desc
  results.sort((a, b) => {
    const aOverdue = a.overdue_count || a.days_overdue || 0;
    const bOverdue = b.overdue_count || b.days_overdue || 0;
    if (aOverdue > 0 && bOverdue === 0) return -1;
    if (aOverdue === 0 && bOverdue > 0) return 1;
    return (b.total_remaining || 0) - (a.total_remaining || 0);
  });

  // Summary
  const totalPendingAmount = results.reduce((s, r) => s + (r.total_remaining || 0), 0);
  const totalInterest = results.reduce((s, r) => s + (r.interest_due || 0), 0);
  const overduePersons = results.filter(r => (r.overdue_count || r.days_overdue || 0) > 0).length;

  res.json({
    results,
    summary: {
      total_persons: results.length,
      total_pending_amount: totalPendingAmount,
      total_interest_due: totalInterest,
      overdue_persons: overduePersons,
    },
  });
});

// ══════════════════════════════════════════════════
//  PAYMENT REMINDER SMS (queued via AWS SQS)
// ══════════════════════════════════════════════════

/** POST /plots/payment-reminders/sms — manual "send now" for the due set. */
export const sendPaymentReminderSms = asyncHandler(async (req, res) => {
  const siteId = parseInt(req.body.site_id, 10);
  if (!Number.isInteger(siteId)) return res.status(400).json({ message: 'site_id is required' });

  const { queueRemindersForSite } = await import('../services/smsReminder.service.js');
  try {
    const result = await queueRemindersForSite(siteId, { source: 'manual', userId: req.user.id });
    res.json({
      ...result,
      message: result.total === 0
        ? 'Nothing due for the configured reminder days right now'
        : `${result.queued} SMS queued${result.no_phone ? `, ${result.no_phone} skipped (no phone on file)` : ''}${result.failed ? `, ${result.failed} failed` : ''}`,
    });
  } catch (err) {
    res.status(503).json({ message: err.message });
  }
});

/** GET /plots/payment-reminders/sms-log?site_id=X — recent queued/sent SMS. */
export const paymentReminderSmsLog = asyncHandler(async (req, res) => {
  const siteId = parseInt(req.query.site_id, 10);
  if (!Number.isInteger(siteId)) return res.status(400).json({ message: 'site_id is required' });
  const { rows } = await pool.query(
    `SELECT l.id, l.plot_id, l.phone, l.reminder_type, l.message, l.source, l.status, l.error, l.created_at,
            p.plot_no, u.name AS queued_by_name
       FROM sms_reminder_log l
       LEFT JOIN plots p ON p.id = l.plot_id
       LEFT JOIN users u ON u.id = l.queued_by
      WHERE l.site_id = $1
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT 50`,
    [siteId]
  );
  res.json({ log: rows });
});
