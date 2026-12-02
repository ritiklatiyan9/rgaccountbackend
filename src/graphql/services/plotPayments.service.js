import { PLOT_CO_APPLICANTS_JOIN, PLOT_CO_APPLICANTS_SELECT } from '../../services/plotCoApplicants.service.js';
import { attachModuleChequeDates } from '../../services/chequeDates.service.js';
import { poolReturnReceiptSql } from '../../services/poolMoney.service.js';
import { allocateInstallmentPayments } from '../../services/installmentAllocation.service.js';
import { hasRelations } from '../../utils/schemaProbe.js';
/**
 * Plot Payments GraphQL Service
 * Optimized SQL queries replacing multiple REST endpoints with single GraphQL calls.
 */
import pool from '../../config/db.js';
import { PLOT_BUYER_MEMBER_JOIN, PLOT_BUYER_KYC_JOIN, PLOT_BUYER_KYC_STATUS } from '../../services/plotMemberLinks.service.js';

const PP_POSTS = `financial_transaction_posts('credit', pp.status, pp.payment_type, pp.cheque_status)`;
const PIP_POSTS = `financial_transaction_posts('credit', pip.status, pip.payment_mode, pip.cheque_status)`;

/**
 * Fetch all plots for a site with payment aggregates in a SINGLE query
 * using LEFT JOIN + GROUP BY instead of 6 correlated subqueries per row.
 */
export async function getPlotsWithTotals(siteId, creatorId = null, { includeInstallments = false } = {}) {
  // Per-plot RECEIVED = plot_payments + plot_installment_payments (both across
  // every payment mode). Two LATERAL joins keep the query readable; the final
  // `total_received`, `received_bank` and `received_cash` are the sum of each
  // leg. Bounced / returned cheques are excluded on both sources.
  const query = `
    SELECT
      p.*,
      EXISTS (SELECT 1 FROM plot_registries pr
        WHERE pr.site_id = p.site_id AND (pr.plot_id = p.id
          OR (pr.plot_id IS NULL AND UPPER(pr.plot_no) = UPPER(p.plot_no)
            AND UPPER(COALESCE(p.plot_tag, '')) <> 'OLD'))) AS has_registry,
      COALESCE(registry_bank.amount, 0) AS registry_bank_received,
      plot_buyer.id AS buyer_member_id,
      ${PLOT_BUYER_KYC_STATUS} AS buyer_kyc_status,
        ${PLOT_CO_APPLICANTS_SELECT},
      -- booking_date is a DATE column → pg hands it back as a JS Date, which the
      -- GraphQLString field then serializes as epoch-millis (unparseable on the
      -- client). Emit a stable 'YYYY-MM-DD' string instead. The duplicate column
      -- name intentionally overrides the one from p.* (last column wins in pg).
      to_char(p.booking_date, 'YYYY-MM-DD') AS booking_date,
      COALESCE(pp_agg.total_received, 0) + COALESCE(ip_agg.total_received, 0)
        AS total_received,
      COALESCE(pp_agg.received_bank, 0)  + COALESCE(ip_agg.received_bank, 0)
        AS received_bank,
      COALESCE(pp_agg.received_cash, 0)  + COALESCE(ip_agg.received_cash, 0)
        AS received_cash,
      COALESCE(pp_agg.payment_count, 0)::int + COALESCE(ip_agg.payment_count, 0)::int
        AS payment_count,
      ${includeInstallments ? `COALESCE(pp_agg.total_received, 0) AS generic_paid,
      schedule.installments AS installment_schedule,` : ''}
      COALESCE(pp_agg.payment_buyer_names, '')  AS payment_buyer_names,
      COALESCE(pp_agg.payment_booked_bys, '')   AS payment_booked_bys
    FROM plots p
    LEFT JOIN LATERAL (
      SELECT SUM(prp.amount) AS amount
      FROM plot_registries pr
      JOIN plot_registry_payments prp ON prp.registry_id = pr.id
      LEFT JOIN plot_payments linked ON linked.id = prp.source_plot_payment_id
      WHERE pr.site_id = p.site_id AND (pr.plot_id = p.id
        OR (pr.plot_id IS NULL AND UPPER(pr.plot_no) = UPPER(p.plot_no)
          AND UPPER(COALESCE(p.plot_tag, '')) <> 'OLD'))
        AND ($2::text IS NULL OR prp.created_by = ANY(string_to_array($2::text, ',')::int[]))
        AND ((prp.source_plot_payment_id IS NULL
          AND ledger_bucket(prp.payment_mode) = 'bank'
          AND financial_transaction_posts('credit', prp.status, prp.payment_mode, prp.cheque_status))
        OR (linked.plot_id = p.id
          AND ledger_bucket(linked.payment_type) = 'bank'
          AND financial_transaction_posts('credit', linked.status, linked.payment_type, linked.cheque_status)))
    ) registry_bank ON true
    LEFT JOIN LATERAL (
      SELECT
        SUM(pp.amount) FILTER (WHERE ${PP_POSTS})
          AS total_received,
        SUM(pp.amount) FILTER (WHERE pp.payment_type IN ('BANK', 'CHEQUE') AND ${PP_POSTS})
          AS received_bank,
        SUM(pp.amount) FILTER (WHERE pp.payment_type = 'CASH' AND ${PP_POSTS})
          AS received_cash,
        COUNT(*) FILTER (WHERE ${PP_POSTS})::int AS payment_count,
        string_agg(DISTINCT pp.buyer_name, ', ') FILTER (WHERE pp.buyer_name IS NOT NULL AND pp.buyer_name != '')
          AS payment_buyer_names,
        string_agg(DISTINCT pp.booked_by, ', ') FILTER (WHERE pp.booked_by IS NOT NULL AND pp.booked_by != '')
          AS payment_booked_bys
      FROM plot_payments pp
      WHERE pp.plot_id = p.id
        AND ($2::text IS NULL OR pp.created_by = ANY(string_to_array($2::text, ',')::int[]))
    ) pp_agg ON true
    LEFT JOIN LATERAL (
      SELECT
        SUM(pip.amount) FILTER (WHERE ${PIP_POSTS})
          AS total_received,
        SUM(pip.amount) FILTER (WHERE UPPER(COALESCE(pip.payment_mode, '')) IN ('BANK', 'CHEQUE', 'UPI', 'NEFT', 'RTGS', 'IMPS', 'TRANSFER') AND ${PIP_POSTS})
          AS received_bank,
        SUM(pip.amount) FILTER (WHERE UPPER(COALESCE(pip.payment_mode, 'CASH')) = 'CASH' AND ${PIP_POSTS})
          AS received_cash,
        COUNT(*) FILTER (WHERE ${PIP_POSTS})::int AS payment_count
      FROM plot_installment_payments pip
      WHERE pip.plot_id = p.id
        AND ($2::text IS NULL OR pip.created_by = ANY(string_to_array($2::text, ',')::int[]))
    ) ip_agg ON true
    ${includeInstallments ? `LEFT JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(inst) ORDER BY inst.sort_order, inst.due_date, inst.id) AS installments
      FROM (
        SELECT pi.id, pi.amount, pi.sort_order, pi.due_date,
          (SELECT SUM(pip.amount)
           FROM plot_installment_payments pip
           WHERE pip.installment_id = pi.id AND pip.plot_id = p.id
             AND ($2::text IS NULL OR pip.created_by = ANY(string_to_array($2::text, ',')::int[]))
             AND ${PIP_POSTS}) AS direct_paid
        FROM plot_installments pi
        WHERE pi.plot_id = p.id
        ORDER BY pi.sort_order, pi.due_date, pi.id
        LIMIT 4
      ) inst
    ) schedule ON true` : ''}
    ${PLOT_BUYER_MEMBER_JOIN}
    ${PLOT_BUYER_KYC_JOIN}
      ${PLOT_CO_APPLICANTS_JOIN}
    WHERE p.site_id = $1
    ORDER BY p.plot_no ASC
  `;
  const { rows } = await pool.query(query, [siteId, creatorId]);
  if (!includeInstallments) return rows;
  return rows.map(({ installment_schedule: schedule, generic_paid: genericPaid, ...plot }) => {
    const installments = schedule ?? [];
    const directPaidByInstallment = new Map(installments.map(inst => [inst.id, inst.direct_paid]));
    const allocation = allocateInstallmentPayments(installments, { genericPaid, directPaidByInstallment });
    return {
      ...plot,
      installment_summary: allocation.installments.map(({ amount, paid_amount }) => ({ amount, paid_amount })),
    };
  });
}

/**
 * Fetch autocomplete data for a site in a SINGLE query using UNION ALL
 * instead of 6+ separate queries.
 */
export async function getPlotAutocomplete(siteId, creatorId = null) {
  const query = `
    SELECT 'buyerName' AS type, p.buyer_name AS val
    FROM plots p
    WHERE p.site_id = $1 AND p.buyer_name IS NOT NULL AND p.buyer_name != ''
    GROUP BY p.buyer_name
    ORDER BY val ASC
  `;
  const paymentQuery = `
    SELECT type, val FROM (
      SELECT 'paymentFrom' AS type, payment_from AS val
      FROM plot_payments WHERE site_id = $1 AND ($2::int IS NULL OR created_by = $2::int) AND payment_from IS NOT NULL AND payment_from != ''
      UNION
      SELECT 'bankDetail' AS type, bank_details AS val
      FROM plot_payments WHERE site_id = $1 AND ($2::int IS NULL OR created_by = $2::int) AND bank_details IS NOT NULL AND bank_details != ''
      UNION
      SELECT 'narration' AS type, narration AS val
      FROM plot_payments WHERE site_id = $1 AND ($2::int IS NULL OR created_by = $2::int) AND narration IS NOT NULL AND narration != ''
      UNION
      SELECT 'receivedBy' AS type, received_by AS val
      FROM plot_payments WHERE site_id = $1 AND ($2::int IS NULL OR created_by = $2::int) AND received_by IS NOT NULL AND received_by != ''
      UNION
      SELECT 'bookedBy' AS type, booked_by AS val
      FROM plot_payments WHERE site_id = $1 AND ($2::int IS NULL OR created_by = $2::int) AND booked_by IS NOT NULL AND booked_by != ''
    ) sub
    ORDER BY type, val
  `;
  const memberQuery = `
    SELECT id, full_name, phone, team, member_type
    FROM members
    WHERE site_id = $1 AND full_name IS NOT NULL AND full_name != ''
    ORDER BY full_name ASC
  `;

  const [buyerRes, paymentRes, memberRes] = await Promise.all([
    pool.query(query, [siteId]),
    pool.query(paymentQuery, [siteId, creatorId]),
    pool.query(memberQuery, [siteId]),
  ]);

  const autocomplete = {
    buyerNames: [],
    paymentFroms: [],
    bankDetails: [],
    narrations: [],
    receivedBys: [],
    bookedBys: [],
    members: [],
  };

  // Buyer names from plots
  for (const row of buyerRes.rows) {
    autocomplete.buyerNames.push(row.val);
  }

  // Payment autocomplete values grouped by type
  for (const row of paymentRes.rows) {
    switch (row.type) {
      case 'paymentFrom': autocomplete.paymentFroms.push(row.val); break;
      case 'bankDetail':  autocomplete.bankDetails.push(row.val); break;
      case 'narration':   autocomplete.narrations.push(row.val); break;
      case 'receivedBy':  autocomplete.receivedBys.push(row.val); break;
      case 'bookedBy':    autocomplete.bookedBys.push(row.val); break;
    }
  }

  // Members
  autocomplete.members = memberRes.rows.map(r => ({
    id: r.id,
    name: r.full_name,
    phone: r.phone || '',
    team: r.team || '',
    memberType: r.member_type || '',
  }));

  return autocomplete;
}

/**
 * Fetch plot payments page data in a single call (plots + autocomplete).
 * This replaces the two parallel REST calls in the frontend.
 */
export async function getPlotPageData(siteId, creatorId = null) {
  // Run free-to-sale check in parallel with data fetching
  const checkFreeToSaleQuery = `
    SELECT p.id, p.status, p.grace_period_days, p.free_to_sale_days
    FROM plots p
    WHERE p.site_id = $1
      AND p.installments_enabled = true
      AND p.free_to_sale_days > 0
      AND p.status NOT IN ('UNDER CANCELLATION', 'CANCELLED', 'RESALE', 'TRANSFERRED', 'COMPANY')
  `;

  const [plots, autocomplete] = await Promise.all([
    getPlotsWithTotals(siteId, creatorId, { includeInstallments: true }),
    getPlotAutocomplete(siteId, creatorId),
  ]);

  return { plots, autocomplete };
}

/**
 * Fetch payments for a selected plot with breakdowns — replaces 3 REST calls.
 */
export async function getPlotPaymentDetail(plotId, siteId, creatorId = null) {
  const poolTables = await hasRelations(['pool_money_receipts', 'pool_money_events']);
  const returnReceipt = [...poolTables.values()].every(Boolean) ? poolReturnReceiptSql : 'NULL::integer';
  const paymentsQuery = `
    SELECT pp.*, 'payment' AS source, u.name AS created_by_name, ${returnReceipt} AS pool_return_receipt_id
    FROM plot_payments pp
    JOIN plots authorized_plot
      ON authorized_plot.id = pp.plot_id
     AND authorized_plot.site_id = $2
    LEFT JOIN users u ON u.id = pp.created_by
    WHERE pp.plot_id = $1
      AND ($3::int IS NULL OR pp.created_by = $3::int)
    ORDER BY pp.date ASC, pp.created_at ASC
  `;

  const plotQuery = `
    SELECT p.*,
      -- See getPlotsWithTotals: stable date string so GraphQLString doesn't emit epoch-millis.
      to_char(p.booking_date, 'YYYY-MM-DD') AS booking_date,
      COALESCE(pp_agg.total_received, 0) + COALESCE(ip_agg.total_received, 0)
        AS total_received,
      COALESCE(pp_agg.received_bank, 0)  + COALESCE(ip_agg.received_bank, 0)
        AS received_bank,
      COALESCE(pp_agg.received_cash, 0)  + COALESCE(ip_agg.received_cash, 0)
        AS received_cash,
      COALESCE(pp_agg.payment_count, 0)::int + COALESCE(ip_agg.payment_count, 0)::int
        AS payment_count
    FROM plots p
    LEFT JOIN LATERAL (
      SELECT
        SUM(pp.amount) FILTER (WHERE ${PP_POSTS})
          AS total_received,
        SUM(pp.amount) FILTER (WHERE pp.payment_type IN ('BANK', 'CHEQUE') AND ${PP_POSTS})
          AS received_bank,
        SUM(pp.amount) FILTER (WHERE pp.payment_type = 'CASH' AND ${PP_POSTS})
          AS received_cash,
        COUNT(*) FILTER (WHERE ${PP_POSTS})::int AS payment_count
      FROM plot_payments pp
      WHERE pp.plot_id = p.id
        AND ($3::int IS NULL OR pp.created_by = $3::int)
    ) pp_agg ON true
    LEFT JOIN LATERAL (
      SELECT
        SUM(pip.amount) FILTER (WHERE ${PIP_POSTS})
          AS total_received,
        SUM(pip.amount) FILTER (WHERE UPPER(COALESCE(pip.payment_mode, '')) IN ('BANK', 'CHEQUE', 'UPI', 'NEFT', 'RTGS', 'IMPS', 'TRANSFER') AND ${PIP_POSTS})
          AS received_bank,
        SUM(pip.amount) FILTER (WHERE UPPER(COALESCE(pip.payment_mode, 'CASH')) = 'CASH' AND ${PIP_POSTS})
          AS received_cash,
        COUNT(*) FILTER (WHERE ${PIP_POSTS})::int AS payment_count
      FROM plot_installment_payments pip
      WHERE pip.plot_id = p.id
        AND ($3::int IS NULL OR pip.created_by = $3::int)
    ) ip_agg ON true
    WHERE p.id = $1
      AND p.site_id = $2
  `;

  const fromBreakdownQuery = `
    SELECT
      COALESCE(NULLIF(pp.payment_from, ''), 'OTHER') AS payment_from,
      COUNT(*)::int AS entries,
      COALESCE(SUM(pp.amount), 0) AS total_amount
    FROM plot_payments pp
    JOIN plots authorized_plot
      ON authorized_plot.id = pp.plot_id
     AND authorized_plot.site_id = $2
    WHERE pp.plot_id = $1
      AND ($3::int IS NULL OR pp.created_by = $3::int)
      AND ${PP_POSTS}
    GROUP BY COALESCE(NULLIF(pp.payment_from, ''), 'OTHER')
    ORDER BY total_amount DESC
  `;

  const receivedByBreakdownQuery = `
    SELECT
      COALESCE(NULLIF(pp.received_by, ''), 'UNKNOWN') AS received_by,
      COUNT(*)::int AS entries,
      COALESCE(SUM(pp.amount), 0) AS total_amount
    FROM plot_payments pp
    JOIN plots authorized_plot
      ON authorized_plot.id = pp.plot_id
     AND authorized_plot.site_id = $2
    WHERE pp.plot_id = $1
      AND ($3::int IS NULL OR pp.created_by = $3::int)
      AND ${PP_POSTS}
    GROUP BY COALESCE(NULLIF(pp.received_by, ''), 'UNKNOWN')
    ORDER BY total_amount DESC
  `;

  const installmentsQuery = `
    SELECT pi.*,
      COALESCE(
        (SELECT SUM(pip.amount) FROM plot_installment_payments pip
          WHERE pip.installment_id = pi.id
            AND ($3::int IS NULL OR pip.created_by = $3::int)
            AND ${PIP_POSTS}),
        0
      ) AS paid_amount
    FROM plot_installments pi
    JOIN plots authorized_plot
      ON authorized_plot.id = pi.plot_id
     AND authorized_plot.site_id = $2
    WHERE pi.plot_id = $1
    ORDER BY pi.sort_order ASC, pi.due_date ASC
  `;

  const [paymentsRes, plotRes, fromRes, recByRes, instRes] = await Promise.all([
    pool.query(paymentsQuery, [plotId, siteId, creatorId]),
    pool.query(plotQuery, [plotId, siteId, creatorId]),
    pool.query(fromBreakdownQuery, [plotId, siteId, creatorId]),
    pool.query(receivedByBreakdownQuery, [plotId, siteId, creatorId]),
    pool.query(installmentsQuery, [plotId, siteId, creatorId]),
  ]);

  await attachModuleChequeDates(paymentsRes.rows, pool, 'plot_payments', siteId);
  return {
    payments: paymentsRes.rows,
    plot: plotRes.rows[0] || null,
    fromBreakdown: fromRes.rows,
    receivedByBreakdown: recByRes.rows,
    installments: instRes.rows,
  };
}

/**
 * Fetch posted plot payments for the Registry "Link Payments" dropdown.
 * CASH receipts and refunds are included for explicit manual selection.
 * Checks if source_plot_payment_id column exists for mapped_registry_payment_id tracking.
 */
export async function getRegistryBankChequePayments(siteId, creatorId = null) {
  const hasColResult = await pool.query(`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'plot_registry_payments'
        AND column_name = 'source_plot_payment_id'
    ) AS exists
  `);
  const hasCol = !!hasColResult.rows?.[0]?.exists;

  const query = hasCol
    ? `
      SELECT
        pp.id, pp.plot_id, p.plot_no,
        p.buyer_name AS customer_name,
        m.phone AS customer_phone,
        pp.site_id, pp.cheque_status, pp.cheque_no, pp.date, pp.amount, pp.payment_type, pp.payment_from,
        pp.narration, pp.bank_details,
        prp.id AS mapped_registry_payment_id
      FROM plot_payments pp
      LEFT JOIN plots p ON p.id = pp.plot_id
      LEFT JOIN members m ON m.site_id = pp.site_id AND UPPER(m.full_name) = UPPER(COALESCE(p.buyer_name, ''))
      LEFT JOIN plot_registry_payments prp ON prp.source_plot_payment_id = pp.id
      WHERE pp.site_id = $1
        AND ($2::int IS NULL OR pp.created_by = $2::int)
        AND COALESCE(NULLIF(UPPER(TRIM(pp.payment_type)), ''), 'CASH') IN ('BANK', 'CHEQUE', 'CASH')
        AND pp.amount IS NOT NULL AND pp.amount <> 0
        AND ${PP_POSTS}
      ORDER BY pp.date DESC, pp.created_at DESC
    `
    : `
      SELECT
        pp.id, pp.plot_id, p.plot_no,
        p.buyer_name AS customer_name,
        m.phone AS customer_phone,
        pp.site_id, pp.cheque_status, pp.cheque_no, pp.date, pp.amount, pp.payment_type, pp.payment_from,
        pp.narration, pp.bank_details,
        NULL::INTEGER AS mapped_registry_payment_id
      FROM plot_payments pp
      LEFT JOIN plots p ON p.id = pp.plot_id
      LEFT JOIN members m ON m.site_id = pp.site_id AND UPPER(m.full_name) = UPPER(COALESCE(p.buyer_name, ''))
      WHERE pp.site_id = $1
        AND ($2::int IS NULL OR pp.created_by = $2::int)
        AND COALESCE(NULLIF(UPPER(TRIM(pp.payment_type)), ''), 'CASH') IN ('BANK', 'CHEQUE', 'CASH')
        AND pp.amount IS NOT NULL AND pp.amount <> 0
        AND ${PP_POSTS}
      ORDER BY pp.date DESC, pp.created_at DESC
    `;

  const { rows } = await pool.query(query, [siteId, creatorId]);
  await attachModuleChequeDates(rows, pool, 'plot_payments', siteId);
  return rows.map(r => ({
    ...r,
    date: r.date instanceof Date ? r.date.toISOString() : r.date,
  }));
}
