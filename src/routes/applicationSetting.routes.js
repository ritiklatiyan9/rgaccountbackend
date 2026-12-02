import express from 'express';
import authMiddleware from '../middlewares/auth.middleware.js';
import requireRole from '../middlewares/role.middleware.js';
import {
  getFeatures,
  updatePlotRegistryWorkflow,
  getSidebarOrder,
  updateSidebarOrder,
  getSmsReminderSettings,
  updateSmsReminderSettings,
  getReceiptDesign,
  updateReceiptDesign,
  deleteSiteReceiptDesign,
  updateFeature,
  getPaymentNotificationSettings,
  updatePaymentNotificationSettings,
  getProjectPaymentSettings,
  updateProjectPaymentSettings,
  getTdsWorkflowSettings,
  updateTdsWorkflowSettings,
} from '../controllers/applicationSetting.controller.js';
import { invalidateCacheOnSuccess } from '../middlewares/cache.middleware.js';
import { getWalletManagement, updateWalletManagement } from '../controllers/walletManagement.controller.js';
import { getExpenseManagement, updateExpenseManagement } from '../controllers/expenseManagement.controller.js';
import { getCaWorkflow, updateCaWorkflow, getExcelUploadAccess, getExcelImportCatalog } from '../controllers/caWorkflow.controller.js';
import receiptSignatureRouter from './receiptSignature.routes.js';
import asyncHandler from '../utils/asyncHandler.js';
import { readNayaWebsitePaymentSettings, saveNayaWebsitePaymentSettings } from '../services/nayaWebsitePaymentAmount.service.js';

const router = express.Router();
const bustRegistryCache = invalidateCacheOnSuccess(['registries|']);

router.use('/receipt-signature', receiptSignatureRouter);

router.get('/ca-workflow/access', authMiddleware, getExcelUploadAccess);
router.get('/ca-workflow/imports', authMiddleware, getExcelImportCatalog);
router.get('/ca-workflow', authMiddleware, requireRole('admin'), getCaWorkflow);
router.put('/ca-workflow/:userId', authMiddleware, requireRole('admin'), updateCaWorkflow);

router.get('/wallet-management', authMiddleware, requireRole('admin'), getWalletManagement);
router.put('/wallet-management/:userId', authMiddleware, requireRole('admin'), invalidateCacheOnSuccess(['permissions|']), updateWalletManagement);
router.get('/expense-management', authMiddleware, requireRole('admin'), getExpenseManagement);
router.put('/expense-management/:userId', authMiddleware, requireRole('admin'), invalidateCacheOnSuccess(['permissions|', 'expenses|', 'expenses:page:', 'expenses-meta|']), updateExpenseManagement);

// Every authenticated user may read flags for an assigned site because feature
// consumers (such as Plot Registry) need them. Only admins may change them.
router.get('/features', authMiddleware, getFeatures);
router.get('/tds-workflow', authMiddleware, getTdsWorkflowSettings);
router.put('/tds-workflow', authMiddleware, requireRole('admin'), updateTdsWorkflowSettings);
router.get('/project-payments', authMiddleware, getProjectPaymentSettings);
router.put('/project-payments', authMiddleware, requireRole('admin'), updateProjectPaymentSettings);
router.get('/website-payment-amount', authMiddleware, requireRole('super_admin'), asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await readNayaWebsitePaymentSettings(req.user));
}));
router.put('/website-payment-amount', authMiddleware, requireRole('super_admin'), asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(await saveNayaWebsitePaymentSettings(req.user, req.body?.amountPaise));
}));
// One endpoint for every control-panel switch (validated against FEATURE_KEYS).
router.put('/features', authMiddleware, requireRole('admin'), bustRegistryCache, updateFeature);

router.put(
  '/features/plot-registry-workflow-unlocked',
  authMiddleware,
  requireRole('admin'),
  bustRegistryCache,
  updatePlotRegistryWorkflow
);

// Sidebar order is one shared navigation: every signed-in user both reads AND
// writes it, and a write applies to the whole organisation. Deliberately not
// role-gated — the team wanted anyone to be able to tidy the nav for everyone.
// The payload is still strictly validated in the controller, and
// application_settings records updated_by so a change is always attributable.
router.get('/sidebar-order', authMiddleware, getSidebarOrder);
router.put('/sidebar-order', authMiddleware, updateSidebarOrder);

// Payment-reminder SMS config — admin only, per site.
router.get('/sms-reminders', authMiddleware, requireRole('admin'), getSmsReminderSettings);
router.put('/sms-reminders', authMiddleware, requireRole('admin'), updateSmsReminderSettings);

// Approval-time receipt notifications for installment-plan plots — admin only,
// per site, with independent switches and copy for each payment mode.
router.get('/payment-notifications', authMiddleware, requireRole('admin'), getPaymentNotificationSettings);
router.put('/payment-notifications', authMiddleware, requireRole('admin'), updatePaymentNotificationSettings);

// Receipt rendering is shared by every transaction module, so every assigned
// user can read the active site design. Organisation-level edits remain admin-only.
router.get('/receipt-design', authMiddleware, getReceiptDesign);
router.put('/receipt-design', authMiddleware, requireRole('admin'), updateReceiptDesign);
router.delete('/receipt-design', authMiddleware, requireRole('admin'), deleteSiteReceiptDesign);

export default router;
