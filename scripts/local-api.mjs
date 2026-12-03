// Local application preview using the configured database and authentication.
// Run schema migrations explicitly with npm run migrate when needed.
import http from 'node:http';
import app from '../src/app.js';
import { up as migrateTransactionDocumentation } from '../src/migrations/218_transaction_documentation.js';
import { up as migratePlotAreaChanges } from '../src/migrations/205_plot_area_conversion_and_approval_changes.js';
import { up as migrateDirectPlotStatus } from '../src/migrations/258_direct_plot_status.js';
import { up as migrateNayaShopBookings } from '../src/migrations/261_naya_website_shop_bookings.js';
import { up as migrateNayaShopWebhooks } from '../src/migrations/262_naya_website_shop_webhooks.js';
import { up as migrateShopSaleTransfers } from '../src/migrations/264_shop_sale_transfers.js';
import { up as migratePlotBankRounding } from '../src/migrations/206_plot_bank_target_rounding.js';
import { up as migrateChequeTransactionDates } from '../src/migrations/215_cheque_transaction_dates.js';
import { up as migrateCashWalletSiteScope } from '../src/migrations/208_cash_wallet_site_scope.js';
import { up as migrateCashWalletReceiptDetails } from '../src/migrations/209_cash_wallet_receipt_details.js';
import { up as migrateWalletBalanceGuards } from '../src/migrations/210_wallet_balance_guards.js';
import { up as migrateLockedCashCollector } from '../src/migrations/211_locked_cash_collector.js';
import { up as migratePermanentWalletGuard } from '../src/migrations/212_wallet_permanent_balance_guard.js';
import pool from '../src/config/db.js';
import { up as migrateCashflowTransfers, VERSION as cashflowTransferVersion } from '../src/migrations/237_cashflow_money_transfers.js';
import { up as migrateQuickTransfers, VERSION as quickTransferVersion } from '../src/migrations/240_quick_personal_ledger_transfers.js';
import { up as migrateSiteCashReceipts } from '../src/migrations/255_site_cash_receipts.js';
import { initSocket } from '../src/config/socket.js';
import { initCache } from '../src/config/cache.js';
import { backupMaintenanceEnabled } from '../src/middlewares/backupMaintenance.middleware.js';
import { startNayaShopReconciliation } from '../src/services/nayaShopBooking.service.js';

await migratePlotAreaChanges(pool);
await migrateDirectPlotStatus(pool);
await migrateNayaShopBookings(pool);
await migrateNayaShopWebhooks(pool);
await migrateShopSaleTransfers(pool);
await migratePlotBankRounding(pool);
await migrateChequeTransactionDates(pool);
await migrateCashWalletSiteScope(pool);
await migrateCashWalletReceiptDetails(pool);
await migrateWalletBalanceGuards(pool);
await migrateLockedCashCollector(pool);
await migratePermanentWalletGuard(pool);
await migrateTransactionDocumentation(pool);
if (!(await pool.query('SELECT 1 FROM app_schema_migrations WHERE version=$1', [cashflowTransferVersion])).rows.length) await migrateCashflowTransfers(pool);
if (!(await pool.query('SELECT 1 FROM app_schema_migrations WHERE version=$1', [quickTransferVersion])).rows.length) await migrateQuickTransfers(pool);
await migrateSiteCashReceipts(pool);
const server = http.createServer(app);
let stopNayaReconciliation;
if (!backupMaintenanceEnabled()) {
  initSocket(server);
  stopNayaReconciliation = startNayaShopReconciliation();
}
initCache();
const port = Number(process.env.LOCAL_API_PORT || 8000);
server.listen(port, '127.0.0.1', () => console.log(`Local API ready on http://127.0.0.1:${port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stopNayaReconciliation?.();
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
