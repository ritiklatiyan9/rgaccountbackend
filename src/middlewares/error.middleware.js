import { isDatabaseUnavailable } from '../utils/databaseError.js';

const errorMiddleware = (err, req, res, next) => {
  if (err.constraint === 'site_transfer_posting_mismatch') {
    return res.status(409).json({ code: 'SITE_TRANSFER_POSTING_MISMATCH', message: err.message });
  }
  if (err.constraint === 'site_cash_receipt_requires_transfer') {
    return res.status(409).json({ code: 'SITE_CASH_RECEIPT_REQUIRES_TRANSFER', message: err.message });
  }
  if (err.constraint === 'commission_allocation_guard' || err.constraint === 'commission_allocation_metadata') {
    return res.status(409).json({ code: 'COMMISSION_ALLOCATION_CONFLICT', message: err.message });
  }
  if (['pool_money_receipt_locked','pool_money_period_locked'].includes(err.constraint)) {
    return res.status(409).json({code:'POOL_RECEIPT_LOCKED',message:err.message});
  }
  if (err.constraint === 'cashflow_transfer_immutable') {
    return res.status(409).json({ code: 'TRANSFER_IMMUTABLE', message: 'This record belongs to a completed money transfer and cannot be edited or deleted.' });
  }
  const requestPath=String(req.originalUrl||`${req.baseUrl||''}${req.path||''}`).split('?')[0];
  if (/^\/cashflow(?:\/|$)/.test(requestPath) && ['57014','55P03','40P01','40001'].includes(err.code)) {
    res.set('Retry-After', '2');
    return res.status(503).json({ code: 'CASHFLOW_DATABASE_BUSY', message: 'Cashflow is temporarily busy. Retry the same request in a few seconds.' });
  }
  if (/^\/(?:wallet|loyalty-vault)(?:\/|$)/.test(requestPath) && ['57014','55P03'].includes(err.code)) {
    const mutation=['POST','PUT','PATCH','DELETE'].includes(String(req.method||'').toUpperCase());
    // The transfer service preserves the original SQLSTATE and rolls back
    // before forwarding it. Only its HTTP presentation is retryable here;
    // never expose the cancelled SQL/lock details or imply money was posted.
    res.set('Retry-After', '2');
    return res.status(503).json({
      message: mutation
        ? 'Cash Wallet is temporarily busy. Retry this request with the same request key in a few seconds.'
        : 'Cash Wallet is temporarily busy. Please retry in a few seconds.',
      code: 'WALLET_DATABASE_BUSY', database_code: err.code, retry_after_seconds: 2,
    });
  }
  // Admission rejection is an expected, retryable overload response. It ran
  // before pool checkout, so keep it actionable without logging stack storms.
  if (['WALLET_WRITE_BUSY','WALLET_READ_BUSY'].includes(err.code)) {
    res.set('Retry-After', '2');
    return res.status(503).json({ message: err.message, code: err.code, retry_after_seconds: 2 });
  }
  console.error(err.stack);
  if (isDatabaseUnavailable(err)) {
    res.set('Retry-After', '5');
    return res.status(503).json({
      message: 'The database is temporarily busy. Please try again in a few seconds.',
      code: 'DATABASE_UNAVAILABLE',
    });
  }
  const isVendorConflict = String(err.constraint || '').startsWith('vendor_');
  const isInsufficientImprest = err.constraint === 'imprest_sufficient_balance';
  const isMissingImprestOwner = err.constraint === 'imprest_debit_owner_required';
  const isInsufficientSiteCash = err.constraint === 'imprest_site_cash_funding';
  const isImprestConflict = isInsufficientImprest || isMissingImprestOwner || isInsufficientSiteCash;
  const vaultAccess = ['loyalty_vault_assignment_access', 'loyalty_vault_holder_scope'].includes(err.constraint);
  const statusCode = (isVendorConflict ? 409 : 0) || (['loyalty_vault_holder_funds', 'cash_wallet_collector_locked'].includes(err.constraint) ? 409 : vaultAccess ? 403 : 0) || (['tds_workflow', 'project_unit_profile', 'plot_money_transfer_protected', 'transaction_transfer_protected', 'cheque_clearance_before_approval', 'naya_website_shop_held', 'naya_website_shop_receipt_protected'].includes(err.constraint) ? 409 : 0) || Number(err.statusCode)
    || (err.code === 'LIMIT_FILE_SIZE' ? 413 : isImprestConflict ? 409 : 500);
  const message = err.code === 'LIMIT_FILE_SIZE'
    ? 'The uploaded file exceeds the 10 MB limit.'
    : err.code === 'PLOT_MONEY_TRANSFERS_NOT_READY'
      ? 'Plot transfers are temporarily unavailable. Please contact an administrator to enable them.'
      : (statusCode < 500 ? err.message : 'Something went wrong with it');
  let imprestDetails = {};
  if ((isInsufficientImprest || isInsufficientSiteCash) && err.detail) {
    try {
      imprestDetails = JSON.parse(err.detail);
    } catch {
      // PostgreSQL detail is optional; the human-readable message is enough.
    }
  }
  res.status(statusCode).json({
    message,
    code: isInsufficientSiteCash
      ? 'INSUFFICIENT_SITE_BALANCE'
      : isInsufficientImprest
      ? 'INSUFFICIENT_IMPREST'
      : isMissingImprestOwner
        ? 'IMPREST_OWNER_REQUIRED'
        : err.code || 'INTERNAL_ERROR',
    ...imprestDetails,
  });
};

export default errorMiddleware;
