const router = require('express').Router();
const { query, tx } = require('../db');
const { auth, optionalAuth } = require('../auth');
const { h, bad, HttpError, nowIST, isDate, addDays, slotPrice, validateHours } = require('../util');
const rateLimit = require('express-rate-limit');
const { recalc, clean } = require('../services/reviews');
const { notifyUser } = require('../push');
const { mapTurf } = require('../mappers');
const { slotStateMap, statusOf, withNextSlots } = require('../availability');
const { holdSlots } = require('../services/booking');
const { pool } = require('../db');

const PERIODS = { Morning: [0, 12], Afternoon: [12, 17], Evening: [17, 24] };

router.get('/', h(async (req, res) => {
  const { q, city, sport, indoor, minRating, maxPrice, amenities, date, period, featured, sort, limit, ids, availableNow, lat, lng, radiusKm } = req.query;
  const w = ["t.status='approved'"];
  const p = [];
  const add = (sql, val) => { p.push(val); w.push(sql.replace('?', '$' + p.length)); };

  if (city) add('t.city = ?', String(city));
  if (q) add("(t.name||' '||t.city||' '||t.state||' '||t.area||' '||t.pincode) ILIKE ?", `%${String(q).slice(0, 60)}%`);
  if (sport) add('? = ANY(t.sports)', String(sport));
  if (indoor === 'true' || indoor === 'false') add('t.indoor = ?', indoor === 'true');
  if (minRating) add('t.rating >= ?', Number(minRating) || 0);
  if (maxPrice) add('t.price_per_hour <= ?', parseInt(maxPrice) || 100000);
  if (amenities) add('t.amenities @> ?', String(amenities).split(','));
  if (featured === 'true') w.push('t.featured');
  if (ids) add('t.id = ANY(?::int[])', String(ids).split(',').map(Number).filter(Number.isInteger));

  if (date || period || availableNow === 'true') {
    const now = nowIST();
    if (date && availableNow !== 'true' && !isDate(date)) throw bad('Invalid date');
    const day = availableNow === 'true' ? now.date : (date || now.date);
    if (day < now.date) w.push('FALSE'); // nothing can be booked in the past
    let [lo, hi] = availableNow === 'true' ? [now.hour + 1, now.hour + 4] : (PERIODS[period] || [0, 24]);
    if (day === now.date) lo = Math.max(lo, now.hour + 1);
    p.push(day, lo, hi);
    const d = p.length - 2, l = p.length - 1, hh = p.length;
    w.push(`EXISTS (
      SELECT 1 FROM generate_series(GREATEST(t.open_hour,$${l}::int), LEAST(t.close_hour,$${hh}::int)-1) g
      WHERE NOT EXISTS (SELECT 1 FROM booking_slots s WHERE s.turf_id=t.id AND s.day=$${d}::date AND s.hour=g)
        AND NOT EXISTS (SELECT 1 FROM blocked_slots s WHERE s.turf_id=t.id AND s.day=$${d}::date AND s.hour=g))`);
  }

  // Location: distance in km (haversine). With coordinates, turfs without a location are left out.
  let distSql = 'NULL::float8';
  let near = null;
  if (lat != null || lng != null) {
    if (lat == null || lng == null || lat === '' || lng === '') throw bad('Send both lat and lng');
    const la = Number(lat), lo = Number(lng);
    if (!(la >= -90 && la <= 90 && lo >= -180 && lo <= 180)) throw bad('Invalid location');
    p.push(la, lo);
    const a = p.length - 1, b = p.length;
    // CASE: without it LEAST() ignores NULLs and a turf with no saved location would show as ~20,015 km away.
    distSql = `(CASE WHEN t.lat IS NULL OR t.lng IS NULL THEN NULL ELSE 2*6371*asin(sqrt(least(1, power(sin(radians(t.lat-$${a})/2),2) + cos(radians($${a}))*cos(radians(t.lat))*power(sin(radians(t.lng-$${b})/2),2)))) END)`;
    if (sort === 'nearby' || radiusKm) w.push('t.lat IS NOT NULL AND t.lng IS NOT NULL'); // plain browsing keeps turfs without a location
    near = radiusKm ? Math.min(Math.max(Number(radiusKm) || 0, 1), 500) : null;
  }
  const order = sort === 'nearby' && distSql !== 'NULL::float8' ? 'distance_km ASC' : sort === 'price' ? 't.price_per_hour ASC' : sort === 'reviews' ? 't.review_count DESC' : 't.rating DESC, t.review_count DESC';
  const lim = Math.min(parseInt(limit) || 50, 100);
  const radiusSql = near ? `WHERE distance_km <= ${near}` : '';
  const { rows } = await query(
    `SELECT * FROM (SELECT t.*, ${distSql} AS distance_km FROM turfs t WHERE ${w.join(' AND ')}) x ${radiusSql} ORDER BY ${order.replace(/t\./g, 'x.')} LIMIT ${lim}`, p);
  res.json(await withNextSlots(pool, rows.map(mapTurf)));
}));

router.get('/:id', h(async (req, res) => {
  const { rows } = await query("SELECT * FROM turfs WHERE id=$1 AND status='approved'", [parseInt(req.params.id) || 0]);
  if (!rows[0]) throw new HttpError(404, 'Turf not found');
  res.json((await withNextSlots(pool, [mapTurf(rows[0])]))[0]);
}));

router.get('/:id/availability', optionalAuth, h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const date = req.query.date;
  if (!isDate(date)) throw bad('Invalid date');
  if (date > addDays(nowIST().date, 90)) throw bad('You can book up to 90 days ahead');
  const turf = (await query("SELECT * FROM turfs WHERE id=$1 AND status='approved'", [id])).rows[0];
  if (!turf) throw new HttpError(404, 'Turf not found');
  const map = await slotStateMap(pool, [id], [date], req.user?.id ?? null);
  const slots = [];
  for (let hr = turf.open_hour; hr < turf.close_hour; hr++) {
    slots.push({
      hour: hr,
      status: statusOf(id, date, hr, map),
      price: slotPrice(turf.price_per_hour, date, hr),
      blocked: map.get(`${id}|${date}|${hr}`) === 'blocked',
    });
  }
  res.json({ date, openHour: turf.open_hour, closeHour: turf.close_hour, slots });
}));

// Temporarily reserve slots (orange) for 5 minutes while the customer checks out.
const holdLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `u${req.user?.id}`, message: { error: 'Too many requests. Please slow down.' } });
router.post('/:id/hold', auth, holdLimit, h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const turf = (await query("SELECT * FROM turfs WHERE id=$1 AND status='approved'", [id])).rows[0];
  if (!turf) throw new HttpError(404, 'Turf not found');
  const hs = validateHours(turf, req.body.date, req.body.hours);
  await tx(async (c) => {
    const map = await slotStateMap(c, [id], [req.body.date], req.user.id);
    for (const hr of hs) {
      const st = map.get(`${id}|${req.body.date}|${hr}`);
      if (st) throw new HttpError(409, st === 'held' ? 'Another user is booking one of these slots right now.' : 'One of these slots is no longer available.');
    }
    await holdSlots(c, id, req.body.date, hs, req.user.id, 5);
  });
  res.json({ held: hs, minutes: 5 });
}));

const reviewLimit = rateLimit({ windowMs: 3600_000, limit: 20, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `u${req.user?.id}`, message: { error: 'Too many reviews. Try again later.' } });
const PLAYED = `SELECT 1 FROM bookings WHERE user_id=$1 AND turf_id=$2 AND status='confirmed'
  AND ((day + end_hour * interval '1 hour') AT TIME ZONE 'Asia/Kolkata') <= now() LIMIT 1`;

router.get('/:id/reviews', optionalAuth, h(async (req, res) => {
  const { rows } = await query(
    `SELECT r.id,r.rating,r.comment,r.created_at,r.updated_at,r.owner_reply,r.replied_at,r.user_id,u.name,u.picture
     FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.turf_id=$1 ORDER BY r.created_at DESC LIMIT 50`, [parseInt(req.params.id) || 0]);
  res.json(rows.map((r) => ({
    id: r.id, userName: r.name, userPicture: r.picture || '', rating: r.rating, comment: r.comment, createdAt: r.created_at,
    edited: r.updated_at > r.created_at, ownerReply: r.owner_reply, repliedAt: r.replied_at, mine: !!req.user && r.user_id === req.user.id,
  })));
}));

// Average, count, 1-5 star breakdown, and (when signed in) whether you may review and your own review.
router.get('/:id/reviews/summary', optionalAuth, h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const agg = (await query('SELECT rating, COUNT(*)::int n FROM reviews WHERE turf_id=$1 GROUP BY rating', [id])).rows;
  const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  agg.forEach((r) => { breakdown[r.rating] = r.n; });
  const count = Object.values(breakdown).reduce((a, b) => a + b, 0);
  const average = count ? Math.round((agg.reduce((a, r) => a + r.rating * r.n, 0) / count) * 10) / 10 : 0;
  let canReview = false, myReview = null;
  if (req.user) {
    canReview = (await query(PLAYED, [req.user.id, id])).rowCount > 0;
    const m = (await query('SELECT id,rating,comment FROM reviews WHERE turf_id=$1 AND user_id=$2', [id, req.user.id])).rows[0];
    if (m) myReview = { id: m.id, rating: m.rating, comment: m.comment };
  }
  res.json({ average, count, breakdown, canReview, myReview });
}));

// Only people who have actually played there can review (a confirmed booking whose time has passed). One review per person per turf; posting again edits it.
router.post('/:id/reviews', auth, reviewLimit, h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const rating = Number(req.body.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw bad('Rating must be 1 to 5');
  const turf = (await query("SELECT id,name,owner_id FROM turfs WHERE id=$1 AND status='approved'", [id])).rows[0];
  if (!turf) throw new HttpError(404, 'Turf not found');
  if (!(await query(PLAYED, [req.user.id, id])).rowCount) throw new HttpError(403, 'You can review a turf after you have played there.');
  const comment = clean(req.body.comment, 1000);
  const existed = (await query('SELECT 1 FROM reviews WHERE turf_id=$1 AND user_id=$2', [id, req.user.id])).rowCount > 0;
  await tx(async (c) => {
    await c.query(
      `INSERT INTO reviews(turf_id,user_id,rating,comment) VALUES ($1,$2,$3,$4)
       ON CONFLICT (turf_id,user_id) DO UPDATE SET rating=EXCLUDED.rating, comment=EXCLUDED.comment, updated_at=now()`, [id, req.user.id, rating, comment]);
    await recalc(c, id);
  });
  if (!existed) notifyUser(turf.owner_id, 'New review ⭐', `${req.user.name} rated ${turf.name} ${rating}/5`, { type: 'review', turfId: id });
  res.status(existed ? 200 : 201).json({ ok: true });
}));

module.exports = router;
