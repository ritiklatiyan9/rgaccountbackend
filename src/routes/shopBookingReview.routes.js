import express from 'express';
import { clearCacheByPrefixes } from '../config/cache.js';
import { emitToOrganization, emitToUser } from '../config/socket.js';
import authMiddleware from '../middlewares/auth.middleware.js';
import requireRole from '../middlewares/role.middleware.js';
import { approveShopBooking, listShopBookingReviews } from '../services/shopBookingReview.service.js';
import asyncHandler from '../utils/asyncHandler.js';

export function createShopBookingReviewRouter({ authenticate = authMiddleware } = {}) {
  const router = express.Router();
  router.use(authenticate, requireRole('admin'));

  router.get('/', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ requests: await listShopBookingReviews(req.user) });
  }));

  router.put('/:id/approve', asyncHandler(async (req, res) => {
    const booking = await approveShopBooking({ requestId: req.params.id, actor: req.user });
    if (!booking.replayed) {
      await clearCacheByPrefixes(['plots|', 'plots:pageData:', 'plot-commissions|', 'members|', 'imprest|',
        '/daybook', 'cashflow|', 'balance-sheet|', 'site-profit|', 'dashboard:', 'management-analytics|', 'reports|']).catch(() => {});
      emitToUser(req.user.id, 'naya_shop_booking:changed');
      emitToOrganization(req.user.organization_id, 'data:changed');
    }
    res.json({ booking });
  }));
  return router;
}

export default createShopBookingReviewRouter();
