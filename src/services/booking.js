const crypto = require('crypto');
const { HttpError, slotPrice, validateHours, bad } = require('../util');
const { slotStateMap, getSettings } = require('../availability');

/** Server-side price. The client never decides the amount. */
async function quote(c, turf, date, hs) {
  const st = await getSettings(c);
  const subtotal = hs.reduce((a, hr) => a + slotPrice(turf.price_per_hour, date, hr), 0);
  const platformFee = Math.round((subtotal * st.platformFeePercent) / 100);
  const commission = Math.round((subtotal * st.commissionPercent) / 100);
  return { subtotal, platformFee, commission, amount: subtotal + platformFee };
}

async function loadBookableTurf(c, turfId, sport, date, hours) {
  const t = (await c.query("SELECT * FROM turfs WHERE id=$1 AND status='approved'", [parseInt(turfId) || 0])).rows[0];
  if (!t) throw new HttpError(404, 'Turf not found');
  if (!t.sports.includes(sport)) throw bad('That sport is not available at this turf');
  return { turf: t, hs: validateHours(t, date, hours) };
}

/** Throws 409 if any hour is booked, blocked or held by someone else. Own holds are fine. */
async function assertSlotsFree(c, turf, date, hs, userId) {
  const map = await slotStateMap(c, [turf.id], [date], userId);
  for (const hr of hs) {
    const s = map.get(`${turf.id}|${date}|${hr}`);
    if (s === 'booked') throw new HttpError(409, 'Sorry, that slot was just booked.');
    if (s === 'blocked') throw new HttpError(409, 'That slot is not available.');
    if (s === 'held') throw new HttpError(409, 'Another user is booking that slot right now.');
  }
}

/** Reserve hours for this user for `minutes`. Re-holding your own slots just extends them. */
const MAX_HELD_SLOTS = 8;
async function holdSlots(c, turfId, date, hs, userId, minutes = 5) {
  // Stops one user from locking up lots of turfs at once: at most 8 slots on hold across everything.
  const others = (await c.query(
    `SELECT COUNT(*)::int n FROM slot_holds WHERE user_id=$1 AND expires_at>now() AND NOT (turf_id=$2 AND day=$3::date AND hour=ANY($4::int[]))`,
    [userId, turfId, date, hs])).rows[0].n;
  if (others + hs.length > MAX_HELD_SLOTS) throw new HttpError(429, 'You are holding too many slots. Finish or wait for your current bookings first.');
  const r = await c.query(
    `INSERT INTO slot_holds(turf_id,day,hour,user_id,expires_at)
     SELECT $1::int,$2::date,t.h,$3::int,now()+($5::int * interval '1 minute') FROM unnest($4::int[]) AS t(h)
     ON CONFLICT (turf_id,day,hour) DO UPDATE SET user_id=EXCLUDED.user_id, expires_at=EXCLUDED.expires_at
     WHERE slot_holds.expires_at<now() OR slot_holds.user_id=EXCLUDED.user_id RETURNING hour`,
    [turfId, date, userId, hs, minutes]);
  if (r.rowCount !== hs.length) throw new HttpError(409, 'Another user is booking one of these slots right now.');
}

async function insertBooking(c, { turf, userId, sport, date, hs, q, method, payStatus, orderId = null, paymentId = null, routeAccount = null }) {
  const status = turf.requires_approval ? 'pending' : 'confirmed';
  const code = 'TS' + crypto.randomBytes(4).toString('hex').toUpperCase();
  const ins = await c.query(
    `INSERT INTO bookings(code,turf_id,user_id,sport,day,start_hour,end_hour,subtotal,platform_fee,commission,amount,
       payment_method,payment_status,status,razorpay_order_id,razorpay_payment_id,owner_share,route_account)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
    [code, turf.id, userId, sport, date, hs[0], hs[hs.length - 1] + 1, q.subtotal, q.platformFee, q.commission, q.amount,
      method, payStatus, status, orderId, paymentId, q.subtotal - q.commission, routeAccount]);
  const bid = ins.rows[0].id;
  // Primary key on booking_slots rejects a double booking even under a race (unique violation -> 409).
  await c.query('INSERT INTO booking_slots(turf_id,day,hour,booking_id) SELECT $1::int,$2::date,t.h,$3::int FROM unnest($4::int[]) AS t(h)', [turf.id, date, bid, hs]);
  await c.query('DELETE FROM slot_holds WHERE turf_id=$1 AND day=$2 AND user_id=$3', [turf.id, date, userId]);
  return bid;
}

module.exports = { quote, loadBookableTurf, assertSlotsFree, holdSlots, insertBooking };
