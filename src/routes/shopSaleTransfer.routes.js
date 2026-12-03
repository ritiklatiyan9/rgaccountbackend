import express from 'express';
import pool from '../config/db.js';
import authMiddleware from '../middlewares/auth.middleware.js';
import requirePermission from '../middlewares/permission.middleware.js';
import requireRole from '../middlewares/role.middleware.js';
import { createSaleTransfer, listSaleTransfers, listSaleTransferShops, updateSaleTransfer, updateSaleTransferMilestone } from '../services/shopSaleTransfer.service.js';
import asyncHandler from '../utils/asyncHandler.js';

export function createShopSaleTransferRouter({ authenticate = authMiddleware, database = pool } = {}) {
  const router = express.Router();
  const path = '/:id/sale-transfers';
  const actor = req => ({ ...req.user, name: req.authenticatedUser?.name || req.user.name || '' });
  const access = [authenticate, requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }];
  const update = requirePermission('plot_payments', 'update');

  router.get('/sale-transfers', ...access, asyncHandler(async (req, res) => {
    res.json(await listSaleTransferShops(actor(req), req.query.site_id, database));
  }));
  router.get(path, ...access, asyncHandler(async (req, res) => {
    res.json(await listSaleTransfers(actor(req), req.params.id, database));
  }));
  router.post(path, ...access, requirePermission('plot_payments', 'write'), asyncHandler(async (req, res) => {
    const transfer = await createSaleTransfer(actor(req), req.params.id, req.body, database);
    res.status(201).json({ transfer });
  }));
  router.put(`${path}/:transferId`, ...access, update, asyncHandler(async (req, res) => {
    const transfer = await updateSaleTransfer(actor(req), req.params.id, req.params.transferId, req.body, database);
    res.json({ transfer });
  }));
  router.put(`${path}/:transferId/milestones/:stage`, ...access, update, asyncHandler(async (req, res) => {
    const { id, transferId, stage } = req.params;
    const transfer = await updateSaleTransferMilestone(actor(req), id, transferId, stage, req.body, database);
    res.json({ transfer });
  }));
  return router;
}
