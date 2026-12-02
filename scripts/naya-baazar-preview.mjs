import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import cors from 'cors';
import pool from '../src/config/db.js';
import { initSocket } from '../src/config/socket.js';
import errorMiddleware from '../src/middlewares/error.middleware.js';
import backupMaintenanceMiddleware from '../src/middlewares/backupMaintenance.middleware.js';
import { createSeekPermissionPreviewAuth } from '../src/middlewares/seekPermissionPreviewAuth.middleware.js';
import { up as migrate } from '../src/migrations/261_naya_website_shop_bookings.js';
import { up as migrateWebhooks } from '../src/migrations/262_naya_website_shop_webhooks.js';
import nayaShopBookingRoutes from '../src/routes/nayaShopBooking.routes.js';
import { createShopBookingReviewRouter } from '../src/routes/shopBookingReview.routes.js';
import { startNayaShopReconciliation } from '../src/services/nayaShopBooking.service.js';

const port = Number(process.env.NAYA_PREVIEW_PORT || 8000);
const app = express();
const auth = createSeekPermissionPreviewAuth({ database: pool });
const origins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173']);
const isPreviewOrigin = origin => !origin || origins.has(origin);
const corsOptions = { origin: (origin, callback) => callback(null, isPreviewOrigin(origin)) };
app.disable('x-powered-by');
app.use(cors(corsOptions));
app.use(backupMaintenanceMiddleware);
app.get('/health', (_req, res) => res.json({ service: 'naya-baazar-preview' }));
app.use('/public/naya-baazar', nayaShopBookingRoutes);
app.use('/naya-shop-booking-reviews', createShopBookingReviewRouter({ authenticate: auth.authenticate }));
app.use(errorMiddleware);

await migrate(pool);
await migrateWebhooks(pool);
const server = http.createServer(app);
const io = initSocket(server, {
  cors: corsOptions,
  authenticate: auth.authenticateSocket,
  authorizeUserDelivery: auth.authorizeUserDelivery,
  allowRequest: (request, callback) => callback(null, isPreviewOrigin(request.headers.origin)),
});
const stopReconciliation = startNayaShopReconciliation();
server.listen(port, '127.0.0.1', () => console.log(`Naya Baazar Accounts API listening on http://127.0.0.1:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stopReconciliation();
    io.close(() => pool.end());
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
