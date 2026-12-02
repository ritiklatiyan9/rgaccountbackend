import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createNayaRazorpay, nayaOrderReceipt } from '../src/services/nayaRazorpay.service.js';

const env = {
  NAYA_RAZORPAY_ENABLED: 'true',
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_KEY_SECRET: 'checkout-fixture',
  NAYA_RAZORPAY_WEBHOOK_SECRET: 'naya-webhook-fixture',
  RAZORPAY_WEBHOOK_SECRET: 'rivergreen-webhook-fixture',
};
const orderInput = { id: 'a9676584-8c05-40ea-9581-28d9965dd2b2', amount: 10000000, currency: 'INR', shopNo: 'S-12' };
const sign = (value, key) => createHmac('sha256', key).update(value).digest('hex');

test('creates the full INR order with a stable receipt and fetches native gateway entities', async () => {
  const calls = [];
  const gateway = createNayaRazorpay(env, async (url, options) => {
    calls.push({ url, ...options });
    return { ok: true, json: async () => options.body ? { id: 'order_Fixture', ...JSON.parse(options.body) } : { entity: 'fixture' } };
  });
  assert.equal(gateway.enabled, true);
  assert.equal(gateway.keyId, env.RAZORPAY_KEY_ID);
  const order = await gateway.createOrder(orderInput);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://api.razorpay.com/v1/orders');
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`);
  assert.deepEqual(JSON.parse(calls[0].body), {
    amount: 10000000,
    currency: 'INR',
    receipt: nayaOrderReceipt(orderInput.id),
    partial_payment: false,
    notes: { naya_request_id: orderInput.id, shop_no: orderInput.shopNo },
  });
  assert.equal(order.id, 'order_Fixture');

  assert.deepEqual(await gateway.getOrder('order_Fixture'), { entity: 'fixture' });
  assert.deepEqual(await gateway.getPayment('pay_Fixture'), { entity: 'fixture' });
  assert.deepEqual(await gateway.getOrderPayments('order_Fixture'), { entity: 'fixture' });
  assert.deepEqual(calls.slice(1).map(({ method, url }) => [method, url]), [
    ['GET', 'https://api.razorpay.com/v1/orders/order_Fixture'],
    ['GET', 'https://api.razorpay.com/v1/payments/pay_Fixture'],
    ['GET', 'https://api.razorpay.com/v1/orders/order_Fixture/payments'],
  ]);
});

test('stops new checkout when disabled and keeps existing payment verification available', async () => {
  const calls = [];
  const gateway = createNayaRazorpay({ ...env, NAYA_RAZORPAY_ENABLED: 'false' }, async url => {
    calls.push(url);
    return { ok: true, json: async () => ({ id: 'pay_Fixture' }) };
  });
  assert.equal(gateway.enabled, false);
  await assert.rejects(gateway.createOrder(orderInput), { status: 503, code: 'PAYMENT_UNAVAILABLE' });
  assert.equal(calls.length, 0);
  assert.equal((await gateway.getPayment('pay_Fixture')).id, 'pay_Fixture');

  const unconfigured = createNayaRazorpay({ ...env, RAZORPAY_KEY_SECRET: '' });
  assert.equal(unconfigured.enabled, false);
  await assert.rejects(unconfigured.getPayment('pay_Fixture'), { status: 503, code: 'PAYMENT_UNAVAILABLE' });
});

test('recovers only the exact, unique order receipt belonging to this booking request', async () => {
  const order = {
    id: 'order_Fixture',
    amount: orderInput.amount,
    currency: orderInput.currency,
    receipt: nayaOrderReceipt(orderInput.id),
    notes: { naya_request_id: orderInput.id, shop_no: orderInput.shopNo },
  };
  let items = [{ ...order, receipt: `${order.receipt}5` }, order];
  const gateway = createNayaRazorpay(env, async url => {
    assert.equal(new URL(url).searchParams.get('receipt'), order.receipt);
    return { ok: true, json: async () => ({ items }) };
  });
  assert.deepEqual(await gateway.getOrderByReceipt(orderInput.id), order);
  items = [];
  assert.equal(await gateway.getOrderByReceipt(orderInput.id), null);
  items = [{ ...order, notes: { naya_request_id: 'other' } }];
  await assert.rejects(gateway.getOrderByReceipt(orderInput.id), { code: 'GATEWAY_ORDER_UNCONFIRMED', uncertain: true });
  items = [order, { ...order, id: 'order_Another' }];
  await assert.rejects(gateway.getOrderByReceipt(orderInput.id), { code: 'GATEWAY_ORDER_UNCONFIRMED', uncertain: true });
});

test('verifies checkout and webhook signatures with separate keys and the original webhook bytes', () => {
  const gateway = createNayaRazorpay(env);
  const checkout = { orderId: 'order_Fixture', paymentId: 'pay_Fixture', signature: sign('order_Fixture|pay_Fixture', env.RAZORPAY_KEY_SECRET) };
  assert.equal(gateway.verifyCheckout(checkout), true);
  assert.equal(gateway.verifyCheckout({ ...checkout, orderId: 'order_Another' }), false);
  assert.equal(gateway.verifyCheckout({ ...checkout, signature: 'invalid' }), false);

  const rawBody = Buffer.from('{ "event": "payment.captured" }');
  const signature = sign(rawBody, env.NAYA_RAZORPAY_WEBHOOK_SECRET);
  assert.equal(gateway.verifyWebhook(rawBody, signature), true);
  assert.equal(gateway.verifyWebhook(rawBody, sign(rawBody, env.RAZORPAY_WEBHOOK_SECRET)), false);
  assert.equal(gateway.verifyWebhook(rawBody.toString(), signature), false);
  assert.equal(gateway.verifyWebhook(Buffer.from(JSON.stringify(JSON.parse(rawBody))), signature), false);
  assert.equal(createNayaRazorpay({ ...env, NAYA_RAZORPAY_WEBHOOK_SECRET: '' }).verifyWebhook(rawBody, signature), false);
});

test('rejects invalid input before using the network and marks order outcomes that need reconciliation', async () => {
  const uncalled = createNayaRazorpay(env, assert.fail);
  await assert.rejects(uncalled.createOrder({ ...orderInput, amount: 100000.41 }), { code: 'INVALID_ORDER_AMOUNT' });
  await assert.rejects(uncalled.createOrder({ ...orderInput, id: 'invalid/#' }), { code: 'INVALID_BOOKING_REFERENCE' });
  await assert.rejects(uncalled.getOrder('order_../../fixture'), { code: 'INVALID_ORDER_REFERENCE' });
  await assert.rejects(uncalled.getPayment('pay_../../fixture'), { code: 'INVALID_PAYMENT_REFERENCE' });

  const timeout = createNayaRazorpay(env, async () => { throw new Error('private information'); });
  await assert.rejects(timeout.createOrder(orderInput), { code: 'GATEWAY_TIMEOUT', uncertain: true });
  const badOrder = createNayaRazorpay(env, async () => ({ ok: true, json: async () => ({ id: 'order_Wrong' }) }));
  await assert.rejects(badOrder.createOrder(orderInput), { code: 'GATEWAY_INVALID_RESPONSE', uncertain: true });
  const unavailable = createNayaRazorpay(env, async () => ({ ok: false, status: 500 }));
  await assert.rejects(unavailable.createOrder(orderInput), { code: 'GATEWAY_ERROR', uncertain: true });
  const duplicate = createNayaRazorpay(env, async () => ({ ok: false, status: 400, json: async () => ({ error: { description: 'Duplicate request.' } }) }));
  await assert.rejects(duplicate.createOrder(orderInput), { code: 'GATEWAY_ERROR', uncertain: true });
  const unauthorized = createNayaRazorpay(env, async () => ({ ok: false, status: 401 }));
  await assert.rejects(unauthorized.createOrder(orderInput), { code: 'GATEWAY_AUTH_FAILED', uncertain: false });
});
