import express from 'express';
import {
  createPartnerPayment, deletePartnerPayment, getPartnerPaymentSummary, listPartnerPayments,
  listPaymentPartners, updatePartnerPayment, voidPartnerPayment,
} from '../controllers/partnerPayments.controller.js';
import requireRole from '../middlewares/role.middleware.js';
import { invalidateCacheOnSuccess } from '../middlewares/cache.middleware.js';
import { transactionDateMiddleware } from '../services/transactionDate.service.js';

const router = express.Router();
const admin = requireRole('admin');
const bustProfitPayments = invalidateCacheOnSuccess(['site-profit|', 'approvals|', 'daybook|', 'cashflow|', 'banks|']);
router.get('/:id/profit-payments/summary', admin, getPartnerPaymentSummary);
router.get('/:id/profit-payments/partners', admin, listPaymentPartners);
router.get('/:id/profit-payments', admin, listPartnerPayments);
router.post('/:id/profit-payments', admin, bustProfitPayments, transactionDateMiddleware, createPartnerPayment);
router.put('/:id/profit-payments/:paymentId', admin, bustProfitPayments, transactionDateMiddleware, updatePartnerPayment);
router.delete('/:id/profit-payments/:paymentId', admin, bustProfitPayments, deletePartnerPayment);
router.post('/:id/profit-payments/:paymentId/void', admin, bustProfitPayments, voidPartnerPayment);

export default router;
