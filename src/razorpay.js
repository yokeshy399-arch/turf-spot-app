const crypto = require('crypto');
const { HttpError } = require('./util');

let client = null;
function getClient() {
  if (client) return client;
  const { RAZORPAY_KEY_ID: id, RAZORPAY_KEY_SECRET: secret } = process.env;
  if (!id || !secret) throw new HttpError(503, 'Online payments are not available right now. Please choose Pay at turf.');
  const Razorpay = require('razorpay');
  client = new Razorpay({ key_id: id, key_secret: secret });
  return client;
}
const setClient = (c) => { client = c; }; // used by tests

const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// Checkout signature: HMAC_SHA256(order_id + "|" + payment_id, key_secret)
const verifyPaymentSignature = (orderId, paymentId, sig) =>
  safeEqual(hmac(process.env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`), sig);
const verifyWebhookSignature = (rawBody, sig) =>
  !!process.env.RAZORPAY_WEBHOOK_SECRET && !!sig && safeEqual(hmac(process.env.RAZORPAY_WEBHOOK_SECRET, rawBody), sig);

module.exports = { getClient, setClient, verifyPaymentSignature, verifyWebhookSignature, hmac };
