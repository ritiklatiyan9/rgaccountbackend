import pool from '../config/db.js';
import { getProfitKpis } from '../graphql/services/kpi.service.js';
import { dashboardComponentAllowed, loadDashboardPermissions } from '../services/dashboardPermissions.service.js';
import { getPostedPartnerProfitPayments } from '../services/partnerPayments.service.js';
import { landShareRows, siteShareRows } from '../services/partnerShares.service.js';
import { validPlanDate } from '../services/pendingPlotPayments.service.js';
import asyncHandler from '../utils/asyncHandler.js';

export const requireDashboardProfitSite = asyncHandler(async (req, res, next) => {
  const id = Number(req.params.id);
  if (!/^\d+$/.test(req.params.id) || !Number.isInteger(id) || id <= 0 || id > 2147483647) {
    return res.status(400).json({ message: 'A valid site is required.' });
  }
  const { id: userId, role, organization_id: organizationId } = req.user;
  const { rows: [site] } = await pool.query(`
    SELECT to_jsonb(s)->>'include_in_overall' IS DISTINCT FROM 'false' AS finance_visible
      FROM sites s
     WHERE s.id = $1 AND ($2::boolean OR s.organization_id = $3)
       AND ($4::int IS NULL OR EXISTS (
         SELECT 1 FROM user_sites us WHERE us.user_id = $4 AND us.site_id = s.id
       ))`, [id, role === 'super_admin', organizationId, role === 'sub_admin' ? userId : null]);
  if (!site?.finance_visible) return res.status(403).json({ message: 'Dashboard finance is unavailable for this site.' });
  req.dashboardProfitSiteId = id;
  return next();
});

const publicShare = ({ member_id, full_name, share_pct }) => ({ member_id, full_name, share_pct });

export const getDashboardProfitShares = asyncHandler(async (req, res) => {
  const { dashboardProfitSiteId: siteId, query: { end, exclude_old_plots } } = req;
  if (!validPlanDate(end)) return res.status(400).json({ message: 'A valid cutoff date is required.' });

  const permissions = await loadDashboardPermissions(req);
  const showExpected = dashboardComponentAllowed(req.user, permissions, 'kpi_totalIncoming');
  const showCurrent = dashboardComponentAllowed(req.user, permissions, 'kpi_profit');
  const amounts = ({ expectedProfit, currentProfit }) => ({
    ...(showExpected && { expectedProfit }),
    ...(showCurrent && { currentProfit }),
  });
  const [shares, profit] = await Promise.all([
    siteShareRows(siteId),
    showExpected || showCurrent
      ? getProfitKpis(siteId, end, exclude_old_plots === 'true', { includeSiteBalance: false })
      : null,
  ]);
  const result = { siteId, shares: shares.map(publicShare), showExpected, showCurrent };
  if (profit) {
    const splits = await landShareRows(profit.lands.map(({ farmer_id }) => farmer_id));
    result.profit = { ...amounts(profit), plot: amounts(profit.plot) };
    result.lands = profit.lands.map(land => ({
      farmer_id: land.farmer_id,
      name: land.name,
      ...amounts(land),
      shares: splits.filter(split => split.farmer_id === land.farmer_id).map(publicShare),
    }));
  }
  res.json(result);
});

export const getDashboardProfitPayments = asyncHandler(async (req, res) => {
  const { dashboardProfitSiteId: siteId, query: { end } } = req;
  if (!validPlanDate(end)) return res.status(400).json({ message: 'A valid cutoff date is required.' });
  res.json({ entries: await getPostedPartnerProfitPayments(siteId, end) });
});
