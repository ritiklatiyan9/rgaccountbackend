import { createHmac, timingSafeEqual } from 'node:crypto';

const API_URL = 'https://api.razorpay.com/v1';
const ORDER_ID = /^order_[A-Za-z0-9]{1,80}$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]{1,80}$/;

function paymentError(message, status, code, uncertain = false) {
  return Object.assign(new Error(message), { status, code, uncertain });
}

function verifySignature(payload, signature, secret) {
  if (!secret || typeof signature !== 'string' || !/^[a-f\d]{64}$/i.test(signature)) return false;
  const digest = createHmac('sha256', secret).update(payload).digest();
  return timingSafeEqual(digest, Buffer.from(signature, 'hex'));
}

export function nayaOrderReceipt(id) {
  const requestId = String(id ?? '');
  if (!/^[A-Za-z0-9-]{1,37}$/.test(requestId)) {
    throw paymentError('Invalid booking request reference.', 400, 'INVALID_BOOKING_REFERENCE');
  }
  return `nb_${requestId}`;
}

export function createNayaRazorpay(env = process.env, fetchImpl = globalThis.fetch) {
  const keyId = env.RAZORPAY_KEY_ID?.trim() || '';
  const keySecret = env.RAZORPAY_KEY_SECRET?.trim() || '';
  const webhookSecret = env.NAYA_RAZORPAY_WEBHOOK_SECRET?.trim() || '';
  const configured = Boolean(keyId && keySecret);
  const enabled = env.NAYA_RAZORPAY_ENABLED === 'true' && configured;

  async function request(path, body) {
    if (!configured) throw paymentError('Online payment is unavailable.', 503, 'PAYMENT_UNAVAILABLE');
    const headers = {
      Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`, 'utf8').toString('base64')}`,
      Accept: 'application/json',
    };
    if (body) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(`${API_URL}${path}`, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw paymentError('The payment provider did not respond. Please try again shortly.', 502, 'GATEWAY_TIMEOUT', true);
    }
    if (!response.ok) {
      let description = '';
      try {
        if (response.status === 400) description = String((await response.json())?.error?.description || '');
        else await response.body?.cancel();
      } catch {
        // Provider error bodies are optional and never returned to the caller.
      }
      if (response.status === 401 || response.status === 403 || /authentication failed|api key.*invalid/i.test(description)) {
        throw paymentError('Online payment is temporarily unavailable.', 503, 'GATEWAY_AUTH_FAILED');
      }
      if (body && /amount exceeds.*maximum/i.test(description)) {
        throw paymentError('The booking amount exceeds the merchant’s Razorpay limit. Contact Naya Baazar for help.', 422, 'GATEWAY_AMOUNT_LIMIT');
      }
      const ambiguousOrder = body && /duplicate request|receipt.*(?:already|exist|unique)|operation is in progress/i.test(description);
      throw paymentError('The payment provider could not complete this request.', 502, 'GATEWAY_ERROR',
        Boolean(ambiguousOrder) || response.status >= 500 || [408, 409, 429].includes(response.status));
    }
    try {
      const result = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Unexpected gateway response');
      return result;
    } catch {
      throw paymentError('The payment provider returned an unreadable response.', 502, 'GATEWAY_INVALID_RESPONSE', true);
    }
  }

  async function createOrder({ id, amount, currency, shopNo }) {
    if (!enabled) throw paymentError('Online payment is unavailable.', 503, 'PAYMENT_UNAVAILABLE');
    if (!Number.isSafeInteger(amount) || amount < 100 || currency !== 'INR') {
      throw paymentError('A valid INR payment amount is required.', 400, 'INVALID_ORDER_AMOUNT');
    }
    const receipt = nayaOrderReceipt(id);
    const order = await request('/orders', {
      amount,
      currency,
      receipt,
      partial_payment: false,
      notes: { naya_request_id: String(id), shop_no: String(shopNo) },
    });
    if (typeof order.id !== 'string' || !ORDER_ID.test(order.id) || order.receipt !== receipt || order.amount !== amount || order.currency !== currency) {
      throw paymentError('The payment provider returned an unexpected order.', 502, 'GATEWAY_INVALID_RESPONSE', true);
    }
    return order;
  }

  async function getOrder(orderId) {
    if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) {
      throw paymentError('Invalid payment order reference.', 400, 'INVALID_ORDER_REFERENCE');
    }
    return request(`/orders/${orderId}`);
  }

  // Returns the native Razorpay order, or null if its exact receipt is absent.
  // The caller must still compare the amount and shop against the saved request.
  async function getOrderByReceipt(id) {
    const receipt = nayaOrderReceipt(id);
    const query = new URLSearchParams({ receipt, count: '100' });
    const result = await request(`/orders?${query}`);
    if (!Array.isArray(result.items)) {
      throw paymentError('The payment provider returned an unexpected order list.', 502, 'GATEWAY_INVALID_RESPONSE', true);
    }
    const matches = result.items.filter(order => order?.receipt === receipt);
    if (matches.length === 0 && result.items.length < 100) return null;
    const [order] = matches;
    if (matches.length !== 1 || result.items.length === 100 || typeof order.id !== 'string' || !ORDER_ID.test(order.id)
      || order.notes?.naya_request_id !== String(id) || !Number.isSafeInteger(order.amount) || order.amount < 100 || order.currency !== 'INR') {
      throw paymentError('The saved payment order could not be confirmed.', 502, 'GATEWAY_ORDER_UNCONFIRMED', true);
    }
    return order;
  }

  async function getPayment(paymentId) {
    if (typeof paymentId !== 'string' || !PAYMENT_ID.test(paymentId)) {
      throw paymentError('Invalid payment reference.', 400, 'INVALID_PAYMENT_REFERENCE');
    }
    return request(`/payments/${paymentId}`);
  }

  async function getOrderPayments(orderId) {
    if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) {
      throw paymentError('Invalid payment order reference.', 400, 'INVALID_ORDER_REFERENCE');
    }
    return request(`/orders/${orderId}/payments`);
  }

  return {
    enabled,
    keyId,
    webhookEnabled: Boolean(webhookSecret),
    createOrder,
    getOrder,
    getOrderByReceipt,
    getPayment,
    getOrderPayments,
    verifyCheckout: ({ orderId, paymentId, signature } = {}) => typeof orderId === 'string' && ORDER_ID.test(orderId)
      && typeof paymentId === 'string' && PAYMENT_ID.test(paymentId)
      && verifySignature(`${orderId}|${paymentId}`, signature, keySecret),
    verifyWebhook: (rawBody, signature) => Buffer.isBuffer(rawBody) && verifySignature(rawBody, signature, webhookSecret),
  };
}
