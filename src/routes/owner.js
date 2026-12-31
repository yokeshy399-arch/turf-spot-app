const router = require('express').Router();
const { query, tx, pool } = require('../db');
const { requireRole } = require('../auth');
const { h, bad, HttpError, isDate, validateHours } = require('../util');
const { mapTurf, mapBooking, BOOKING_SQL } = require('../mappers');
const { issueRefund } = require('../services/refunds');
const notify = require('../services/notify');
const config = require('../config');
const { refreshTurfPayments } = require('../services/payout');

router.use(requireRole('owner'));

const { parseTurf, cols } = require('../services/turfInput');

// Registering a turf: it is created as 'pending' and becomes visible to customers after admin approval.
router.post('/turfs', h(async (req, res) => {
  const t = await parseTurf(req.body, { ownerId: req.user.id, actorId: req.user.id, requireLocation: req.body.locationMode === 'gps' });
  if (config.routeEnabled()) {
    const bank = await query('SELECT 1 FROM owner_payouts WHERE owner_id=$1 AND rzp_account_id IS NOT NULL', [req.user.id]);
    if (!bank.rowCount) throw bad('Please add your bank details for payouts before registering a turf.');
  }
  const { rows } = await query(
    `INSERT INTO turfs(owner_id,name,city,state,area,pincode,address,lat,lng,sports,amenities,images,price_per_hour,open_hour,close_hour,indoor,dimensions,flooring,phone,requires_approval)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
    [req.user.id, ...cols(t)]);
  await refreshTurfPayments(req.user.id);
  res.status(201).json(mapTurf((await query('SELECT * FROM turfs WHERE id=$1', [rows[0].id])).rows[0]));
}));

router.get('/turfs', h(async (req, res) => {
  const { rows } = await query('SELECT * FROM turfs WHERE owner_id=$1 ORDER BY created_at DESC', [req.user.id]);
  res.json(rows.map(mapTurf));
}));

router.put('/turfs/:id', h(async (req, res) => {
  const t = await parseTurf(req.body, { ownerId: req.user.id, actorId: req.user.id, requireLocation: false });
  const { rows } = await query(
    `UPDATE turfs SET name=$3,city=$4,state=$5,area=$6,pincode=$7,address=$8,lat=$9,lng=$10,sports=$11,amenities=$12,images=$13,
       price_per_hour=$14,open_hour=$15,close_hour=$16,indoor=$17,dimensions=$18,flooring=$19,phone=$20,requires_approval=$21,
       status=CASE WHEN status='rejected' THEN 'pending' ELSE status END,
       reject_reason=CASE WHEN status='rejected' THEN '' ELSE reject_reason END
     WHERE id=$1 AND owner_id=$2 RETURNING *`,
    [parseInt(req.params.id) || 0, req.user.id, ...cols(t)]);
  if (!rows[0]) throw new HttpError(404, 'Turf not found');
  res.json(mapTurf(rows[0]));
}));

router.get('/bookings', h(async (req, res) => {
  const st = ['pending', 'confirmed', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : null;
  const { rows } = await query(
    BOOKING_SQL + ` WHERE t.owner_id=$1 AND ($2::text IS NULL OR b.status=$2) ORDER BY b.day DESC, b.start_hour DESC LIMIT 200`, [req.user.id, st]);
  res.json(rows.map(mapBooking));
}));

router.post('/bookings/:id/accept', h(async (req, res) => {
  const r = await query(
    `UPDATE bookings b SET status='confirmed' FROM turfs t WHERE b.id=$1 AND t.id=b.turf_id AND t.owner_id=$2 AND b.status='pending' RETURNING b.id`,
    [parseInt(req.params.id) || 0, req.user.id]);
  if (!r.rowCount) throw new HttpError(404, 'Pending booking not found');
  notify.bookingDecision(r.rows[0].id);
  res.json({ ok: true });
}));

router.post('/bookings/:id/reject', h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  await tx(async (c) => {
    const b = (await c.query(
      `SELECT b.* FROM bookings b JOIN turfs t ON t.id=b.turf_id WHERE b.id=$1 AND t.owner_id=$2 AND b.status='pending' FOR UPDATE OF b`, [id, req.user.id])).rows[0];
    if (!b) throw new HttpError(404, 'Pending booking not found');
    const refund = b.payment_status === 'paid' ? b.amount : 0;
    const doRefund = refund > 0 && !!b.razorpay_payment_id;
    await c.query("UPDATE bookings SET status='rejected', refund=$2, refund_status=CASE WHEN $3 THEN 'pending' ELSE refund_status END, payment_status=CASE WHEN $3 THEN 'refunded' ELSE payment_status END WHERE id=$1", [id, doRefund ? refund : 0, doRefund]);
    await c.query('DELETE FROM booking_slots WHERE booking_id=$1', [id]);
  });
  await issueRefund(id); // no-op unless a refund is pending
  notify.bookingDecision(id);
  res.json({ ok: true });
}));

async function ownTurf(req) {
  const t = (await query('SELECT * FROM turfs WHERE id=$1 AND owner_id=$2', [parseInt(req.params.id) || 0, req.user.id])).rows[0];
  if (!t) throw new HttpError(404, 'Turf not found');
  return t;
}

router.post('/turfs/:id/blocks', h(async (req, res) => {
  const t = await ownTurf(req);
  const hs = validateHours(t, req.body.date, req.body.hours);
  const booked = await query('SELECT 1 FROM booking_slots WHERE turf_id=$1 AND day=$2 AND hour=ANY($3::int[]) LIMIT 1', [t.id, req.body.date, hs]);
  if (booked.rowCount) throw new HttpError(409, 'A customer has already booked one of those hours.');
  await query(
    `INSERT INTO blocked_slots(turf_id,day,hour,reason) SELECT $1::int,$2::date,x.h,$3 FROM unnest($4::int[]) AS x(h) ON CONFLICT DO NOTHING`,
    [t.id, req.body.date, String(req.body.reason || '').slice(0, 120), hs]);
  res.json({ ok: true });
}));

router.post('/turfs/:id/unblock', h(async (req, res) => {
  const t = await ownTurf(req);
  if (!isDate(req.body.date) || !Array.isArray(req.body.hours)) throw bad('Invalid request');
  await query('DELETE FROM blocked_slots WHERE turf_id=$1 AND day=$2 AND hour=ANY($3::int[])', [t.id, req.body.date, req.body.hours.map(Number)]);
  res.json({ ok: true });
}));

router.get('/earnings', h(async (req, res) => {
  const base = `FROM bookings b JOIN turfs t ON t.id=b.turf_id WHERE t.owner_id=$1 AND b.status='confirmed'`;
  const tot = (await query(`SELECT COALESCE(SUM(b.subtotal),0)::int gross, COALESCE(SUM(b.commission),0)::int commission, COUNT(*)::int count ${base}`, [req.user.id])).rows[0];
  const perTurf = (await query(`SELECT t.id, t.name, COUNT(*)::int bookings, COALESCE(SUM(b.subtotal-b.commission),0)::int net ${base} GROUP BY t.id,t.name ORDER BY net DESC`, [req.user.id])).rows;
  const daily = (await query(
    `SELECT to_char(b.day,'YYYY-MM-DD') d, SUM(b.subtotal-b.commission)::int net ${base}
     AND b.day >= ((now() AT TIME ZONE 'Asia/Kolkata')::date - 13) GROUP BY b.day ORDER BY b.day`, [req.user.id])).rows;
  // Pay-at-turf bookings: the customer paid the owner directly, so the owner owes us the commission for games already played.
  const due = (await query(`SELECT COALESCE(SUM(b.commission),0)::int due, COUNT(*)::int n ${base} AND b.payment_method='Pay at turf' AND NOT b.commission_settled
     AND ((b.day + b.end_hour * interval '1 hour') AT TIME ZONE 'Asia/Kolkata') <= now()`, [req.user.id])).rows[0];
  res.json({ gross: tot.gross, commission: tot.commission, net: tot.gross - tot.commission, bookings: tot.count, perTurf, daily, commissionDue: due.due, commissionDueBookings: due.n });
}));

module.exports = router;
