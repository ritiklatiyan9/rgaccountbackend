import { getCommissionReceivers, getCommissionAllocations } from '../controllers/plotCommissionV2.controller.js';
import { transactionDateMiddleware } from '../services/transactionDate.service.js';
import express from 'express';
import { createPoolMoneyRouter } from './poolMoney.routes.js';
import { createAgreementSettingsRouter } from './agreementSettings.routes.js';
import { createAgreementPrintsRouter } from './agreementPrints.routes.js';
import { createShopSaleTransferRouter } from './shopSaleTransfer.routes.js';
const router = express.Router();

import {
  createPlot, listPlots, searchPlots, getPlot, updatePlot, deletePlot, linkPlotBuyer, cancelBooking, rebookPlot,
  createPayment, listPayments, getPayment, updatePayment, deletePayment,
  getAutocomplete, getPlotNocRegistry, createPlotNocRegistry, listBookingClients, listPlotKycMembers,
} from '../controllers/plot.controller.js';
import {
  updateInstallmentSettings, listInstallments, createInstallments, replaceInstallments,
  updateInstallment, deleteInstallment,
  recordInstallmentPayment, listInstallmentPayments,
  paymentManagementList, paymentReminders, paymentAnalytics,
  sendPaymentReminderSms, paymentReminderSmsLog,
  installmentOverduePolicy,
} from '../controllers/installment.controller.js';
import authMiddleware from '../middlewares/auth.middleware.js';
import { pendingPlotPayments, createPercentagePaymentPlan, setFullPaymentDue } from '../controllers/pendingPlotPayments.controller.js';
import { projectPaymentReport } from '../controllers/projectPaymentReport.controller.js';
import requireRole from '../middlewares/role.middleware.js';
import requirePermission from '../middlewares/permission.middleware.js';
import requirePlotSiteAccess from '../middlewares/plotSiteAccess.middleware.js';
import { transferPlotMoney } from '../controllers/plotMoneyTransfer.controller.js';
import { cacheResponse, invalidateCacheOnSuccess } from '../middlewares/cache.middleware.js';

// Pool Money uses the shared booking sources and its own guarded routes.
router.use(createPoolMoneyRouter());
router.use('/agreement-settings', createAgreementSettingsRouter());
router.use('/agreement-prints', createAgreementPrintsRouter());
router.use(createShopSaleTransferRouter());

// All plot routes require auth
router.use(authMiddleware);

const plotReadCache = cacheResponse({ ttlSeconds: 45, namespace: 'plots' });
// Autocomplete (members + plot-payment fields like buyer_name/payment_from)
// rarely changes; long-TTL meta cache that survives plot/payment writes.
const plotMetaCache = cacheResponse({ ttlSeconds: 300, namespace: 'plots-meta' });
// Anchored prefix so 'plots-meta|...' isn't busted by writes.
const bustPlotCache = invalidateCacheOnSuccess(['approvals|', '/approvals', 'plots|', 'plots:pageData:', 'plot-commissions|', 'plot-commissions-plots|', 'members|', '/daybook', 'registries|', 'registries-meta|']);

const accessByQuerySite = requirePlotSiteAccess({ entity: 'site', source: 'query', key: 'site_id' });
const accessByBodySite = requirePlotSiteAccess({ entity: 'site', source: 'body', key: 'site_id' });
const accessByParamPlot = requirePlotSiteAccess({ entity: 'plot', source: 'params', key: 'id' });
const accessByQueryPlot = requirePlotSiteAccess({ entity: 'plot', source: 'query', key: 'plot_id' });
const accessByBodyPlot = requirePlotSiteAccess({ entity: 'plot', source: 'body', key: 'plot_id' });
const accessByParamPayment = requirePlotSiteAccess({ entity: 'payment', source: 'params', key: 'id' });
const accessByParamInstallment = requirePlotSiteAccess({ entity: 'installment', source: 'params', key: 'instId' });
const requireBookingPermission = (req, res, next) => req.body.booking_client_id !== undefined
  ? requirePermission('plot_payments', 'update')(req, res, next)
  : next();

// ── Plot endpoints ──
router.get('/booking-receivers', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, getCommissionReceivers);
router.get('/:id/booking-allocations', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByParamPlot, (req, res, next) => { res.set('Cache-Control', 'no-store'); req.query.plot_id = req.params.id; next(); }, getCommissionAllocations);
router.get('/:id/cancellation-preview',requireRole('admin','sub_admin'),requirePermission('plot_payments','update'),accessByParamPlot,(req,res,next)=>{res.set('Cache-Control','no-store');req.query.plot_id=req.params.id;req.includeSettlementBalances=true;next();},getCommissionAllocations);
router.post('/:id/cancel-booking', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamPlot, bustPlotCache, cancelBooking);
router.post('/:id/rebook', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), requirePermission('plot_payments', 'update'), accessByParamPlot, bustPlotCache, rebookPlot);
router.get('/booking-clients', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, listBookingClients);
router.get('/kyc-members', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, listPlotKycMembers);
router.get('/', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, plotReadCache, listPlots);                                        // ?site_id=X
router.get('/search', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, plotReadCache, searchPlots);                                 // ?site_id=X&q=A67
router.get('/autocomplete', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, plotMetaCache, getAutocomplete);                      // ?site_id=X
router.get('/payment-management', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, plotReadCache, paymentManagementList);           // ?site_id=X
router.get('/installment-overdue-policy', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, installmentOverduePolicy);
router.get('/pending-payments', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, pendingPlotPayments);
router.get('/reports', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, projectPaymentReport);
router.get('/payment-reminders', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, plotReadCache, paymentReminders);                  // ?site_id=X&page=1&limit=10
router.get('/payment-analytics', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, plotReadCache, paymentAnalytics);                   // ?site_id=X&mode=...
// SMS reminders — must stay above '/:id' so they aren't swallowed by the param route.
router.get('/payment-reminders/sms-log', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQuerySite, paymentReminderSmsLog);                     // ?site_id=X
router.post('/payment-reminders/sms', requireRole('admin'), requirePermission('plot_payments', 'write'), accessByBodySite, sendPaymentReminderSms);                                    // manual send
// NOC is prepared from the Plot Payments workspace, while its legal record
// remains attached to the linked registry.
router.get('/:id/registry-noc', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByParamPlot, getPlotNocRegistry);
router.post('/:id/noc-workspace', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), accessByParamPlot, bustPlotCache, createPlotNocRegistry);
router.get('/:id', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByParamPlot, plotReadCache, getPlot);
router.post('/', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), accessByBodySite, bustPlotCache, createPlot);
router.put('/:id', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamPlot, bustPlotCache, updatePlot);
router.put('/:id/kyc-member', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamPlot, bustPlotCache, linkPlotBuyer);
router.delete('/:id', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'delete'), accessByParamPlot, bustPlotCache, deletePlot);

// ── Payment endpoints ──
router.post('/payments/:id/transfer-money', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), accessByParamPayment, bustPlotCache, transferPlotMoney);
router.get('/payments/list', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByQueryPlot, plotReadCache, listPayments);                        // ?plot_id=X
router.get('/payments/:id', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByParamPayment, plotReadCache, getPayment);
router.post('/payments', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), requireBookingPermission, accessByBodyPlot, bustPlotCache, transactionDateMiddleware, createPayment);
router.put('/payments/:id', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamPayment, bustPlotCache, transactionDateMiddleware, updatePayment);
router.delete('/payments/:id', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'delete'), accessByParamPayment, bustPlotCache, deletePayment);

// ── Installment management endpoints ──
router.get('/:id/installments', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByParamPlot, plotReadCache, listInstallments);
router.post('/:id/installments', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), accessByParamPlot, bustPlotCache, createInstallments);
router.put('/:id/installments', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamPlot, bustPlotCache, replaceInstallments);
router.put('/:id/full-payment', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamPlot, bustPlotCache, setFullPaymentDue);
router.post('/:id/payment-plan', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), accessByParamPlot, bustPlotCache, createPercentagePaymentPlan);
router.put('/installments/:instId', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamInstallment, bustPlotCache, updateInstallment);
router.delete('/installments/:instId', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'delete'), accessByParamInstallment, bustPlotCache, deleteInstallment);
router.put('/:id/installment-settings', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'update'), accessByParamPlot, bustPlotCache, updateInstallmentSettings);
router.post('/:id/installment-payment', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'write'), accessByParamPlot, bustPlotCache, transactionDateMiddleware, recordInstallmentPayment);
router.get('/:id/installment-payments', requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), accessByParamPlot, plotReadCache, listInstallmentPayments);

export default router;
