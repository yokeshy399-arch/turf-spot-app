const router = require('express').Router();
const { query, tx } = require('../db');
const { auth } = require('../auth');
const config = require('../config');
const { h, bad, HttpError, startMs } = require('../util');
const { mapBooking, BOOKING_SQL } = require('../mappers');
const { quote, loadBookableTurf, assertSlotsFree, insertBooking } = require('../services/booking');
const { issueRefund } = require('../services/refunds');
const notify = require('../services/notify');

// Online (Razorpay) bookings are created ONLY by POST /api/payments/verify after the payment is verified.
// This endpoint is for "Pay at turf" so nobody can obtain a 'paid' booking without paying.
router.post('/', auth, h(async (req, res) => {
  const { turfId, date, hours, sport, paymentMethod } = req.body;
  if (paymentMethod !== 'Pay at turf') throw bad('Online payments are completed through the payment screen.');
  if (!config.allowPayAtTurf) throw new HttpError(403, 'Pay at turf is not available. Please pay online.');

  const open = await query(
    `SELECT COUNT(*)::int c FROM bookings WHERE user_id=$1 AND payment_status='pay_at_turf' AND status IN ('pending','confirmed')
     AND day >= (now() AT TIME ZONE 'Asia/Kolkata')::date`, [req.user.id]);
  if (open.rows[0].c >= 3) throw new HttpError(429, 'You can hold up to 3 upcoming pay-at-turf bookings. Pay online or cancel one first.');

  const bookingId = await tx(async (c) => {
    const { turf, hs } = await loadBookableTurf(c, turfId, sport, date, hours);
    await assertSlotsFree(c, turf, date, hs, req.user.id);
    const q = await quote(c, turf, date, hs);
    return insertBooking(c, { turf, userId: req.user.id, sport, date, hs, q, method: 'Pay at turf', payStatus: 'pay_at_turf' });
  });
  notify.bookingCreated(bookingId);
  res.status(201).json(mapBooking((await query(BOOKING_SQL + ' WHERE b.id=$1', [bookingId])).rows[0]));
}));

router.get('/', auth, h(async (req, res) => {
  const { rows } = await query(BOOKING_SQL + ' WHERE b.user_id=$1 ORDER BY b.day DESC, b.start_hour DESC', [req.user.id]);
  res.json(rows.map(mapBooking));
}));

router.post('/:id/cancel', auth, h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const refund = await tx(async (c) => {
    const b = (await c.query('SELECT *, to_char(day,\'YYYY-MM-DD\') AS d FROM bookings WHERE id=$1 AND user_id=$2 FOR UPDATE', [id, req.user.id])).rows[0];
    if (!b) throw new HttpError(404, 'Booking not found');
    if (!['pending', 'confirmed'].includes(b.status)) throw bad('This booking cannot be cancelled');
    const hoursLeft = (startMs(b.d, b.start_hour) - Date.now()) / 3600000;
    if (hoursLeft <= 0) throw bad('This booking has already started');
    let r = hoursLeft >= 24 ? b.amount : hoursLeft >= 4 ? Math.round(b.amount / 2) : 0;
    if (b.payment_status !== 'paid' || !b.razorpay_payment_id) r = 0;
    await c.query(
      `UPDATE bookings SET status='cancelled', refund=$2, refund_status=CASE WHEN $2>0 THEN 'pending' ELSE refund_status END,
       payment_status=CASE WHEN $2>0 THEN 'refunded' ELSE payment_status END WHERE id=$1`, [id, r]);
    await c.query('DELETE FROM booking_slots WHERE booking_id=$1', [id]);
    return r;
  });
  if (refund > 0) await issueRefund(id); // after commit; failures are recorded and retried by admin
  notify.bookingCancelled(id);
  res.json(mapBooking((await query(BOOKING_SQL + ' WHERE b.id=$1', [id])).rows[0]));
}));

module.exports = router;
