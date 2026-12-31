const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { query, tx } = require('../db');
const { auth } = require('../auth');
const config = require('../config');
const { h, bad, HttpError, isPast } = require('../util');
const { mapBooking, BOOKING_SQL } = require('../mappers');
const notify = require('../services/notify');
const { getClient, verifyPaymentSignature, verifyWebhookSignature } = require('../razorpay');
const { routeFor } = require('../services/payout');
const { startMs } = require('../util');
const { quote, loadBookableTurf, assertSlotsFree, holdSlots, insertBooking } = require('../services/booking');

const ORDER_RE = /^order_[A-Za-z0-9]{6,40}$/;
const PAY_RE = /^pay_[A-Za-z0-9]{6,40}$/;
const SIG_RE = /^[a-f0-9]{64}$/;
const HOLD_MINUTES = 10; // longer than the 5 min browse-hold: gives time for UPI approval

const perUser = (limit, windowMs = 10 * 60_000) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `u${req.user?.id}`,
  message: { error: 'Too many payment attempts. Please wait a few minutes.' },
});

// Public: lets the app know which payment options to show.
router.get('/config', (req, res) => res.json({ online: config.razorpayEnabled(), payAtTurf: config.allowPayAtTurf }));

async function releaseHolds(turfId, date, hs, userId) {
  await query('DELETE FROM slot_holds WHERE turf_id=$1 AND day=$2 AND hour=ANY($3::int[]) AND user_id=$4', [turfId, date, hs, userId]).catch(() => {});
}

// STEP 1: price the booking on the server, hold the slots, create a Razorpay order.
router.post('/order', auth, perUser(12), h(async (req, res) => {
  if (!config.razorpayEnabled()) throw new HttpError(503, 'Online payments are not available right now. Please choose Pay at turf.');
  const { turfId, date, hours, sport } = req.body;

  const prep = await tx(async (c) => {
    const { turf, hs } = await loadBookableTurf(c, turfId, sport, date, hours);
    await assertSlotsFree(c, turf, date, hs, req.user.id);
    await holdSlots(c, turf.id, date, hs, req.user.id, HOLD_MINUTES);
    const route = await routeFor(c, turf); // throws 409 if the owner cannot receive payouts yet
    return { turf, hs, q: await quote(c, turf, date, hs), route };
  });
  const { turf, hs, q, route } = prep;
  // Owner's share = slot price - commission. The platform keeps the commission + platform fee.
  const ownerShare = q.subtotal - q.commission;
  const splitAccount = route && ownerShare > 0 ? route.account : null;
  // Razorpay keeps the owner's money on hold until 2 hours after the game ends, so cancellations/refunds stay safe.
  const holdUntil = Math.floor(startMs(date, hs[hs.length - 1] + 1) / 1000) + 2 * 3600;

  let order;
  try {
    order = await getClient().orders.create({
      amount: q.amount * 100, // paise
      currency: 'INR',
      receipt: `t${turf.id}u${req.user.id}${Date.now()}`.slice(0, 40),
      notes: { turf: String(turf.id), user: String(req.user.id), date, hours: hs.join(',') },
      ...(splitAccount ? { transfers: [{ account: splitAccount, amount: ownerShare * 100, currency: 'INR', notes: { turf: String(turf.id), date }, linked_account_notes: ['turf', 'date'], on_hold: true, on_hold_until: holdUntil }] } : {}),
    });
  } catch (e) {
    console.error('[razorpay] order create failed:', e?.error?.description || e.message);
    await releaseHolds(turf.id, date, hs, req.user.id);
    throw new HttpError(502, 'Could not start the payment. Please try again.');
  }

  await query(
    `INSERT INTO payment_orders(razorpay_order_id,user_id,turf_id,sport,day,hours,subtotal,platform_fee,commission,amount,route_account,owner_share)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [order.id, req.user.id, turf.id, sport, date, hs, q.subtotal, q.platformFee, q.commission, q.amount, splitAccount, ownerShare]);

  res.status(201).json({
    orderId: order.id,
    keyId: process.env.RAZORPAY_KEY_ID, // publishable key id (safe in the app); the secret never leaves the server
    amount: order.amount,
    currency: order.currency,
    name: 'TurfSpot India',
    description: `${turf.name} • ${date} • ${hs.length} hr`,
    holdMinutes: HOLD_MINUTES,
    prefill: { name: req.user.name, email: req.user.email || '', contact: req.user.phone || '' },
    breakdown: { subtotal: q.subtotal, platformFee: q.platformFee, total: q.amount },
  });
}));

// Confirms with Razorpay that the payment really exists, belongs to this order, has the right amount, and is captured.
async function confirmPayment(order, paymentId) {
  const rzp = getClient();
  let p;
  try { p = await rzp.payments.fetch(paymentId); }
  catch (e) { console.error('[razorpay] fetch payment failed:', e?.error?.description || e.message); throw new HttpError(502, 'Could not confirm the payment yet. Please check My Bookings in a minute.'); }
  if (p.order_id !== order.razorpay_order_id || Number(p.amount) !== order.amount * 100 || p.currency !== 'INR') {
    console.error('[razorpay] payment mismatch', paymentId, order.razorpay_order_id);
    throw bad('Payment details do not match this booking.');
  }
  if (p.status === 'authorized') p = await rzp.payments.capture(paymentId, order.amount * 100, 'INR');
  if (p.status !== 'captured') throw new HttpError(402, 'Payment was not completed.');
  return p;
}

/**
 * Turns a verified payment into a booking. Idempotent: verify endpoint, webhook and status polling can all
 * call it for the same order and exactly one booking results. If the slot was lost in the meantime
 * (hold expired and someone else booked) the customer is refunded in full automatically.
 */
async function fulfil(razorpayOrderId, paymentId, paidPaise = null) {
  const out = await tx(async (c) => {
    const o = (await c.query("SELECT *, to_char(day,'YYYY-MM-DD') AS d FROM payment_orders WHERE razorpay_order_id=$1 FOR UPDATE", [razorpayOrderId])).rows[0];
    if (!o) return { unknown: true };
    if (o.booking_id) return { bookingId: o.booking_id, order: o };
    if (o.status === 'failed') return { unavailable: true, order: o, already: true };
    if (paidPaise != null && Number(paidPaise) !== o.amount * 100) { console.error('[payments] amount mismatch on', razorpayOrderId); return { mismatch: true }; }

    const turf = (await c.query('SELECT * FROM turfs WHERE id=$1', [o.turf_id])).rows[0];
    const fail = async (why) => {
      await c.query("UPDATE payment_orders SET status='failed', razorpay_payment_id=$2, note=$3 WHERE id=$1", [o.id, paymentId, why]);
      return { unavailable: true, order: o };
    };
    if (!turf || turf.status !== 'approved' || o.hours.some((x) => isPast(o.d, x))) return fail('slot_unavailable');
    try { await assertSlotsFree(c, turf, o.d, o.hours, o.user_id); } catch (e) { if (e.status === 409) return fail('slot_unavailable'); throw e; }

    await c.query('SAVEPOINT ins');
    let bid;
    try {
      bid = await insertBooking(c, {
        turf, userId: o.user_id, sport: o.sport, date: o.d, hs: o.hours,
        q: { subtotal: o.subtotal, platformFee: o.platform_fee, commission: o.commission, amount: o.amount },
        method: 'Razorpay', payStatus: 'paid', orderId: razorpayOrderId, paymentId, routeAccount: o.route_account,
      });
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT ins');
      if (e.code === '23505') return fail('slot_unavailable');
      throw e;
    }
    await c.query("UPDATE payment_orders SET status='paid', razorpay_payment_id=$2, booking_id=$3 WHERE id=$1", [o.id, paymentId, bid]);
    return { bookingId: bid, order: o, created: true };
  });
  if (out.created) notify.bookingCreated(out.bookingId);

  if (out.unavailable && !out.already) {
    // Money was taken but we cannot give the slot: refund everything.
    try {
      const r = await getClient().payments.refund(paymentId, { amount: out.order.amount * 100, speed: 'optimum', notes: { reason: 'slot_unavailable' }, ...(out.order.route_account ? { reverse_all: 1 } : {}) });
      await query('UPDATE payment_orders SET refund_id=$2 WHERE id=$1', [out.order.id, r.id]);
    } catch (e) {
      console.error('[payments] URGENT: auto-refund failed for payment', paymentId, e?.error?.description || e.message);
      await query("UPDATE payment_orders SET note='slot_unavailable_REFUND_FAILED' WHERE id=$1", [out.order.id]);
    }
  }
  return out;
}

const bookingById = async (id) => mapBooking((await query(BOOKING_SQL + ' WHERE b.id=$1', [id])).rows[0]);

// STEP 2: the app sends back what Razorpay Checkout returned. We verify the signature, confirm with Razorpay, then book.
router.post('/verify', auth, perUser(30), h(async (req, res) => {
  const orderId = String(req.body.razorpay_order_id || '');
  const paymentId = String(req.body.razorpay_payment_id || '');
  const signature = String(req.body.razorpay_signature || '');
  if (!ORDER_RE.test(orderId) || !PAY_RE.test(paymentId) || !SIG_RE.test(signature)) throw bad('Invalid payment details');

  const order = (await query('SELECT * FROM payment_orders WHERE razorpay_order_id=$1 AND user_id=$2', [orderId, req.user.id])).rows[0];
  if (!order) throw new HttpError(404, 'Payment order not found');
  if (!verifyPaymentSignature(orderId, paymentId, signature)) throw bad('Payment verification failed.');

  if (order.booking_id) {
    if (order.razorpay_payment_id !== paymentId) throw new HttpError(409, 'This order is already paid.');
    return res.json(await bookingById(order.booking_id));
  }
  const p = await confirmPayment(order, paymentId);
  const out = await fulfil(orderId, paymentId, p.amount);
  if (out.unavailable) throw new HttpError(409, 'Sorry, that slot was taken before your payment completed. Your payment is being refunded in full.');
  if (!out.bookingId) throw bad('Could not complete the booking.');
  res.status(201).json(await bookingById(out.bookingId));
}));

// Fallback if the verify call was lost (app killed, no network): the app polls this. It also reconciles with Razorpay.
router.get('/orders/:orderId', auth, perUser(60), h(async (req, res) => {
  const orderId = String(req.params.orderId);
  if (!ORDER_RE.test(orderId)) throw bad('Invalid order');
  let o = (await query('SELECT * FROM payment_orders WHERE razorpay_order_id=$1 AND user_id=$2', [orderId, req.user.id])).rows[0];
  if (!o) throw new HttpError(404, 'Payment order not found');

  if (o.status === 'created' && Date.now() - new Date(o.created_at).getTime() < 2 * 86400_000) {
    try {
      const items = (await getClient().orders.fetchPayments(orderId)).items || [];
      const good = items.find((p) => p.status === 'captured' || p.status === 'authorized');
      if (good) {
        const p = await confirmPayment(o, good.id);
        await fulfil(orderId, good.id, p.amount);
        o = (await query('SELECT * FROM payment_orders WHERE razorpay_order_id=$1', [orderId])).rows[0];
      }
    } catch (e) { if (!(e instanceof HttpError)) console.error('[payments] reconcile failed', e.message); }
  }
  res.json({
    status: o.status, // created | paid | failed
    booking: o.booking_id ? await bookingById(o.booking_id) : null,
    refunded: o.status === 'failed' ? true : false,
  });
}));

// Razorpay -> server. Needs the RAW body to verify the signature (mounted before express.json in server.js).
async function webhook(req, res) {
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) return res.status(503).json({ error: 'Webhook not configured' });
  const raw = req.body;
  if (!Buffer.isBuffer(raw) || !verifyWebhookSignature(raw, req.get('x-razorpay-signature'))) return res.status(400).json({ error: 'Invalid signature' });
  let evt;
  try { evt = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Bad payload' }); }
  try {
    const pay = evt.payload?.payment?.entity;
    const ref = evt.payload?.refund?.entity;
    if (/^(account|product)\./.test(String(evt.event))) { await require('../services/payout').syncFromEvent(evt); return res.json({ ok: true }); }
    switch (evt.event) {
      case 'payment.captured':
      case 'order.paid':
        if (pay?.order_id && pay?.id && ORDER_RE.test(pay.order_id)) await fulfil(pay.order_id, pay.id, pay.amount);
        break;
      case 'refund.processed':
        if (ref?.id) await query("UPDATE bookings SET refund_status='processed' WHERE razorpay_refund_id=$1", [ref.id]);
        break;
      case 'refund.failed':
        if (ref?.id) await query("UPDATE bookings SET refund_status='failed' WHERE razorpay_refund_id=$1", [ref.id]);
        break;
      default: break;
    }
  } catch (e) {
    console.error('[webhook] handler error', evt.event, e.message);
    return res.status(500).json({ error: 'retry' }); // Razorpay retries non-2xx responses
  }
  res.json({ ok: true });
}

module.exports = router;
module.exports.webhook = webhook;
module.exports.fulfil = fulfil;
