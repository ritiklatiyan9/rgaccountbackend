import express from 'express';
import authMiddleware from '../middlewares/auth.middleware.js';
import requireRole from '../middlewares/role.middleware.js';
import requirePermission from '../middlewares/permission.middleware.js';
import { requireDashboardComponent } from '../middlewares/dashboardComponent.middleware.js';
import { getDashboardProfitPayments, getDashboardProfitShares, requireDashboardProfitSite } from '../controllers/dashboardProfit.controller.js';
import { getPartnerPaymentSummary } from '../controllers/partnerPayments.controller.js';

export function createDashboardProfitRouter({ authenticate = authMiddleware } = {}) {
  const router = express.Router();
  router.use(authenticate, requireRole('admin', 'sub_admin'), requirePermission('dashboard', 'read'),
    (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const canReadShares = requireDashboardComponent('profit_shares');
  const canReadPayments = requireDashboardComponent('kpi_partnerProfitPaid');
  router.get('/sites/:id/profit-shares', canReadShares, requireDashboardProfitSite, getDashboardProfitShares);
  router.get('/sites/:id/profit-payments/summary', canReadPayments, requireDashboardProfitSite, getPartnerPaymentSummary);
  router.get('/sites/:id/profit-payments', canReadPayments, requireDashboardProfitSite, getDashboardProfitPayments);
  return router;
}

export default createDashboardProfitRouter();
