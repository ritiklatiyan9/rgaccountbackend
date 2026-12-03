import pool from '../config/db.js';
import { allocateInstallmentPayments } from './installmentAllocation.service.js';
import { indiaDate } from './installmentOverduePolicy.service.js';
import { isUnnNovemberBooking, unnNovemberBookingSql, unnShopInstallmentDeadlines, UNN_NOVEMBER_BOOKING_DATE } from './unnShopInstallmentTerms.js';

/**
 * Auto-check BOOKED plots with free_to_sale_days set.
 * Use the saved grace and resale settings, with the calendar-month rule for
 * the 22 November Naya Baazar bookings. Review uses all posted receipts.
 */
let _hasGracePeriodCol = null;
const _resolveGracePeriodCol = async () => {
  if (_hasGracePeriodCol !== null) return _hasGracePeriodCol;
  try {
    const { rows } = await pool.query(
      `SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'plots' AND column_name = 'grace_period_days'
      ) AS has_col`
    );
    _hasGracePeriodCol = !!rows[0]?.has_col;
  } catch {
    _hasGracePeriodCol = false;
  }
  return _hasGracePeriodCol;
};

export async function checkFreeToSaleStatus(siteId, { onlyNovemberBookings = false } = {}) {
  const today = new Date();
  const todayIso = indiaDate(today);
  if (onlyNovemberBookings && todayIso < unnShopInstallmentDeadlines(UNN_NOVEMBER_BOOKING_DATE).cancellationEligible) return;
  try {
    const hasGracePeriod = await _resolveGracePeriodCol();

    const candidateColumns = `p.id, p.site_id, p.status, p.approval_status, p.booking_date::text,
      to_jsonb(p)->>'unit_type' AS unit_type, to_jsonb(p)->>'plot_tag' AS plot_tag,
      to_jsonb(p)->>'booking_cancelled_at' AS booking_cancelled_at, p.free_to_sale_days`;
    const selectCols = hasGracePeriod
      ? `${candidateColumns}, p.grace_period_days`
      : candidateColumns;
    const novemberBooking = `${unnNovemberBookingSql('p')} AND p.status='BOOKED' AND p.approval_status='approved'`;
    const saleScope = onlyNovemberBookings ? novemberBooking : `p.free_to_sale_days > 0 OR (${novemberBooking})`;
    const candidateScope = `p.site_id=$1 AND p.installments_enabled
      AND (${saleScope})
      AND p.status NOT IN ('UNDER CANCELLATION', 'CANCELLED', 'RESALE', 'TRANSFERRED', 'COMPANY')`;

    const candidatesPromise = pool.query(`
      SELECT ${selectCols}
        FROM plots p
       WHERE ${candidateScope}
    `, [siteId]);

    const installmentsAggPromise = pool.query(`
      SELECT plot_id,
             json_agg(json_build_object('id', id, 'amount', amount, 'due_date', due_date, 'sort_order', sort_order)
                      ORDER BY sort_order ASC, due_date ASC) AS installments
        FROM plot_installments
       WHERE plot_id IN (
         SELECT p.id FROM plots p WHERE ${candidateScope}
       )
       GROUP BY plot_id
    `, [siteId]);

    const totalsAggPromise = pool.query(`
      SELECT plot_id,
             COALESCE(SUM(amount), 0) AS total_received
        FROM plot_payments
       WHERE plot_id IN (
         SELECT p.id FROM plots p WHERE ${candidateScope}
       )
         AND financial_transaction_posts('credit', status, payment_type, cheque_status)
         AND date BETWEEN DATE '1900-01-01' AND DATE '2100-12-31'
       GROUP BY plot_id
    `, [siteId]);

    const directAggPromise = pool.query(`
      SELECT ip.plot_id, ip.installment_id, SUM(ip.amount) AS total
        FROM plot_installment_payments ip JOIN plots p ON p.id=ip.plot_id
       WHERE ${candidateScope}
         AND financial_transaction_posts('credit', ip.status, ip.payment_mode, ip.cheque_status)
       GROUP BY ip.plot_id, ip.installment_id
    `, [siteId]);

    const [candRes, instRes, totRes, directRes] = await Promise.all([
      candidatesPromise, installmentsAggPromise, totalsAggPromise, directAggPromise,
    ]);

    if (candRes.rows.length === 0) return;

    const installmentsByPlot = new Map(instRes.rows.map((r) => [r.plot_id, r.installments]));
    const totalsByPlot = new Map(totRes.rows.map((r) => [r.plot_id, parseFloat(r.total_received) || 0]));
    const directByPlot = new Map();
    for (const row of directRes.rows) {
      if (!directByPlot.has(row.plot_id)) directByPlot.set(row.plot_id, {});
      directByPlot.get(row.plot_id)[row.installment_id] = Number(row.total);
    }

    const toCancel = [];
    for (const plot of candRes.rows) {
      const installments = installmentsByPlot.get(plot.id);
      if (!installments || installments.length === 0) continue;

      if (isUnnNovemberBooking(plot)) {
        if (plot.status !== 'BOOKED' || plot.approval_status !== 'approved') continue;
        const allocation = allocateInstallmentPayments(installments, {
          genericPaid: totalsByPlot.get(plot.id) || 0, directPaidByInstallment: directByPlot.get(plot.id), asOf: new Date(todayIso),
        });
        if (allocation.installments.some(inst => {
          const deadline = unnShopInstallmentDeadlines(inst.due_date)?.cancellationEligible;
          return inst.remaining > 0 && deadline && todayIso >= deadline;
        })) toCancel.push(plot.id);
        continue;
      }

      const graceDays = parseInt(plot.grace_period_days) || 15;
      const ftsThreshold = graceDays + (parseInt(plot.free_to_sale_days) || 0);
      let remainingPool = totalsByPlot.get(plot.id) || 0;

      for (const inst of installments) {
        const instAmt = parseFloat(inst.amount) || 0;
        const canApply = Math.min(remainingPool, instAmt);
        remainingPool -= canApply;
        const remaining = instAmt - canApply;
        if (remaining <= 0) continue;

        const dueDt = new Date(inst.due_date);
        const daysOverdue = dueDt < today ? Math.floor((today - dueDt) / (1000 * 60 * 60 * 24)) : 0;
        if (daysOverdue > ftsThreshold) { toCancel.push(plot.id); break; }
      }
    }

    // Step 2: bulk UPDATE all cancellations in ONE statement.
    if (toCancel.length > 0) {
      await pool.query(
        `UPDATE plots p SET status = 'UNDER CANCELLATION', updated_at = NOW()
          WHERE ${candidateScope} AND p.id = ANY($2::int[])`,
        [siteId, toCancel]
      );
    }
  } catch (err) {
    // Non-critical — log and continue
    console.error('checkFreeToSaleStatus error:', err.message);
  }
}
