// Availability checker, search filters, "near me" accuracy, pricing and customer reviews.
process.env.NODE_ENV = 'test';
process.env.ROUTE_ENABLED = 'false';
process.env.AUTH_RATE_LIMIT = '5000'; // this suite creates many users
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/turfspot_test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { pool } = require('../src/db');
const google = require('../src/google');
const push = require('../src/push');
const app = require('../src/server');

google.setVerifier(async (t) => {
  const m = /^FAKE\|([^|]+)\|(.+?)x*$/.exec(t);
  if (!m) throw new Error('bad token');
  return { sub: `sub-${m[1]}`, email: m[1], name: m[2], picture: '' };
});
const tok = (email, name) => `FAKE|${email}|${name}`.padEnd(150, 'x');
const pushes = [];
push.setSender(async (tokens, msg) => { pushes.push({ tokens, ...msg }); return []; });

const api = request(app);
const authz = (t) => ({ Authorization: `Bearer ${t}` });
let n = 0;
async function newUser(name = 'User', body = {}) {
  const email = `u${++n}-${Date.now()}@example.com`;
  const r = await api.post('/api/auth/google').send({ idToken: tok(email, name), mode: 'register', ...body });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
  return { token: r.body.token, id: r.body.user.id, email };
}

// ---- time helpers, written independently of the server code ----
const ist = () => { const d = new Date(Date.now() + 19800000); return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() }; };
const plus = (date, days) => { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
const TODAY = ist().date, TOMORROW = plus(TODAY, 1);
const dow = (date) => new Date(date + 'T00:00:00Z').getUTCDay();

let admin, ownerTok, ownerId, T1, T24;
const book = (t, turfId, date, hours, extra = {}) => api.post('/api/bookings').set(authz(t)).send({ turfId, date, hours, sport: 'Football', paymentMethod: 'Pay at turf', ...extra });
const slots = async (turfId, date, t) => (await api.get(`/api/turfs/${turfId}/availability?date=${date}`).set(t ? authz(t) : {})).body;
const hourStatus = (av, h) => av.slots.find((s) => s.hour === h)?.status;

async function addTurf(name, open, close, lat, lng, extra = {}) {
  const r = await pool.query(
    `INSERT INTO turfs(owner_id,name,city,state,area,pincode,address,lat,lng,sports,price_per_hour,status,open_hour,close_hour,online_payments)
     VALUES ($1,$2,'Bengaluru','Karnataka','Area','560001','Some address 1',$3,$4,ARRAY['Football','Cricket'],1000,'approved',$5,$6,true) RETURNING id`,
    [ownerId, name, lat, lng, open, close]);
  return r.rows[0].id;
}

test.before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query("INSERT INTO cities(name,state) VALUES ('Bengaluru','Karnataka')");
  admin = (await api.post('/api/auth/google').send({ idToken: tok('admin@example.com', 'Admin'), mode: 'register' })).body.token;
  const o = await newUser('Owner', { role: 'owner', phone: '9876543210', businessName: 'Biz' });
  ownerId = o.id;
  await api.post(`/api/admin/owners/${ownerId}/approve`).set(authz(admin));
  ownerTok = (await api.post('/api/auth/google').send({ idToken: tok(o.email, 'Owner'), mode: 'login' })).body.token;
  T1 = await addTurf('Day Turf', 6, 23, 12.9716, 77.5946);
  T24 = await addTurf('Night Turf', 0, 24, 12.9800, 77.6000);
});
test.after(async () => { await pool.end(); });

// ===================================================== AVAILABILITY =====================================================
test('availability grid: past hours (including the current one) are unavailable, future hours are open', async () => {
  const { hour } = ist();
  const today = await slots(T1, TODAY);
  assert.equal(today.slots.length, 17);                       // 6..22
  assert.deepEqual(today.slots.map((s) => s.hour), Array.from({ length: 17 }, (_, i) => i + 6));
  for (const s of today.slots) assert.equal(s.status, s.hour <= hour ? 'unavailable' : 'available', `today ${s.hour}h (now ${hour}h)`);
  for (const s of (await slots(T1, TOMORROW)).slots) assert.equal(s.status, 'available');
  for (const s of (await slots(T1, plus(TODAY, -1))).slots) assert.equal(s.status, 'unavailable');
  assert.equal((await slots(T24, TOMORROW)).slots.length, 24);
  assert.equal((await api.get(`/api/turfs/${T1}/availability?date=${plus(TODAY, 91)}`)).status, 400);
  assert.equal((await api.get(`/api/turfs/${T1}/availability?date=2027-02-30`)).status, 400);
  assert.equal((await api.get(`/api/turfs/${T1}/availability`)).status, 400);
  assert.equal((await api.get('/api/turfs/99999/availability?date=' + TOMORROW)).status, 404);
});

test('slot states: booked / blocked / held, seen correctly by the holder and by everyone else; cancelling frees the slot', async () => {
  const a = await newUser('A'), b = await newUser('B');
  const r = await book(a.token, T1, TOMORROW, [10, 11]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  let av = await slots(T1, TOMORROW, b.token);
  assert.equal(hourStatus(av, 10), 'booked');
  assert.equal(hourStatus(av, 11), 'booked');
  assert.equal(hourStatus(av, 9), 'available');
  assert.equal(hourStatus(await slots(T1, TOMORROW), 10), 'booked');         // visible when logged out too

  // owner blocks 12h; cannot block an hour that is already booked
  assert.equal((await api.post(`/api/owner/turfs/${T1}/blocks`).set(authz(ownerTok)).send({ date: TOMORROW, hours: [12] })).status, 200);
  av = await slots(T1, TOMORROW, b.token);
  assert.equal(hourStatus(av, 12), 'unavailable');
  assert.equal(av.slots.find((s) => s.hour === 12).blocked, true);
  assert.equal((await api.post(`/api/owner/turfs/${T1}/blocks`).set(authz(ownerTok)).send({ date: TOMORROW, hours: [11] })).status, 409);
  assert.equal((await book(b.token, T1, TOMORROW, [12])).status, 409);

  // a hold shows as "held" to others but as available to the person holding it
  assert.equal((await api.post(`/api/turfs/${T1}/hold`).set(authz(b.token)).send({ date: TOMORROW, hours: [14, 15] })).status, 200);
  assert.equal(hourStatus(await slots(T1, TOMORROW, a.token), 14), 'held');
  assert.equal(hourStatus(await slots(T1, TOMORROW, b.token), 14), 'available');
  assert.equal((await book(a.token, T1, TOMORROW, [15])).status, 409);                                 // cannot book what someone else holds
  assert.equal((await api.post(`/api/turfs/${T1}/hold`).set(authz(a.token)).send({ date: TOMORROW, hours: [15] })).status, 409);
  await pool.query("UPDATE slot_holds SET expires_at = now() - interval '1 second'");                    // hold times out
  assert.equal(hourStatus(await slots(T1, TOMORROW, a.token), 14), 'available');
  assert.equal((await book(a.token, T1, TOMORROW, [15])).status, 201);

  // owner unblocks; customer cancels -> slots come back
  await api.post(`/api/owner/turfs/${T1}/unblock`).set(authz(ownerTok)).send({ date: TOMORROW, hours: [12] });
  assert.equal(hourStatus(await slots(T1, TOMORROW, b.token), 12), 'available');
  assert.equal((await api.post(`/api/bookings/${r.body.id}/cancel`).set(authz(a.token))).status, 200);
  av = await slots(T1, TOMORROW, b.token);
  assert.equal(hourStatus(av, 10), 'available');
  assert.equal(hourStatus(av, 11), 'available');
  assert.equal((await book(b.token, T1, TOMORROW, [10, 11])).status, 201);
});

test('booking validation: consecutive hours, 1 to 4 hours, operating hours, past, date range, sport', async () => {
  const hour = ist().hour;
  const cases = [
    ['non-consecutive', T1, TOMORROW, [10, 12], 400], ['5 hours', T24, TOMORROW, [1, 2, 3, 4, 5], 400], ['empty', T1, TOMORROW, [], 400],
    ['letters', T1, TOMORROW, ['x'], 400], ['decimal', T1, TOMORROW, [10.5], 400], ['duplicate hour', T1, TOMORROW, [10, 10], 400],
    ['before opening', T1, TOMORROW, [5], 400], ['at closing time', T1, TOMORROW, [23], 400], ['spans closing', T1, TOMORROW, [22, 23], 400],
    ['yesterday', T24, plus(TODAY, -1), [10], 400], ['bad date', T1, '2027-13-45', [10], 400], ['not a date', T1, 'tomorrow', [10], 400],
    ['91 days ahead', T24, plus(TODAY, 91), [10], 400], ['wrong sport', T1, TOMORROW, [10], 400, { sport: 'Chess' }],
    ['missing turf', 99999, TOMORROW, [10], 404],
  ];
  for (const [label, turf, date, hours, want, extra] of cases) {
    const u = await newUser('V');
    assert.equal((await book(u.token, turf, date, hours, extra)).status, want, label);
  }
  // the current hour is already in progress: not bookable. The next hour is (unless it is the last hour of the day)
  const u = await newUser('P');
  assert.equal((await book(u.token, T24, TODAY, [hour])).status, 400, 'current hour');
  if (hour < 23) assert.equal((await book(u.token, T24, TODAY, [hour + 1])).status, 201, 'next hour');
  // valid edge cases
  const v = await newUser('E');
  assert.equal((await book(v.token, T1, TOMORROW, [22])).status, 201, 'last hour of a 6-23 turf');
  assert.equal((await book(v.token, T1, TOMORROW, [6])).status, 201, 'first hour');
  const w = await newUser('E2');
  assert.equal((await book(w.token, T24, TOMORROW, [23])).status, 201, '24h turf, 11pm');
  assert.equal((await book(w.token, T24, TOMORROW, [0, 1, 2, 3])).status, 201, 'midnight, 4 hours');
  assert.equal((await book(w.token, T24, plus(TODAY, 90), [5])).status, 201, 'exactly 90 days ahead');
  // overlapping bookings are refused
  const o1 = await newUser('O1'), o2 = await newUser('O2');
  assert.equal((await book(o1.token, T24, TOMORROW, [10, 11])).status, 201);
  assert.equal((await book(o2.token, T24, TOMORROW, [11, 12])).status, 409);
  assert.equal((await book(o2.token, T24, TOMORROW, [9, 10])).status, 409);
  assert.equal((await book(o2.token, T24, TOMORROW, [12])).status, 201);
});

test('five people booking the same slot at the same instant: exactly one wins', async () => {
  const users = await Promise.all([1, 2, 3, 4, 5].map((i) => newUser('R' + i)));
  const res = await Promise.all(users.map((u) => book(u.token, T24, TOMORROW, [15, 16])));
  assert.deepEqual(res.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
  assert.equal((await pool.query('SELECT COUNT(*)::int c FROM booking_slots WHERE turf_id=$1 AND day=$2 AND hour IN (15,16)', [T24, TOMORROW])).rows[0].c, 2);
});

test('hold limits: at most 8 slots on hold per person; re-holding your own slots is fine', async () => {
  const u = await newUser('H'), other = await newUser('H2');
  const hold = (t, date, hours) => api.post(`/api/turfs/${T24}/hold`).set(authz(t)).send({ date, hours });
  assert.equal((await hold(u.token, plus(TODAY, 2), [1, 2, 3, 4])).status, 200);
  assert.equal((await hold(u.token, plus(TODAY, 3), [1, 2, 3, 4])).status, 200);
  assert.equal((await hold(u.token, plus(TODAY, 4), [1])).status, 429);
  assert.equal((await hold(u.token, plus(TODAY, 2), [1, 2, 3, 4])).status, 200);          // same slots again: no extra capacity used
  assert.equal((await hold(other.token, plus(TODAY, 2), [3])).status, 409);               // someone else's hold
});

test('prices: evening peak, early morning, weekend, exact rounding to 10 rupees', async () => {
  let sat = TODAY; while (dow(sat) !== 6) sat = plus(sat, 1);
  const mon = (() => { let d = plus(sat, 2); return d; })();
  assert.equal(dow(mon), 1);
  const price = async (date, h) => (await slots(T24, date)).slots.find((s) => s.hour === h).price;
  assert.equal(await price(mon, 12), 1000);
  assert.equal(await price(mon, 19), 1250);
  assert.equal(await price(mon, 8), 900);
  assert.equal(await price(sat, 12), 1150);
  assert.equal(await price(sat, 19), 1440);
  assert.equal(await price(sat, 8), 1040);                       // 1035 rounds up, deterministically
  // the booking total uses the same prices
  const u = await newUser('Price');
  const r = await book(u.token, T24, mon, [18, 19]);
  assert.equal(r.status, 201);
  assert.equal(r.body.subtotal, 2500);
  assert.equal(r.body.platformFee, 75);
  assert.equal(r.body.amount, 2575);
});

// ===================================================== SEARCH FILTERS =====================================================
test('search by date / period / "available now" only returns turfs that really have a free slot', async () => {
  const { hour } = ist();
  const A = await addTurf('Filter Free', 0, 24, 12.9, 77.6);
  const B = await addTurf('Filter Full', 0, 24, 12.9, 77.6);
  await pool.query(`INSERT INTO blocked_slots(turf_id,day,hour) SELECT $1,$2::date,g FROM generate_series(0,23) g`, [B, TOMORROW]);
  const names = async (qs) => (await api.get('/api/turfs?' + qs)).body.map((t) => t.name);
  for (const period of ['', '&period=Morning', '&period=Afternoon', '&period=Evening']) {
    const got = await names(`date=${TOMORROW}${period}&q=Filter`);
    assert.deepEqual(got, ['Filter Free'], 'fully blocked day must be excluded: ' + period);
  }
  // Morning only blocked on B for today: afternoon/evening still free
  await pool.query('DELETE FROM blocked_slots WHERE turf_id=$1', [B]);
  await pool.query(`INSERT INTO blocked_slots(turf_id,day,hour) SELECT $1,$2::date,g FROM generate_series(0,11) g`, [B, plus(TODAY, 2)]);
  assert.deepEqual((await names(`date=${plus(TODAY, 2)}&period=Morning&q=Filter`)).sort(), ['Filter Free']);
  assert.deepEqual((await names(`date=${plus(TODAY, 2)}&period=Evening&q=Filter`)).sort(), ['Filter Free', 'Filter Full']);

  // "Available now" = a free slot starting within the next 3 hours (from the next full hour)
  await pool.query('DELETE FROM blocked_slots WHERE turf_id=$1', [B]);
  await pool.query(`INSERT INTO blocked_slots(turf_id,day,hour) SELECT $1,$2::date,g FROM generate_series(0,23) g`, [B, TODAY]);
  const now = await names('availableNow=true&q=Filter');
  const windowHasHours = hour + 1 <= 23;
  assert.deepEqual(now, windowHasHours ? ['Filter Free'] : [], 'availableNow at ' + hour + 'h');

  // today + Morning: only free if the morning is not over yet
  const morningToday = await names(`date=${TODAY}&period=Morning&q=Filter`);
  assert.equal(morningToday.includes('Filter Free'), hour + 1 <= 11);
  assert.deepEqual(await names(`date=${plus(TODAY, -1)}&q=Filter`), [], 'past date');
  assert.equal((await api.get('/api/turfs?date=not-a-date')).status, 400);
  assert.equal(A > 0, true);
});

test('"next available slots" on turf cards are the first 3 free hours, today else tomorrow', async () => {
  const { hour } = ist();
  const id = await addTurf('Next Slots Turf', 6, 23, 12.95, 77.6);
  const get = async () => (await api.get(`/api/turfs/${id}`)).body;
  const firstFree = Math.max(6, hour + 1);
  let t = await get();
  if (firstFree <= 22) {
    assert.equal(t.nextLabel, 'Today');
    assert.deepEqual(t.nextSlots, [firstFree, firstFree + 1, firstFree + 2].filter((h) => h <= 22));
    // book the first one -> the list moves on
    await pool.query(`INSERT INTO blocked_slots(turf_id,day,hour) VALUES ($1,$2,$3)`, [id, TODAY, firstFree]);
    t = await get();
    assert.equal(t.nextSlots[0], firstFree + 1);
  }
  // block everything left today -> tomorrow's first three
  await pool.query(`INSERT INTO blocked_slots(turf_id,day,hour) SELECT $1,$2::date,g FROM generate_series(6,22) g ON CONFLICT DO NOTHING`, [id, TODAY]);
  t = await get();
  assert.equal(t.nextLabel, 'Tomorrow');
  assert.deepEqual(t.nextSlots, [6, 7, 8]);
  await pool.query(`INSERT INTO blocked_slots(turf_id,day,hour) SELECT $1,$2::date,g FROM generate_series(6,22) g ON CONFLICT DO NOTHING`, [id, TOMORROW]);
  t = await get();
  assert.deepEqual([t.nextLabel, t.nextSlots], ['', []]);
});

// ===================================================== LOCATION =====================================================
const rad = (x) => (x * Math.PI) / 180;
const hav = (la1, lo1, la2, lo2) => {
  const a = Math.sin(rad(la2 - la1) / 2) ** 2 + Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(rad(lo2 - lo1) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
};

test('near me: distances match an independent haversine, sorted nearest first, radius and limit respected', async () => {
  const places = { Koramangala: [12.9352, 77.6245], Whitefield: [12.9698, 77.7500], Chennai: [13.0827, 80.2707], Mumbai: [19.0760, 72.8777], Delhi: [28.6139, 77.2090], Kolkata: [22.5726, 88.3639], Leh: [34.1526, 77.5771] };
  for (const [name, [la, lo]] of Object.entries(places)) await addTurf('Geo ' + name, 6, 22, la, lo);
  await pool.query(`INSERT INTO turfs(owner_id,name,city,state,address,sports,price_per_hour,status,pincode) VALUES ($1,'Geo NoLocation','Bengaluru','Karnataka','Some address 1',ARRAY['Football'],500,'approved','560001')`, [ownerId]);
  const me = [12.9352, 77.6245];
  const res = await api.get(`/api/turfs?lat=${me[0]}&lng=${me[1]}&sort=nearby&q=Geo`);
  assert.equal(res.status, 200);
  const list = res.body;
  assert.equal(list.length, Object.keys(places).length);            // the turf with no location is not listed as "nearby"
  assert.ok(!list.some((t) => t.name === 'Geo NoLocation'));
  assert.equal(list[0].name, 'Geo Koramangala');
  for (const t of list) {
    const expected = hav(me[0], me[1], t.lat, t.lng);
    assert.ok(Math.abs(t.distanceKm - expected) <= 0.06, `${t.name}: api ${t.distanceKm} vs ${expected.toFixed(2)}`);
  }
  const d = list.map((t) => t.distanceKm);
  assert.deepEqual(d, [...d].sort((a, b) => a - b));
  // well known distances (sanity against reality, within 1%): Bengaluru-Chennai ~ 290 km, Delhi-Mumbai ~ 1150 km
  const fromDelhi = (await api.get('/api/turfs?lat=28.6139&lng=77.2090&sort=nearby&q=Geo Mumbai')).body[0].distanceKm;
  assert.ok(Math.abs(fromDelhi - 1153) < 15, 'Delhi-Mumbai ' + fromDelhi);
  const toChennai = list.find((t) => t.name === 'Geo Chennai').distanceKm;
  assert.ok(toChennai > 280 && toChennai < 300, 'Bengaluru-Chennai ' + toChennai);

  // radius boundary
  const wf = list.find((t) => t.name === 'Geo Whitefield').distanceKm;
  const within = async (r) => (await api.get(`/api/turfs?lat=${me[0]}&lng=${me[1]}&sort=nearby&radiusKm=${r}&q=Geo`)).body.map((t) => t.name);
  assert.ok(!(await within(Math.floor(wf))).includes('Geo Whitefield'));
  assert.ok((await within(Math.ceil(wf) + 1)).includes('Geo Whitefield'));
  assert.deepEqual(await within(5), ['Geo Koramangala']);
  assert.equal((await api.get(`/api/turfs?lat=${me[0]}&lng=${me[1]}&sort=nearby&limit=2&q=Geo`)).body.length, 2);

  // plain browsing with a location keeps turfs that have none (distance is just empty)
  const plain = (await api.get(`/api/turfs?lat=${me[0]}&lng=${me[1]}&q=Geo`)).body;
  assert.equal(plain.length, Object.keys(places).length + 1);
  assert.equal(plain.find((t) => t.name === 'Geo NoLocation').distanceKm, null);
  assert.ok(plain.find((t) => t.name === 'Geo Leh').distanceKm > 2000);
});

test('near me: odd but valid positions work; invalid ones are rejected', async () => {
  const ok = async (qs) => (await api.get('/api/turfs?' + qs)).status;
  assert.equal(await ok('lat=0&lng=0&sort=nearby'), 200);              // (0,0) is a real place, not "missing"
  assert.equal(await ok('lat=90&lng=0&sort=nearby'), 200);             // pole
  assert.equal(await ok('lat=-33.86&lng=151.2&sort=nearby&radiusKm=50'), 200);
  assert.equal(await ok('lat=37.42&lng=-122.08&sort=nearby&radiusKm=50'), 200);   // emulator default (California)
  assert.deepEqual((await api.get('/api/turfs?lat=37.42&lng=-122.08&sort=nearby&radiusKm=50')).body, []);
  for (const bad of ['lat=12.9', 'lng=77.6', 'lat=&lng=', 'lat=abc&lng=77', 'lat=91&lng=0', 'lat=0&lng=181', 'lat=NaN&lng=1'])
    assert.equal(await ok(bad), 400, bad);
  assert.equal(await ok('sort=nearby'), 200);                           // no location: falls back to rating order, no crash
  assert.equal(await ok('lat=12.9&lng=77.6&sort=nearby&radiusKm=abc'), 200);
});

// ===================================================== REVIEWS =====================================================
async function playedBooking(userId, turfId, hoursAgo = 3) {
  await pool.query(
    `INSERT INTO bookings(code,turf_id,user_id,sport,day,start_hour,end_hour,subtotal,platform_fee,commission,amount,payment_method,payment_status,status)
     VALUES ($1,$2,$3,'Football',(now() AT TIME ZONE 'Asia/Kolkata')::date - 2, 9, 10, 1000,30,100,1030,'Pay at turf','pay_at_turf','confirmed')`, ['RV' + Math.random().toString(36).slice(2, 9), turfId, userId]);
}

test('reviews: only people who played can review; one per person (edit), ratings validated, averages exact', async () => {
  const id = await addTurf('Review Turf', 6, 23, 13.0, 77.7);
  const a = await newUser('Alice'), b = await newUser('Bob'), c = await newUser('Cara');
  const post = (t, body) => api.post(`/api/turfs/${id}/reviews`).set(authz(t)).send(body);
  assert.equal((await api.post(`/api/turfs/${id}/reviews`).send({ rating: 5 })).status, 401);
  assert.equal((await post(a.token, { rating: 5 })).status, 403, 'never played');
  assert.equal((await book(a.token, id, TOMORROW, [10])).status, 201);
  assert.equal((await post(a.token, { rating: 5 })).status, 403, 'booked but game is in the future');
  let sum = await api.get(`/api/turfs/${id}/reviews/summary`).set(authz(a.token));
  assert.equal(sum.body.canReview, false);

  await playedBooking(a.id, id); await playedBooking(b.id, id); await playedBooking(c.id, id);
  sum = await api.get(`/api/turfs/${id}/reviews/summary`).set(authz(a.token));
  assert.equal(sum.body.canReview, true);
  for (const bad of [0, 6, 'x', 2.5, null, -1]) assert.equal((await post(a.token, { rating: bad })).status, 400, 'rating ' + bad);

  assert.equal((await post(a.token, { rating: 5, comment: '  Great\u0000 pitch!  ' })).status, 201);
  assert.equal((await post(b.token, { rating: 4, comment: 'Good' })).status, 201);
  assert.equal((await post(c.token, { rating: 2, comment: '' })).status, 201);
  let turf = (await api.get(`/api/turfs/${id}`)).body;
  assert.equal(turf.reviews, 3);
  assert.equal(turf.rating, 3.7);                                           // (5+4+2)/3 = 3.666 -> 3.7
  assert.equal((await post(c.token, { rating: 3, comment: 'Better on second visit' })).status, 200);   // edit, not a second review
  turf = (await api.get(`/api/turfs/${id}`)).body;
  assert.equal(turf.reviews, 3);
  assert.equal(turf.rating, 4);

  sum = await api.get(`/api/turfs/${id}/reviews/summary`).set(authz(c.token));
  assert.deepEqual(sum.body.breakdown, { 1: 0, 2: 0, 3: 1, 4: 1, 5: 1 });
  assert.equal(sum.body.count, 3);
  assert.equal(sum.body.average, 4);
  assert.equal(sum.body.myReview.rating, 3);
  const list = (await api.get(`/api/turfs/${id}/reviews`).set(authz(a.token))).body;
  assert.equal(list.length, 3);
  assert.equal(list.filter((r) => r.mine).length, 1);
  assert.equal(list.find((r) => r.mine).userName, 'Alice');
  assert.equal(list.find((r) => r.comment.startsWith('Great')).comment, 'Great pitch!');   // control characters removed
  assert.ok(list.find((r) => r.comment.startsWith('Better')).edited);
  assert.ok(!JSON.stringify(list).includes('user_id'));

  // owner reply: only the owner of THIS turf
  const rid = list.find((r) => r.userName === 'Alice').id;
  const other = await newUser('Other Owner', { role: 'owner', phone: '9111111111', businessName: 'Other Sports' });
  await api.post(`/api/admin/owners/${other.id}/approve`).set(authz(admin));
  const otherTok = (await api.post('/api/auth/google').send({ idToken: tok(other.email, 'Other Owner'), mode: 'login' })).body.token;
  assert.equal((await api.post(`/api/reviews/${rid}/reply`).set(authz(otherTok)).send({ reply: 'hello there' })).status, 404);
  assert.equal((await api.post(`/api/reviews/${rid}/reply`).set(authz(a.token)).send({ reply: 'hello there' })).status, 403);
  assert.equal((await api.post(`/api/reviews/${rid}/reply`).set(authz(ownerTok)).send({ reply: 'x' })).status, 400);
  pushes.length = 0;
  await pool.query('INSERT INTO device_tokens(user_id,token) VALUES ($1,$2)', [a.id, 'tok-alice-'.padEnd(40, 'x')]);
  assert.equal((await api.post(`/api/reviews/${rid}/reply`).set(authz(ownerTok)).send({ reply: 'Thanks Alice, see you soon!' })).status, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(pushes.some((m) => /owner replied/.test(m.title)));
  assert.equal((await api.get(`/api/turfs/${id}/reviews`)).body.find((r) => r.id === rid).ownerReply, 'Thanks Alice, see you soon!');
  assert.ok((await api.get('/api/reviews/owner').set(authz(ownerTok))).body.some((r) => r.id === rid));
  assert.equal((await api.get('/api/reviews/owner').set(authz(a.token))).status, 403);

  // delete: author or admin only; ratings recalculated
  const bobRid = list.find((r) => r.userName === 'Bob').id;
  assert.equal((await api.post(`/api/reviews/${bobRid}/delete`).set(authz(a.token))).status, 403);
  assert.equal((await api.post(`/api/reviews/${bobRid}/delete`).set(authz(admin))).status, 200);
  turf = (await api.get(`/api/turfs/${id}`)).body;
  assert.equal(turf.reviews, 2);
  assert.equal(turf.rating, 4);                                              // (5+3)/2
  assert.equal((await api.post(`/api/reviews/${rid}/delete`).set(authz(a.token))).status, 200);
  assert.equal((await api.post(`/api/reviews/${list.find((r) => r.mine === false && r.userName === 'Cara').id}/delete`).set(authz(c.token))).status, 200);
  turf = (await api.get(`/api/turfs/${id}`)).body;
  assert.equal(turf.reviews, 0);
  assert.equal(turf.rating, 0);
  assert.equal((await api.post('/api/reviews/999999/delete').set(authz(admin))).status, 404);
});

test('reviews: the owner is notified of a new review; deleted accounts show as "Deleted user"', async () => {
  const id = await addTurf('Review Turf 2', 6, 23, 13.0, 77.7);
  const u = await newUser('Dana');
  await playedBooking(u.id, id);
  await pool.query('INSERT INTO device_tokens(user_id,token) VALUES ($1,$2)', [ownerId, 'tok-owner2-'.padEnd(40, 'x')]);
  pushes.length = 0;
  assert.equal((await api.post(`/api/turfs/${id}/reviews`).set(authz(u.token)).send({ rating: 5, comment: 'Superb' })).status, 201);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(pushes.some((m) => /New review/.test(m.title) && /Dana rated Review Turf 2 5\/5/.test(m.body)));
  // editing does not spam the owner
  pushes.length = 0;
  await api.post(`/api/turfs/${id}/reviews`).set(authz(u.token)).send({ rating: 4, comment: 'Superb, mostly' });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pushes.length, 0);
  // account deletion keeps the review but anonymises the name
  await pool.query("UPDATE bookings SET status='cancelled' WHERE user_id=$1", [u.id]);
  await api.post('/api/me/delete').set(authz(u.token)).send({ idToken: tok(u.email, 'Dana') });
  const list = (await api.get(`/api/turfs/${id}/reviews`)).body;
  assert.equal(list[0].userName, 'Deleted user');
  assert.equal(list[0].userPicture, '');
});
