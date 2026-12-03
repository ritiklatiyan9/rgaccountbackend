import express from 'express';

import {
  listAllPending,
  listRequestHistory,
  getApprovalVoucher,
  getPendingCounts,
  approveEntry,
  rejectEntry,
  attachVoucher,
  bulkApprove,
  bulkReject,
  updateChequeStatus,
  listChequeEntries,
} from '../controllers/approval.controller.js';
import authMiddleware from '../middlewares/auth.middleware.js';
import requireRole from '../middlewares/role.middleware.js';
import requirePermission, { requireApprovalAccess } from '../middlewares/permission.middleware.js';
import { historyReadLimit, historyTransport, historyErrors } from '../middlewares/historyTransport.middleware.js';
import { cacheResponse, invalidateCacheOnSuccess } from '../middlewares/cache.middleware.js';

const cachedApprovalRead = cacheResponse({ ttlSeconds: 30, namespace: 'approvals' });
// Never serve an earlier, broader cached response after workspace access is revoked.
const approvalReadCache = (req, res, next) => req.user?.role==='sub_admin' || req.assignedApprovalsOnly ? next() : cachedApprovalRead(req, res, next);
// Approval mutations affect all modules (expenses, farmers, plots, cashflow, daybook, etc.)
const bustApprovalCache = invalidateCacheOnSuccess(['plots|', 'plots:pageData:', 'site-profit|', 'approvals|', '/approvals', '/expenses', 'expenses|', 'expenses:page:', 'imprest|', '/farmers', '/plots', '/cashflow', '/daybook', '/firms', '/registries', 'registries|', 'vendors|', 'members|', 'commissions|', 'plot-commissions|', 'cashflow|', 'firms|', 'farmers|', 'land-deals|', '/land-deals', 'misc-income|']);

export function createApprovalRouter({ authenticate = authMiddleware } = {}) {
  const router = express.Router();
  // Direct assignments are accessible without the broad expense-approval grant.
  router.use(authenticate);
  router.use(requireRole('admin', 'sub_admin'));

  router.get('/pending', requireApprovalAccess, approvalReadCache, listAllPending);
  // History has its own fresh requester/reviewer grants; no approval-decision
  // grant lookup is needed on this read-only route. The router role guard applies.
  router.get('/history', historyReadLimit, historyTransport, listRequestHistory, historyErrors);
  router.get('/counts', requireApprovalAccess, approvalReadCache, getPendingCounts);
  router.get('/:id/voucher', requireApprovalAccess, getApprovalVoucher);
  router.put('/:id/approve', requireApprovalAccess, bustApprovalCache, approveEntry);
  router.put('/:id/reject', requireApprovalAccess, bustApprovalCache, rejectEntry);
  router.post('/bulk-approve', requireApprovalAccess, bustApprovalCache, bulkApprove);
  router.post('/bulk-reject', requireApprovalAccess, bustApprovalCache, bulkReject);

  router.use(requirePermission('expense_approval', 'read'));
  router.get('/cheques', approvalReadCache, listChequeEntries);
  router.put('/:id/voucher', bustApprovalCache, attachVoucher);
  router.patch('/cheque-status', requirePermission('expense_approval', 'update'), bustApprovalCache, updateChequeStatus);
  return router;
}

export default createApprovalRouter();
