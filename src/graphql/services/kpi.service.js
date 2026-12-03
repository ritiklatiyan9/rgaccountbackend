/**
 * KPI Service — Direct SQL aggregation against source tables.
 * PostgreSQL owns every money aggregation; JS only combines the returned
 * aggregates into the named dashboard formulas.
 *
 * Expected Profit = Plot Payments sale-price total − running expenses + sold-land
 *                   book profit, with already-posted sold-land cost added back
 *                   so each land purchase cost is deducted once.
 * Current Profit  = all posted plot + sold-land receipts − running expenses.
 * Registry        = plot/installment receipts on REGISTRY-status plots, split
 *                   from their posted ledger CASH/BANK bucket.
 * Site Balance    = all posted credits − all posted debits − staff imprest.
 *
 * Person-ledger movements are intentionally NOT in Total Expenses: advances
 * and returns move custody, but they are not operating income or expense.
 * They remain visible in Personal Ledger and in the all-ledger Site Balance.
 */
import { getPartnerProfitPaid } from '../../services/partnerPayments.service.js';
import pool from '../../config/financialReportDb.js';
import { OPERATING_TDS_SQL, excludeLinkedTdsSettlement } from '../../services/daybookTds.service.js';
import { getTdsSummary, indiaToday } from '../../services/tdsAccounting.service.js';

// ── Date range WHERE fragments ──
const dateFilter = (col, paramStart) =>
  `AND ${col} >= $${paramStart} AND ${col} < $${paramStart + 1}`;

const numberOf = (value) => parseFloat(value) || 0;
const intOf = (value) => parseInt(value, 10) || 0;
const roundMoney = (value) => Math.round(numberOf(value) * 100) / 100;
const roundPct = (value) => Math.round(numberOf(value) * 100) / 100;
const tdsCutoff = (end) => {
  const inclusive = new Date(new Date(end).getTime() - 86400000).toISOString().slice(0, 10);
  return inclusive < indiaToday() ? inclusive : indiaToday();
};

// ── Revenue: money in, from the shared ledger ──
// `ledger_entries` (migration 079) is the same view the Day Book and the
// Balance Sheet read, so these KPIs can no longer drift from those pages.
// It already applies the shared credit-first/debit-approval/cheque-clearance,
// sane-date and registry de-duplication policy. This used to be a third
// private copy of all of it.
export async function getRevenue(siteId, start, end, excludeOldPlots = false) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(credit - debit), 0)::numeric AS total
       FROM ledger_entries
      WHERE site_id = $1 AND entry_date >= $2 AND entry_date < $3
        AND source_key IN ('plot_payments', 'plot_installment_payments')
        AND ($4::bool = false OR plot_tag <> 'OLD')`,
    [siteId, start, end, excludeOldPlots]
  );
  return parseFloat(rows[0].total) || 0;
}

// ── Plot incoming book, cumulative as at the dashboard range end ──
// A plot is counted once. Receipts are first netted per plot, which makes the
// remaining and overpaid figures reconcile even when a receipt is reversed.
export async function getPlotIncoming(siteId, end, excludeOldPlots = false) {
  const { rows } = await pool.query(
     `WITH plot_receipts AS (
       SELECT COALESCE(pp.plot_id, pip.plot_id) AS plot_id,
              COALESCE(SUM(le.credit - le.debit), 0)::numeric AS received
         FROM ledger_entries le
         LEFT JOIN plot_payments pp
           ON le.source_key = 'plot_payments' AND pp.id = le.source_id
         LEFT JOIN plot_installment_payments pip
           ON le.source_key = 'plot_installment_payments' AND pip.id = le.source_id
         JOIN plots receipt_plot ON receipt_plot.id = COALESCE(pp.plot_id, pip.plot_id)
        WHERE le.site_id = $1
          AND le.entry_date < $2::date
          AND le.source_key IN ('plot_payments', 'plot_installment_payments')
          AND ($3::bool = false OR (
            UPPER(TRIM(COALESCE(receipt_plot.plot_tag, ''))) <> 'OLD'
            AND UPPER(TRIM(COALESCE(receipt_plot.status, ''))) <> 'RESALE'
          ))
        GROUP BY COALESCE(pp.plot_id, pip.plot_id)
     ), pricing_plots AS (
       -- This is deliberately the same book shown in Plot Payments > Pricing:
       -- every current plot contributes its sale price, irrespective of status.
       -- OLD rows are resold history and never contribute size/rate/sale price
       -- in that page's cumulative footer.
       SELECT COALESCE(p.sale_price, 0)::numeric AS sale_value
         FROM plots p
        WHERE p.site_id = $1
          AND UPPER(TRIM(COALESCE(p.plot_tag, ''))) <> 'OLD'
     ), eligible_plots AS (
       SELECT p.id,
              COALESCE(p.sale_price, 0)::numeric AS sale_value,
              COALESCE(pr.received, 0)::numeric AS received
         FROM plots p
         LEFT JOIN plot_receipts pr ON pr.plot_id = p.id
        WHERE p.site_id = $1
          AND COALESCE(p.created_at::date, DATE '1900-01-01') < $2::date
          AND COALESCE(p.sale_price, 0) > 0
          AND UPPER(TRIM(COALESCE(p.status, ''))) NOT IN (
            'COMPANY', 'CANCEL', 'CANCELLED', 'CANCELLATION',
            'UNDER CANCELLATION', 'AVAILABLE', 'NOT FOR SALE', 'TRANSFERRED'
          )
          -- RESALE rows are legacy/OLD inventory and belong only in the
          -- inclusive view. New-only mode must never pull them back in.
          AND (UPPER(TRIM(COALESCE(p.status, ''))) <> 'RESALE' OR $3::bool = false)
          AND ($3::bool = false OR UPPER(TRIM(COALESCE(p.plot_tag, ''))) <> 'OLD')
     )
     SELECT
       COALESCE((SELECT SUM(sale_value) FROM pricing_plots), 0)::numeric AS final_sale_value,
       COALESCE(SUM(sale_value), 0)::numeric AS sale_value,
       COALESCE((SELECT SUM(received) FROM plot_receipts), 0)::numeric AS received,
       COALESCE(SUM(received), 0)::numeric AS matched_received,
       COALESCE(SUM(GREATEST(sale_value - received, 0)), 0)::numeric AS remaining,
       COALESCE(SUM(GREATEST(received - sale_value, 0)), 0)::numeric AS overpaid,
       COUNT(*)::int AS plot_count
     FROM eligible_plots`,
    [siteId, end, excludeOldPlots]
  );

  const row = rows[0];
  const finalSaleValue = numberOf(row.final_sale_value);
  const saleValue = numberOf(row.sale_value);
  const received = numberOf(row.received);
  const matchedReceived = numberOf(row.matched_received);
  const remaining = numberOf(row.remaining);
  return {
    // Expected Profit mirrors Plot Payments > Pricing > Sale price exactly.
    // `saleValue` remains the narrower eligible collection book used to
    // reconcile receipts and remaining balances.
    finalSaleValue: roundMoney(finalSaleValue),
    saleValue: roundMoney(saleValue),
    received: roundMoney(received),
    matchedReceived: roundMoney(matchedReceived),
    unmatchedReceived: roundMoney(received - matchedReceived),
    remaining: roundMoney(remaining),
    overpaid: roundMoney(row.overpaid),
    // Cap at each plot before aggregating: an overpaid plot cannot make a
    // different plot appear more collected than it is.
    collectionPct: saleValue > 0 ? roundPct(((saleValue - remaining) / saleValue) * 100) : 0,
    plotCount: intOf(row.plot_count),
  };
}

// ── Land-profit book, cumulative as at the dashboard range end ──
// `purchase_cost` is a book allocation (farmer payments already move cash),
// so it is used for contract profit but is never posted to Site Balance again.
export async function getLandProfitDetail(siteId, end) {
  const { rows } = await pool.query(
    `WITH posted_receipts AS (
       SELECT ldp.land_deal_id,
              COALESCE(SUM(le.credit - le.debit), 0)::numeric AS received,
              COALESCE(SUM(le.credit - le.debit) FILTER (WHERE le.bucket = 'cash'), 0)::numeric AS cash_received,
              COALESCE(SUM(le.credit - le.debit) FILTER (WHERE le.bucket <> 'cash'), 0)::numeric AS bank_received
         FROM ledger_entries le
         JOIN land_deal_payments ldp
           ON le.source_key = 'land_deal_payments' AND ldp.id = le.source_id
        WHERE le.site_id = $1 AND le.entry_date < $2::date
        GROUP BY ldp.land_deal_id
     ), sold_deals AS (
       SELECT d.id,
              d.farmer_id,
              COALESCE(d.sale_amount, 0)::numeric AS sale_value,
              COALESCE(d.purchase_cost, 0)::numeric AS purchase_cost,
              COALESCE(d.other_cost, 0)::numeric AS other_cost,
              COALESCE(r.received, 0)::numeric AS received,
              COALESCE(r.cash_received, 0)::numeric AS cash_received,
              COALESCE(r.bank_received, 0)::numeric AS bank_received
         FROM land_deals d
         LEFT JOIN farmers f ON f.id = d.farmer_id
         LEFT JOIN posted_receipts r ON r.land_deal_id = d.id
        WHERE d.site_id = $1
          AND d.deal_date < $2::date
          AND LOWER(TRIM(COALESCE(d.status, ''))) IN ('open', 'completed')
     ), sold_purchase_by_farmer AS (
       SELECT farmer_id, COALESCE(SUM(purchase_cost), 0)::numeric AS sold_purchase_cost
       FROM sold_deals
       WHERE farmer_id IS NOT NULL
       GROUP BY farmer_id
     ), posted_farmer_cost AS (
       SELECT fp.farmer_id, (COALESCE(SUM(le.debit - le.credit), 0) +
         COALESCE((SELECT SUM(t.tds_amount) FROM (${OPERATING_TDS_SQL}) t
           JOIN farmer_payments held_fp ON t.source_key = 'farmer_payments' AND held_fp.id = t.source_id
          WHERE t.site_id = $1 AND t.entry_date < $2::date AND held_fp.farmer_id = fp.farmer_id), 0))::numeric AS posted_cost
       FROM ledger_entries le
       JOIN farmer_payments fp
         ON le.source_key = 'farmer_payments' AND fp.id = le.source_id
       WHERE le.site_id = $1 AND le.entry_date < $2::date
         AND ${excludeLinkedTdsSettlement('le')}
       GROUP BY fp.farmer_id
     ), attributed_cost AS (
       SELECT COALESCE(SUM(LEAST(
                sp.sold_purchase_cost,
                GREATEST(COALESCE(pc.posted_cost, 0), 0)
              )), 0)::numeric AS purchase_cost_already_expensed
       FROM sold_purchase_by_farmer sp
       LEFT JOIN posted_farmer_cost pc ON pc.farmer_id = sp.farmer_id
     )
     SELECT
       COALESCE(SUM(sale_value), 0)::numeric AS sale_value,
       COALESCE(SUM(purchase_cost), 0)::numeric AS purchase_cost,
       COALESCE(SUM(other_cost), 0)::numeric AS other_cost,
       COALESCE(SUM(sale_value - purchase_cost - other_cost), 0)::numeric AS book_profit,
       COALESCE(SUM(received), 0)::numeric AS received,
       COALESCE(SUM(GREATEST(sale_value - received, 0)), 0)::numeric AS remaining,
       COALESCE(SUM(cash_received), 0)::numeric AS cash_received,
       COALESCE(SUM(bank_received), 0)::numeric AS bank_received,
       (SELECT purchase_cost_already_expensed FROM attributed_cost)::numeric AS purchase_cost_already_expensed,
       (SELECT COALESCE(SUM(posted_cost), 0) FROM posted_farmer_cost)::numeric AS paid_to_farmers,
       COUNT(*)::int AS deal_count
     FROM sold_deals`,
    [siteId, end]
  );

  const row = rows[0];
  const saleValue = numberOf(row.sale_value);
  const received = numberOf(row.received);
  const remaining = numberOf(row.remaining);
  const purchaseCost = numberOf(row.purchase_cost);
  const bookProfit = numberOf(row.book_profit);
  const paidToFarmers = numberOf(row.paid_to_farmers);
  return {
    saleValue: roundMoney(saleValue),
    purchaseCost: roundMoney(purchaseCost),
    otherCost: roundMoney(row.other_cost),
    // Price difference on sold pieces only; receipts and unsold purchases do
    // not change the Land Profit card's sale-price basis.
    saleProfit: roundMoney(saleValue - purchaseCost),
    bookProfit: roundMoney(bookProfit),
    currentProfit: roundMoney(received - paidToFarmers),
    received: roundMoney(received),
    paidToFarmers: roundMoney(paidToFarmers),
    remaining: roundMoney(remaining),
    cashReceived: roundMoney(row.cash_received),
    bankReceived: roundMoney(row.bank_received),
    purchaseCostAlreadyExpensed: roundMoney(row.purchase_cost_already_expensed),
    collectionPct: saleValue > 0 ? roundPct(((saleValue - remaining) / saleValue) * 100) : 0,
    marginPct: saleValue > 0 ? roundPct((bookProfit / saleValue) * 100) : 0,
    dealCount: intOf(row.deal_count),
  };
}

// Period land receipts for the module breakdown. The headline profit books
// are cumulative; this row intentionally follows the selected dashboard range.
export async function getLandRevenue(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(le.credit - le.debit), 0)::numeric AS credit,
            COUNT(*) FILTER (WHERE le.credit <> 0 OR le.debit <> 0)::int AS txn_count
       FROM ledger_entries le
       JOIN land_deal_payments ldp
         ON le.source_key = 'land_deal_payments' AND ldp.id = le.source_id
       JOIN land_deals ld ON ld.id = ldp.land_deal_id
      WHERE le.site_id = $1
        AND le.entry_date >= $2::date
        AND le.entry_date < $3::date
        AND LOWER(TRIM(COALESCE(ld.status, ''))) IN ('open', 'completed')`,
    [siteId, start, end]
  );
  return {
    credit: roundMoney(rows[0].credit),
    count: intOf(rows[0].txn_count),
  };
}

// ── Expense breakdown by module ──
// Every operating debit in the ledger. Person-ledger legs are custody
// movements, not operating expense, and remain represented in Site Balance.
// `day_book` is excluded too: manual Day Book entries for a plot commission
// (or any other module payment) are re-entries of a transaction already
// counted under that module's own source_key — e.g. OM Associates had 3
// "…COMMISSION" Day Book rows for plots already fully paid off in
// plot_commission_payments, double-counting ₹4,53,570 as expense.
// Refunds and transfer offsets can use either a signed debit or a positive
// credit. Net both columns so the operating cost agrees with the module's
// remaining payment balance and with the shared site ledger.
// `withRunning` also returns getRunningExpense's total (same rows, no lower
// date bound) from this one ledger pass instead of a second one.
export async function getExpenseBreakdown(siteId, start, end, withRunning = false) {
  const from = (alias) => (withRunning ? '' : `AND ${alias}.entry_date >= $2`);
  const { rows } = await pool.query(
    `WITH expenses AS (
       SELECT le.source_key, le.site_id, le.entry_date, le.debit - le.credit AS cost, 1 AS txn_count
         FROM ledger_entries le
        WHERE le.site_id = $1 ${from('le')} AND le.entry_date < $3
          AND (le.debit <> 0 OR le.credit <> 0)
          AND le.source_key NOT IN (
            'firm_transactions', 'cashflow_transfers', 'personal_ledger', 'plot_payments',
            'plot_installment_payments', 'land_deal_payments', 'day_book', 'misc_income_entries', 'partner_profit_payments', 'tds_settlements'
          )
          AND le.ledger_type <> 'person'
          AND ${excludeLinkedTdsSettlement('le')}
       UNION ALL
       SELECT t.source_key, t.site_id, t.entry_date, t.tds_amount AS cost, 0 AS txn_count
         FROM (${OPERATING_TDS_SQL}) t
        WHERE t.site_id = $1 ${from('t')} AND t.entry_date < $3
     )
     SELECT source_key AS source_type,
            COALESCE(SUM(cost) FILTER (WHERE entry_date >= $2), 0)::numeric AS total_debit,
            COALESCE(SUM(txn_count) FILTER (WHERE entry_date >= $2), 0)::int AS txn_count,
            COUNT(*) FILTER (WHERE entry_date >= $2)::int AS period_rows,
            COALESCE(SUM(cost), 0)::numeric AS running_total
       FROM expenses GROUP BY source_key`,
    [siteId, start, end]
  );

  const breakdown = {};
  let total = 0;
  let running = 0;
  for (const r of rows) {
    running += parseFloat(r.running_total) || 0;
    if (!r.period_rows) continue;
    const val = parseFloat(r.total_debit) || 0;
    breakdown[r.source_type] = { debit: val, count: parseInt(r.txn_count) || 0 };
    total += val;
  }
  return withRunning ? { total, breakdown, running: roundMoney(running) } : { total, breakdown };
}

// Expense stock through the selected end. This intentionally shares the exact
// source policy above, while totalExpense remains the selected-period movement.
export async function getRunningExpense(siteId, end) {
  const { rows } = await pool.query(
    `SELECT (COALESCE(SUM(le.debit - le.credit), 0) +
       COALESCE((SELECT SUM(t.tds_amount) FROM (${OPERATING_TDS_SQL}) t
          WHERE t.site_id = $1 AND t.entry_date < $2::date), 0))::numeric AS total
       FROM ledger_entries le
      WHERE le.site_id = $1 AND le.entry_date < $2::date
        AND (le.debit <> 0 OR le.credit <> 0)
        AND le.source_key NOT IN (
          'firm_transactions', 'cashflow_transfers', 'personal_ledger', 'plot_payments',
          'plot_installment_payments', 'land_deal_payments', 'day_book', 'misc_income_entries', 'partner_profit_payments', 'tds_settlements'
        )
        AND le.ledger_type <> 'person'
        AND ${excludeLinkedTdsSettlement('le')}`,
    [siteId, end]
  );
  return roundMoney(rows[0].total);
}

// ── Miscellaneous income (maintenance, tokens, gifts…) — income net of refunds ──
// Its debit rows are refunds of that income, so they net here instead of
// counting as expenses (excluded from getExpenseBreakdown above).
export async function getMiscIncome(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(credit), 0)::numeric AS credit,
            COALESCE(SUM(debit), 0)::numeric AS debit,
            COUNT(*)::int AS txn_count
       FROM ledger_entries
      WHERE site_id = $1 AND entry_date >= $2 AND entry_date < $3
        AND source_key = 'misc_income_entries'`,
    [siteId, start, end]
  );
  const credit = parseFloat(rows[0].credit) || 0;
  const debit = parseFloat(rows[0].debit) || 0;
  return { credit, debit, net: credit - debit, count: parseInt(rows[0].txn_count, 10) || 0 };
}

// ── Site Balance stock as at the selected range end ──
// Site Balance is the Admin's custody. Only its CASH portion can be distributed
// as imprest. Staff float and pending site-funded cash handovers reduce that
// distributable cash; Admins do not have a separate personal imprest float.
// Period movement is returned separately; a time filter must never turn a
// stock balance into only today's movement. Internal transfers change stock,
// but are excluded from external money-in/out totals.
export async function getSiteBalanceDetail(siteId, start, end, db = pool) {
  const { rows } = await db.query(
    `WITH ledger AS (
       SELECT
         COALESCE(SUM(credit) FILTER (WHERE entry_date < $3::date AND source_key <> 'cashflow_transfers'), 0)::numeric AS total_money_in,
         COALESCE(SUM(debit) FILTER (WHERE entry_date < $3::date AND source_key <> 'cashflow_transfers'), 0)::numeric AS total_money_out,
         COALESCE(SUM(credit - debit) FILTER (WHERE entry_date < $3::date AND bucket = 'cash'), 0)::numeric AS cash_balance,
         COALESCE(SUM(credit - debit) FILTER (WHERE entry_date < $3::date AND bucket <> 'cash'), 0)::numeric AS bank_balance,
         COALESCE(SUM(credit - debit) FILTER (WHERE entry_date < $3::date), 0)::numeric AS balance_before_imprest,
         COALESCE(SUM(credit) FILTER (WHERE entry_date >= $2::date AND entry_date < $3::date AND source_key <> 'cashflow_transfers'), 0)::numeric AS period_money_in,
         COALESCE(SUM(debit) FILTER (WHERE entry_date >= $2::date AND entry_date < $3::date AND source_key <> 'cashflow_transfers'), 0)::numeric AS period_money_out,
         COALESCE(SUM(credit - debit) FILTER (WHERE entry_date >= $2::date AND entry_date < $3::date), 0)::numeric AS period_net
       FROM ledger_entries
       WHERE site_id = $1
         AND entry_date < $3::date
     ),
     user_imprest AS (
       SELECT il.user_id,
              LOWER(COALESCE(u.role, '')) AS role,
              COALESCE(SUM(il.amount), 0)::numeric AS user_balance
         FROM imprest_ledger il
         JOIN users u ON u.id = il.user_id
        WHERE il.site_id IS NOT NULL AND il.site_id = $1
          AND il.created_at < $3::date
        GROUP BY il.user_id, LOWER(COALESCE(u.role, ''))
     ),
     imprest AS (
       SELECT
         COALESCE(SUM(GREATEST(user_balance, 0))
           FILTER (WHERE role NOT IN ('admin', 'super_admin')), 0)::numeric AS imprest_held
       FROM user_imprest
     ),
     pending AS (
       SELECT COALESCE(SUM(amount), 0)::numeric AS pending_imprest_reservations
         FROM (
           SELECT amount FROM imprest_allocations
            WHERE site_id = $1
              AND status = 'PENDING_RECEIPT'
              AND from_own_float = false
              AND created_at < $3::date
           UNION ALL
           SELECT amount FROM imprest_site_debit_reservations WHERE site_id = $1
         ) cash_commitments
     )
     SELECT
       ledger.*,
       imprest.imprest_held,
       0::numeric AS admin_imprest_reserved,
       pending.pending_imprest_reservations,
       ledger.balance_before_imprest - imprest.imprest_held AS site_balance,
       ledger.cash_balance - imprest.imprest_held
         - pending.pending_imprest_reservations AS distributable_balance
     FROM ledger CROSS JOIN imprest CROSS JOIN pending`,
    [siteId, start, end]
  );

  const row = rows[0];
  const detail = {
    totalMoneyIn:               roundMoney(row.total_money_in),
    totalMoneyOut:              roundMoney(row.total_money_out),
    cashBalance:                roundMoney(row.cash_balance),
    bankBalance:                roundMoney(row.bank_balance),
    balanceBeforeImprest:       roundMoney(row.balance_before_imprest),
    imprestHeld:                roundMoney(row.imprest_held),
    adminImprestReserved:       roundMoney(row.admin_imprest_reserved),
    pendingImprestReservations: roundMoney(row.pending_imprest_reservations),
    distributableBalance:       roundMoney(row.distributable_balance),
    siteBalance:                roundMoney(row.site_balance),
    periodMoneyIn:              roundMoney(row.period_money_in),
    periodMoneyOut:             roundMoney(row.period_money_out),
    periodNet:                  roundMoney(row.period_net),
  };
  // Internal exact snapshot for financial decisions. Keep the established KPI
  // JSON response unchanged while wallet custody avoids Number conversion.
  Object.defineProperty(detail, 'exact', { value: Object.freeze({
    cashBalance: String(row.cash_balance), imprestHeld: String(row.imprest_held),
    pendingImprestReservations: String(row.pending_imprest_reservations),
    distributableBalance: String(row.distributable_balance),
  }) });
  return detail;
}

/**
 * Cash and bank balances for every site the caller may access.
 *
 * The Sites workspace previously called getSiteBalanceDetail once per site.
 * That repeated the ledger view scan and the HTTP/auth work for every card.
 * This grouped query lets PostgreSQL scan the posted ledger once and returns
 * zero rows as zero balances through the accessible-sites left join.
 */
export async function getAccessibleSiteBalances(userId, canReadAllSites, end, db = pool) {
  const { rows } = await db.query(
    `WITH accessible_sites AS MATERIALIZED (
       SELECT s.id
         FROM sites s
        WHERE $2::boolean
           OR EXISTS (
             SELECT 1
               FROM user_sites us
              WHERE us.user_id = $1
                AND us.site_id = s.id
           )
     ), ledger_balances AS (
       SELECT le.site_id,
              COALESCE(SUM(le.credit - le.debit)
                FILTER (WHERE le.bucket = 'cash'), 0)::numeric AS cash_balance,
              COALESCE(SUM(le.credit - le.debit)
                FILTER (WHERE le.bucket <> 'cash'), 0)::numeric AS bank_balance
         FROM ledger_entries le
         JOIN accessible_sites access ON access.id = le.site_id
        WHERE le.entry_date < $3::date
        GROUP BY le.site_id
     )
     SELECT access.id::int AS site_id,
            COALESCE(balance.cash_balance, 0)::numeric AS cash_balance,
            COALESCE(balance.bank_balance, 0)::numeric AS bank_balance
       FROM accessible_sites access
       LEFT JOIN ledger_balances balance ON balance.site_id = access.id
      ORDER BY access.id`,
    [userId, Boolean(canReadAllSites), end]
  );
  return rows.map((row) => ({
    site_id: Number(row.site_id),
    cash_balance: roundMoney(row.cash_balance),
    bank_balance: roundMoney(row.bank_balance),
  }));
}

// Kept as the small compatibility API used by consistency checks and any
// callers that only need the final number.
export async function getSiteBalance(siteId, end) {
  const detail = await getSiteBalanceDetail(siteId, '1900-01-01', end);
  return detail.siteBalance;
}

// ── Site Cashflow: credit − debit from site-type ledgers ──
export async function getSiteCashflow(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(cfe.credit) FILTER (WHERE financial_transaction_posts('credit', cfe.status, cfe.cash_type, cfe.cheque_status)), 0)::numeric AS total_credit,
       COALESCE(SUM(cfe.debit) FILTER (WHERE financial_transaction_posts('debit', cfe.status, cfe.cash_type, cfe.cheque_status)), 0)::numeric AS total_debit
     FROM cash_flow_entries cfe
     JOIN cash_flow_months cfm ON cfm.id = cfe.cash_flow_month_id
     WHERE cfe.site_id = $1 ${dateFilter('cfe.date', 2)}
       AND LOWER(cfm.ledger_type) = 'site'
       AND cfe.source_module IS DISTINCT FROM 'cashflow_transfers'`,
    [siteId, start, end]
  );
  const credit = parseFloat(rows[0].total_credit) || 0;
  const debit = parseFloat(rows[0].total_debit) || 0;
  return { incoming: credit, outgoing: debit, net: credit - debit };
}

// ── Person Ledger Outstanding ──
export async function getOutstanding(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT
       COALESCE(SUM(cfe.debit) FILTER (WHERE financial_transaction_posts('debit', cfe.status, cfe.cash_type, cfe.cheque_status)), 0)::numeric AS given,
       COALESCE(SUM(cfe.credit) FILTER (WHERE financial_transaction_posts('credit', cfe.status, cfe.cash_type, cfe.cheque_status)), 0)::numeric AS returned
     FROM cash_flow_entries cfe
     JOIN cash_flow_months cfm ON cfm.id = cfe.cash_flow_month_id
     WHERE cfe.site_id = $1 ${dateFilter('cfe.date', 2)}
       AND LOWER(cfm.ledger_type) = 'person'
       AND (cfe.source_module IS NULL OR cfe.source_module !~ '_person$')`,
    [siteId, start, end]
  );
  const given = parseFloat(rows[0].given) || 0;
  const returned = parseFloat(rows[0].returned) || 0;
  return { given, returned, pending: given - returned };
}

// ── Personal Ledger Credit (date-filtered) — money received from persons ──
export async function getPersonalLedgerCredit(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(cfe.credit), 0)::numeric AS total_credit
     FROM cash_flow_entries cfe
     JOIN cash_flow_months cfm ON cfm.id = cfe.cash_flow_month_id
     WHERE cfe.site_id = $1 ${dateFilter('cfe.date', 2)}
       AND LOWER(cfm.ledger_type) = 'person'
       AND (cfe.source_module IS NULL OR cfe.source_module !~ '_person$')
       AND cfe.source_module IS DISTINCT FROM 'cashflow_transfers'
       AND cfe.credit > 0
       AND financial_transaction_posts('credit', cfe.status, cfe.cash_type, cfe.cheque_status)`,
    [siteId, start, end]
  );
  return parseFloat(rows[0].total_credit) || 0;
}

// ── Registry-plot receipts in the selected dashboard window ──
// Preserve the established card universe: every posted plot or installment
// receipt whose plot is currently at REGISTRY status. Registry mappings are
// documents/workflow references, not a second money source, and manual registry
// payments are debit-side costs. Reading ledger_entries applies the shared
// credit-first and cheque-clearance policy before the CASH/BANK split.
export async function getRegistryPayments(siteId, start, end) {
  const { rows } = await pool.query(
    `WITH activity AS (
       SELECT
         (le.credit - le.debit)::numeric AS amount,
         le.bucket,
         UPPER(TRIM(COALESCE(p.plot_tag, ''))) = 'OLD' AS is_old
       FROM ledger_entries le
       LEFT JOIN plot_payments pp
         ON le.source_key = 'plot_payments' AND pp.id = le.source_id
       LEFT JOIN plot_installment_payments pip
         ON le.source_key = 'plot_installment_payments' AND pip.id = le.source_id
       JOIN plots p ON p.id = COALESCE(pp.plot_id, pip.plot_id)
       WHERE le.site_id = $1
         AND le.entry_date >= $2::date
         AND le.entry_date < $3::date
         AND le.source_key IN ('plot_payments', 'plot_installment_payments')
         AND (le.credit <> 0 OR le.debit <> 0)
         AND UPPER(TRIM(COALESCE(p.status, ''))) = 'REGISTRY'
     )
     SELECT
       COALESCE(SUM(amount), 0)::numeric AS total,
       COALESCE(SUM(amount) FILTER (WHERE bucket = 'cash'), 0)::numeric AS cash_total,
       COALESCE(SUM(amount) FILTER (WHERE bucket <> 'cash'), 0)::numeric AS bank_total,
       COALESCE(SUM(amount) FILTER (WHERE is_old), 0)::numeric AS old_total,
       COALESCE(SUM(amount) FILTER (WHERE NOT is_old), 0)::numeric AS new_total,
       COALESCE(SUM(amount) FILTER (WHERE is_old AND bucket = 'cash'), 0)::numeric AS old_cash,
       COALESCE(SUM(amount) FILTER (WHERE is_old AND bucket <> 'cash'), 0)::numeric AS old_bank,
       COALESCE(SUM(amount) FILTER (WHERE NOT is_old AND bucket = 'cash'), 0)::numeric AS new_cash,
       COALESCE(SUM(amount) FILTER (WHERE NOT is_old AND bucket <> 'cash'), 0)::numeric AS new_bank,
       COUNT(*)::int AS txn_count,
       COUNT(*) FILTER (WHERE is_old)::int AS old_count,
       COUNT(*) FILTER (WHERE NOT is_old)::int AS new_count
     FROM activity`,
    [siteId, start, end]
  );
  const r = rows[0];
  // Registry Value RO — manual RO Cash plus linked bank transactions per registry
  // (see decorateRegistryStage). The round-off is
  // like-for-like: RO minus the rounded registry payment of THOSE registries.
  const { plotRegistryModel } = await import('../../models/PlotRegistry.model.js');
  const registryRows = await plotRegistryModel.findBySiteId(siteId, pool);
  const inWindow = (row) => {
    const d = row.registry_date || row.created_entry_date || row.created_at;
    const iso = d ? new Date(d).toISOString().slice(0, 10) : null;
    return iso && iso >= String(start).slice(0, 10) && iso < String(end).slice(0, 10);
  };
  const roRows = registryRows.filter((row) => row.ro_set && inWindow(row));
  const roCash = roundMoney(roRows.reduce((sum, row) => sum + (row.ro_cash || 0), 0));
  const roBank = roundMoney(roRows.reduce((sum, row) => sum + (row.ro_bank || 0), 0));
  const roExact = roundMoney(roRows.reduce((sum, row) => sum + (parseFloat(row.registry_payment) || 0), 0));
  return {
    roCash,
    roBank,
    roTotal: roundMoney(roCash + roBank),
    roExact,
    roDiff: roundMoney(roCash + roBank - roExact),
    roCount: roRows.length,
    total: roundMoney(r.total),
    cash: roundMoney(r.cash_total),
    bank: roundMoney(r.bank_total),
    newTotal: roundMoney(r.new_total),
    oldTotal: roundMoney(r.old_total),
    newCash: roundMoney(r.new_cash),
    newBank: roundMoney(r.new_bank),
    oldCash: roundMoney(r.old_cash),
    oldBank: roundMoney(r.old_bank),
    count: intOf(r.txn_count),
    newCount: intOf(r.new_count),
    oldCount: intOf(r.old_count),
  };
}

// ── Imprest: net outstanding (cash still held by sub-admins as imprest) ──
// Sourced from imprest_ledger, which records every allocation (+), expense (−)
// and refund (−). Summing per user and taking only positive balances yields
// "money currently sitting with sub-admins" — the only portion that should
// reduce Site Balance. Expenses spent from imprest are already in totalExpense,
// and accepted returns cancel out allocations, so both drop out automatically.
// These are current balances, so they accumulate from inception through end.
export async function getImprestGiven(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(GREATEST(user_balance, 0)), 0)::numeric AS total
     FROM (
       SELECT il.user_id, COALESCE(SUM(il.amount), 0) AS user_balance
       FROM imprest_ledger il
       JOIN users u ON u.id = il.user_id
       WHERE il.site_id IS NOT NULL AND il.site_id = $1
         AND il.created_at < $2::date
         AND LOWER(COALESCE(u.role, '')) NOT IN ('admin', 'super_admin')
       GROUP BY il.user_id
     ) u`,
    [siteId, end]
  );
  return parseFloat(rows[0].total) || 0;
}

// ── Imprest giver→receiver pair totals ──
// One row per (giverId, receiverId) showing the final net transferred amount in the window.
// Counts every non-CANCELLED allocation regardless of receipt confirmation status so the
// Site Balance KPI can surface in-flight peer transfers too.
export async function getImprestPairs(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT
       ia.admin_id                                                            AS giver_id,
       COALESCE(NULLIF(TRIM(gv.name), ''), gv.email, CONCAT('USER #', ia.admin_id::text))     AS giver_name,
       gv.role                                                                AS giver_role,
       ia.sub_admin_id                                                        AS receiver_id,
       COALESCE(NULLIF(TRIM(rc.name), ''), rc.email, CONCAT('USER #', ia.sub_admin_id::text)) AS receiver_name,
       rc.role                                                                AS receiver_role,
       COALESCE(SUM(ia.amount), 0)::numeric                                   AS total_amount,
       COUNT(*)::int                                                          AS allocation_count
     FROM imprest_allocations ia
     LEFT JOIN users gv ON gv.id = ia.admin_id
     LEFT JOIN users rc ON rc.id = ia.sub_admin_id
     WHERE ia.site_id IS NOT NULL AND ia.site_id = $1 ${dateFilter('ia.created_at', 2)}
       AND ia.status != 'CANCELLED'
     GROUP BY ia.admin_id, gv.name, gv.email, gv.role, ia.sub_admin_id, rc.name, rc.email, rc.role
     HAVING COALESCE(SUM(ia.amount), 0) > 0
     ORDER BY total_amount DESC, giver_name ASC`,
    [siteId, start, end]
  );

  return rows.map((r) => ({
    giverId: parseInt(r.giver_id, 10),
    giverName: r.giver_name,
    giverRole: r.giver_role || 'user',
    receiverId: parseInt(r.receiver_id, 10),
    receiverName: r.receiver_name,
    receiverRole: r.receiver_role || 'user',
    totalAmount: parseFloat(r.total_amount) || 0,
    allocationCount: parseInt(r.allocation_count, 10) || 0,
  }));
}

// ── Imprest distribution: net outstanding per recipient ──
// Mirrors getImprestGiven semantics: per sub-admin, the current imprest_ledger
// balance (allocations − expenses − refunds), keeping only positive balances
// so the list sums to the Site Balance card's "Imprest Given" total.
export async function getImprestDistribution(siteId, start, end) {
  const { rows } = await pool.query(
    `SELECT
       il.user_id AS sub_admin_id,
       COALESCE(NULLIF(TRIM(sa.name), ''), sa.email, CONCAT('USER #', il.user_id::text)) AS recipient_name,
       SUM(il.amount)::numeric AS balance,
       COUNT(*) FILTER (WHERE il.type = 'ALLOCATION')::int AS allocation_count
     FROM imprest_ledger il
     LEFT JOIN users sa ON sa.id = il.user_id
     WHERE il.site_id IS NOT NULL AND il.site_id = $1
       AND il.created_at < $2::date
       AND LOWER(COALESCE(sa.role, '')) NOT IN ('admin', 'super_admin')
     GROUP BY il.user_id, recipient_name
     HAVING SUM(il.amount) > 0
     ORDER BY balance DESC, recipient_name ASC`,
    [siteId, end]
  );

  return rows.map((r) => ({
    subAdminId: parseInt(r.sub_admin_id, 10),
    recipientName: r.recipient_name,
    totalAmount: parseFloat(r.balance) || 0,
    allocationCount: parseInt(r.allocation_count, 10) || 0,
  }));
}

// ── Combined KPI fetch (single round-trip where possible) ──
/**
 * Cumulative-to-date profit from the three inputs it depends on. Expected Profit uses the
 * full sold-land book profit; posted farmer payments attributable to those sold parcels
 * already sit inside runningExpense, so that overlap is added back once. Current Profit
 * uses posted receipts and gross operating costs. Shared by getAllKpis and the Sites Profit page so the two never drift.
 */
export function profitFrom(plotIncoming, landProfitDetail, runningExpense) {
  const expectedProfit = plotIncoming.finalSaleValue
    + landProfitDetail.bookProfit
    - runningExpense
    + landProfitDetail.purchaseCostAlreadyExpensed;
  const currentProfit = plotIncoming.received + landProfitDetail.received - runningExpense;
  return { expectedProfit, currentProfit };
}

/**
 * Profit per land (a `farmers` row), built so the lands plus the plot side add up to the
 * site's expectedProfit / currentProfit exactly — the same attribution getLandProfitDetail
 * uses, just grouped by land:
 *   expected = book profit of the sold pieces + farmer payments matched to them − all posted farmer payments
 *   current  = posted buyer receipts − all posted farmer payments
 * An unsold land is therefore money out with nothing sold yet (negative) until it sells.
 */
export async function getLandProfitByFarmer(siteId, end) {
  const { rows } = await pool.query(
    `WITH posted_receipts AS (
       SELECT ldp.land_deal_id, COALESCE(SUM(le.credit - le.debit), 0)::numeric AS received
         FROM ledger_entries le
         JOIN land_deal_payments ldp ON le.source_key = 'land_deal_payments' AND ldp.id = le.source_id
        WHERE le.site_id = $1 AND le.entry_date < $2::date
        GROUP BY ldp.land_deal_id
     ), sold AS (
       SELECT d.farmer_id,
              COALESCE(SUM(COALESCE(d.sale_amount, 0)), 0)::numeric AS sale_value,
              COALESCE(SUM(COALESCE(d.purchase_cost, 0)), 0)::numeric AS sold_cost,
              COALESCE(SUM(COALESCE(d.other_cost, 0)), 0)::numeric AS other_cost,
              COALESCE(SUM(COALESCE(r.received, 0)), 0)::numeric AS received
         FROM land_deals d
         LEFT JOIN farmers f ON f.id = d.farmer_id
         LEFT JOIN posted_receipts r ON r.land_deal_id = d.id
        WHERE d.site_id = $1 AND d.deal_date < $2::date
          AND LOWER(TRIM(COALESCE(d.status, ''))) IN ('open', 'completed')
        GROUP BY d.farmer_id
     ), paid AS (
       SELECT fp.farmer_id, (COALESCE(SUM(le.debit - le.credit), 0) +
         COALESCE((SELECT SUM(t.tds_amount) FROM (${OPERATING_TDS_SQL}) t
           JOIN farmer_payments held_fp ON t.source_key = 'farmer_payments' AND held_fp.id = t.source_id
          WHERE t.site_id = $1 AND t.entry_date < $2::date AND held_fp.farmer_id = fp.farmer_id), 0))::numeric AS paid
         FROM ledger_entries le
         JOIN farmer_payments fp ON le.source_key = 'farmer_payments' AND fp.id = le.source_id
        WHERE le.site_id = $1 AND le.entry_date < $2::date
          AND ${excludeLinkedTdsSettlement('le')}
        GROUP BY fp.farmer_id
     )
     SELECT f.id AS farmer_id, f.name,
            COALESCE(s.sale_value, 0) AS sale_value, COALESCE(s.sold_cost, 0) AS sold_cost,
            COALESCE(s.other_cost, 0) AS other_cost, COALESCE(s.received, 0) AS received, COALESCE(p.paid, 0) AS paid
       FROM farmers f
       LEFT JOIN sold s ON s.farmer_id = f.id
       LEFT JOIN paid p ON p.farmer_id = f.id
      WHERE f.site_id = $1 AND (s.farmer_id IS NOT NULL OR p.farmer_id IS NOT NULL)
      ORDER BY f.name`,
    [siteId, end],
  );
  return rows.map((row) => {
    const book = numberOf(row.sale_value) - numberOf(row.sold_cost) - numberOf(row.other_cost);
    const paid = numberOf(row.paid);
    const matched = Math.min(numberOf(row.sold_cost), Math.max(paid, 0));
    return {
      farmer_id: row.farmer_id, name: row.name,
      saleValue: roundMoney(row.sale_value), soldCost: roundMoney(row.sold_cost), otherCost: roundMoney(row.other_cost),
      bookProfit: roundMoney(book), received: roundMoney(row.received), paid: roundMoney(paid),
      expectedProfit: roundMoney(book + matched - paid),
      currentProfit: roundMoney(numberOf(row.received) - paid),
    };
  });
}

/**
 * Only what the profit page needs — a small subset of getAllKpis' queries, so it loads in a fraction
 * of the time. `plot` and `land` split the same totals so each side can carry its own
 * partner percentages; they add up to expectedProfit / currentProfit.
 */
export async function getProfitKpis(siteId, end, excludeOldPlots = false, { includeSiteBalance = true } = {}) {
  const [plotIncoming, landProfitDetail, runningExpense, lands, siteBalanceDetail] = await Promise.all([
    getPlotIncoming(siteId, end, excludeOldPlots),
    getLandProfitDetail(siteId, end),
    getRunningExpense(siteId, end),
    getLandProfitByFarmer(siteId, end),
    includeSiteBalance ? getSiteBalanceDetail(siteId, '1900-01-01', end) : null,
  ]);
  const { expectedProfit, currentProfit } = profitFrom(plotIncoming, landProfitDetail, runningExpense);
  const farmerPaid = lands.reduce((sum, land) => sum + land.paid, 0);
  const landExpected = lands.reduce((sum, land) => sum + land.expectedProfit, 0);
  const landCurrent = lands.reduce((sum, land) => sum + land.currentProfit, 0);
  return {
    plotIncoming, landProfitDetail, lands, siteBalanceDetail,
    siteBalance: siteBalanceDetail?.siteBalance,
    runningExpense: roundMoney(runningExpense),
    expectedProfit: roundMoney(expectedProfit),
    currentProfit: roundMoney(currentProfit),
    // The plot side is what is left once every land is carved out.
    plot: { expectedProfit: roundMoney(expectedProfit - landExpected), currentProfit: roundMoney(currentProfit - landCurrent) },
    land: { expectedProfit: roundMoney(landExpected), currentProfit: roundMoney(landCurrent) },
  };
}

export async function getAllKpis(siteId, start, end, excludeOldPlots = false, requestedFields = null) {
  // Non-GraphQL callers retain the complete report. Dashboard reads execute
  // only the queries needed for selected fields and their financial formulas.
  const needs = (...fields) => !requestedFields || fields.some(field => requestedFields.has(field));
  const profitFields = ['expectedProfit', 'currentProfit', 'currentProfitMargin'];
  const periodProfitFields = ['totalRevenue', 'netProfit', 'profitMargin', 'breakdown'];
  const needsRegistry = needs('registryPaymentDetail') || !requestedFields
    || [...requestedFields].some(field => field.startsWith('registryPayments') || field.startsWith('registryRo'));
  const needsTds = needs('tds', 'siteBalanceDetail.tdsPayable', 'siteBalanceDetail.tdsWithCa',
    'siteBalanceDetail.tdsReserve', 'siteBalanceDetail.availableBalance');
  const needsExpenses = needs('totalExpense', 'netProfit', 'profitMargin', 'breakdown');
  const needsRunning = needs('runningExpense', ...profitFields);
  const [
    revenue,
    expData,
    cashflow,
    outstanding,
    personalLedgerCredit,
    imprestGiven,
    imprestDistribution,
    registryPayments,
    imprestPairs,
    siteBalanceDetail,
    miscIncome,
    plotIncoming,
    landProfitDetail,
    runningOnly,
    landRevenue,
    partnerProfitPaid,
    tds,
  ] = await Promise.all([
    needs(...periodProfitFields) ? getRevenue(siteId, start, end, excludeOldPlots) : 0,
    needsExpenses ? getExpenseBreakdown(siteId, start, end, needsRunning) : { total: 0, breakdown: {} },
    needs('cashflow', 'cashflowDetail') ? getSiteCashflow(siteId, start, end) : {},
    needs('outstanding', 'outstandingDetail') ? getOutstanding(siteId, start, end) : {},
    needs('personalLedgerCredit') ? getPersonalLedgerCredit(siteId, start, end) : 0,
    needs('imprestGiven') ? getImprestGiven(siteId, start, end) : 0,
    needs('imprestDistribution') ? getImprestDistribution(siteId, start, end) : [],
    needsRegistry ? getRegistryPayments(siteId, start, end) : {},
    needs('imprestPairs') ? getImprestPairs(siteId, start, end) : [],
    needs('siteBalance', 'siteBalanceDetail') ? getSiteBalanceDetail(siteId, start, end) : {},
    needs('miscIncome', 'miscIncomeDetail', 'breakdown') ? getMiscIncome(siteId, start, end) : {},
    needs('plotIncoming', ...profitFields) ? getPlotIncoming(siteId, end, excludeOldPlots)
      : { finalSaleValue: 0, received: 0 },
    needs('landProfitDetail', ...profitFields) ? getLandProfitDetail(siteId, end)
      : { bookProfit: 0, purchaseCostAlreadyExpensed: 0, received: 0 },
    needsRunning && !needsExpenses ? getRunningExpense(siteId, end) : 0,
    needs(...periodProfitFields) ? getLandRevenue(siteId, start, end) : { credit: 0 },
    needs('partnerProfitPaid') ? getPartnerProfitPaid(siteId, end, pool) : 0,
    needsTds ? getTdsSummary(siteId, { asOf: tdsCutoff(end), dateFrom: start, dateTo: tdsCutoff(end) }, pool)
      : { payable: 0, with_ca: 0, reserve: 0 },
  ]);

  const runningExpense = expData.running ?? runningOnly;
  const { expectedProfit, currentProfit } = profitFrom(plotIncoming, landProfitDetail, runningExpense);
  const currentReceipts = plotIncoming.received + landProfitDetail.received;
  const currentProfitMargin = currentReceipts > 0 ? (currentProfit / currentReceipts) * 100 : 0;
  const periodRevenue = revenue + landRevenue.credit;
  const periodNetProfit = periodRevenue - expData.total;
  const periodProfitMargin = periodRevenue > 0 ? (periodNetProfit / periodRevenue) * 100 : 0;

  return {
    siteBalance: siteBalanceDetail.siteBalance,
    siteBalanceDetail: {
      ...siteBalanceDetail,
      tdsPayable: tds.payable,
      tdsWithCa: tds.with_ca,
      tdsReserve: tds.reserve,
      availableBalance: roundMoney(siteBalanceDetail.siteBalance - tds.reserve),
    },
    tds,
    plotIncoming,
    landProfitDetail,
    registryPaymentDetail: registryPayments,
    partnerProfitPaid,
    runningExpense: roundMoney(runningExpense),
    expectedProfit: roundMoney(expectedProfit),
    currentProfit: roundMoney(currentProfit),
    totalRevenue: roundMoney(periodRevenue),
    totalExpense: expData.total,
    // Preserve the legacy selected-period trio. Cumulative cash performance is
    // exposed separately as currentProfit/currentProfitMargin.
    netProfit: roundMoney(periodNetProfit),
    profitMargin: roundPct(periodProfitMargin),
    currentProfitMargin: roundPct(currentProfitMargin),
    outstanding: outstanding.pending,
    cashflow: cashflow.net,
    personalLedgerCredit,
    miscIncome: miscIncome.net,
    miscIncomeDetail: miscIncome,
    imprestGiven,
    imprestDistribution,
    imprestPairs,
    registryPayments: registryPayments.total,
    registryPaymentsCount: registryPayments.count,
    registryPaymentsNew: registryPayments.newTotal,
    registryPaymentsOld: registryPayments.oldTotal,
    registryPaymentsNewCount: registryPayments.newCount,
    registryPaymentsOldCount: registryPayments.oldCount,
    registryRoTotal: registryPayments.roTotal,
    registryRoCash: registryPayments.roCash,
    registryRoBank: registryPayments.roBank,
    registryRoCount: registryPayments.roCount,
    registryRoExact: registryPayments.roExact,
    registryRoDiff: registryPayments.roDiff,
    breakdown: {
      ...expData.breakdown,
      plot_payments: { credit: revenue, debit: 0, count: 0 },
      land_deal_payments: { credit: landRevenue.credit, debit: 0, count: landRevenue.count },
      misc_income_entries: { credit: miscIncome.credit, debit: miscIncome.debit, count: miscIncome.count },
    },
    cashflowDetail: cashflow,
    outstandingDetail: outstanding,
  };
}
