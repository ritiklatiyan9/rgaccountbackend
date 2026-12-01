import express from 'express';
import multer from 'multer';
import authMiddleware from '../middlewares/auth.middleware.js';
import requirePermission from '../middlewares/permission.middleware.js';
import requireRole from '../middlewares/role.middleware.js';
import asyncHandler from '../utils/asyncHandler.js';
import {
  agreementPrintFileUrl, listAgreementPrints, MAX_AGREEMENT_PRINT_BYTES, recordAgreementPrint,
} from '../services/shopAgreementPrint.service.js';

// Mounted at /plots/agreement-prints. The service re-checks organisation and
// site assignment for the shop on every call.
export function createAgreementPrintsRouter({ authenticate = authMiddleware } = {}) {
  const router = express.Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_AGREEMENT_PRINT_BYTES, files: 1, fields: 4, fieldSize: 1024 } });
  const receivePdf = (req, res, next) => upload.single('file')(req, res, error => {
    if (!error) return next();
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ message: 'The agreement PDF is too large to save.' });
    }
    return res.status(400).json({ message: 'The agreement PDF could not be received.' });
  });
  const actor = req => ({ ...req.user, name: req.authenticatedUser?.name });

  router.use(authenticate, requireRole('admin', 'sub_admin'), requirePermission('plot_payments', 'read'), (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.get('/:plotId', asyncHandler(async (req, res) => {
    res.json({ prints: await listAgreementPrints(actor(req), req.params.plotId) });
  }));
  router.post('/:plotId', receivePdf, asyncHandler(async (req, res) => {
    res.status(201).json({ print: await recordAgreementPrint(actor(req), req.params.plotId, req.body, req.file) });
  }));
  router.get('/:plotId/:printId/file', asyncHandler(async (req, res) => {
    res.json({ url: await agreementPrintFileUrl(actor(req), req.params.plotId, req.params.printId) });
  }));
  return router;
}
