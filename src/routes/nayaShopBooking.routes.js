import express from 'express';
import { nayaShopBooking, processNayaShopWebhooks } from '../services/nayaShopBooking.service.js';

const router = express.Router();
const json = express.json({ limit: '8kb' });
const raw = express.raw({ type: 'application/json', limit: '128kb', inflate: false });
const paymentRequests = new Map();

function limitPaymentRequests(req, res, next) {
  const now = Date.now();
  const key = req.ip || 'unknown';
  if (paymentRequests.size > 256) {
    for (const [ip, traffic] of paymentRequests) {
      if (traffic.reset <= now) paymentRequests.delete(ip);
    }
  }
  let traffic = paymentRequests.get(key);
  if (!traffic || traffic.reset <= now) {
    traffic = { count: 0, reset: now + 60_000 };
    paymentRequests.set(key, traffic);
  }
  // Website proxies can share one upstream address.
  if (++traffic.count > 300) {
    res.setHeader('Retry-After', Math.ceil((traffic.reset - now) / 1000));
    return res.status(429).json({ code: 'RATE_LIMITED', message: 'Too many payment requests. Try again shortly.' });
  }
  next();
}

function publicHandler(handler) {
  return async (req, res) => {
    try {
      res.json(await handler(req));
    } catch (err) {
      const status = err.status || 500;
      const expected = Boolean(err.status);
      if (!expected || status >= 500) console.error('[naya-shop] Request failed', { code: err.code || err.name });
      res.status(status).json({
        code: expected ? err.code : 'NAYA_SHOP_UNAVAILABLE',
        message: expected ? err.message : 'Shop booking is temporarily unavailable. Try again shortly.',
      });
    }
  };
}

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
router.get('/shops', publicHandler(() => nayaShopBooking.mapStatus()));
router.post('/orders', limitPaymentRequests, json, publicHandler(req => nayaShopBooking.newOrder(req.body)));
router.post('/checkout/resume', limitPaymentRequests, json, publicHandler(req => nayaShopBooking.resumeCheckout(req.body)));
router.post('/checkout/release', limitPaymentRequests, json, publicHandler(req => nayaShopBooking.releaseCheckout(req.body)));
router.post('/payments/verify', limitPaymentRequests, json, publicHandler(req => nayaShopBooking.verifyCheckout(req.body)));
router.post('/payments/status', limitPaymentRequests, json, publicHandler(req => nayaShopBooking.paymentStatus(req.body)));
router.post('/webhook', raw, publicHandler(async req => {
  const queued = await nayaShopBooking.enqueueWebhook(req.body, req.get('x-razorpay-signature'), req.get('x-razorpay-event-id'));
  if (queued) setImmediate(processNayaShopWebhooks);
  return { received: true };
}));
router.use((err, req, res, next) => {
  if (!err.status || err.status < 400 || err.status >= 500) return next(err);
  res.status(err.status).json({ code: 'INVALID_BODY', message: 'Invalid shop booking request body.' });
});

export default router;
