// Legal pages, device tokens + push notifications, reminders and account deletion.
process.env.NODE_ENV = 'test';
process.env.ROUTE_ENABLED = 'false'; // these suites test other features; Route has its own suite (route.test.js)
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.SUPPORT_EMAIL = 'help@turfspot.test';
process.env.COMPANY_NAME = 'Test Sports Pvt Ltd';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/turfspot_test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { pool } = require('../src/db');
const google = require('../src/google');
const push = require('../src/push');
const notify = require('../src/services/notify');
const app = require('../src/server');
const { nowIST, addDays } = require('../src/util');

google.setVerifier(async (t) => {
  const m = /^FAKE\|([^|]+)\|(.+?)x*$/.exec(t);
  if (!m) throw new Error('bad token');
  return { sub: `sub-${m[1]}`, email: m[1], name: m[2], picture: '' };
});
const tok = (email, name = 'Someone') => `FAKE|${email}|${name}`.padEnd(150, 'x');
const api = request(app);
const authz = (t) => ({ Authorization: `Bearer ${t}` });
const reg = (email, name, body = {}) => api.post('/api/auth/google').send({ idToken: tok(email, name), mode: 'register', ...body });

// Fake FCM: records every push and can mark tokens as dead.
const sent = [];
let deadTokens = [];
push.setSender(async (tokens, msg) => { sent.push({ tokens, ...msg }); return tokens.filter((t) => deadTokens.includes(t)); });
const lastFor = (token) => sent.filter((s) => s.tokens.includes(token));

const TOKEN = (n) => `fcm-token-${n}-`.padEnd(60, 'z');
let admin, cust, owner, ownerId, custId, turfId;

test.before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query("INSERT INTO cities(name,state) VALUES ('Bengaluru','Karnataka')");
  admin = (await reg('admin@example.com', 'Admin')).body.token;
  const c = await reg('cust@example.com', 'Chris Customer');
  cust = c.body.token; custId = c.body.user.id;
  const o = await reg('owner@example.com', 'Olly', { role: 'owner', phone: '9876543210', businessName: 'Olly Sports' });
  ownerId = o.body.user.id;
  await api.post(`/api/admin/owners/${ownerId}/approve`).set(authz(admin));
  owner = (await api.post('/api/auth/google').send({ idToken: tok('owner@example.com', 'Olly'), mode: 'login' })).body.token;
  const t = await pool.query(
    `INSERT INTO turfs(owner_id,name,city,state,address,sports,price_per_hour,status,pincode,open_hour,close_hour,requires_approval)
     VALUES ($1,'Green Arena','Bengaluru','Karnataka','Some street 1',ARRAY['Football'],1000,'approved','560001',0,24,false) RETURNING id`, [ownerId]);
  turfId = t.rows[0].id;
});
test.after(async () => { await pool.end(); });

test('legal pages: public web pages + JSON for the app, company details from env', async () => {
  for (const d of ['privacy', 'terms', 'refund', 'delete-account']) {
    const w = await api.get(`/legal/${d}`);
    assert.equal(w.status, 200, d);
    assert.match(w.headers['content-type'], /html/);
    assert.match(w.text, /Test Sports Pvt Ltd/);
    assert.match(w.text, /help@turfspot\.test/);
    const j = await api.get(`/api/legal/${d}`);
    assert.equal(j.status, 200);
    assert.ok(j.body.sections.length >= 3 && j.body.title);
  }
  assert.match((await api.get('/legal/privacy')).text, /Razorpay/);
  assert.match((await api.get('/legal/refund')).text, /50% refund/);
  assert.equal((await api.get('/legal/nope')).status, 404);
  assert.equal((await api.get('/api/legal/contact')).body.supportEmail, 'help@turfspot.test');
});

test('device tokens: register, move to latest user, validate, unregister', async () => {
  assert.equal((await api.post('/api/devices').send({ token: TOKEN(1) })).status, 401);
  assert.equal((await api.post('/api/devices').set(authz(cust)).send({ token: 'short' })).status, 400);
  assert.equal((await api.post('/api/devices').set(authz(cust)).send({ token: TOKEN(1) })).status, 200);
  assert.equal((await api.post('/api/devices').set(authz(cust)).send({ token: TOKEN(1) })).status, 200); // idempotent
  assert.equal((await api.post('/api/devices').set(authz(owner)).send({ token: TOKEN(2) })).status, 200);
  // someone else logs in on the customer's phone: the token follows the newest user
  assert.equal((await api.post('/api/devices').set(authz(owner)).send({ token: TOKEN(1) })).status, 200);
  assert.equal((await pool.query('SELECT user_id FROM device_tokens WHERE token=$1', [TOKEN(1)])).rows[0].user_id, ownerId);
  assert.equal((await api.post('/api/devices').set(authz(cust)).send({ token: TOKEN(1) })).status, 200); // back to the customer
  // cannot unregister another user's token
  await api.post('/api/devices/unregister').set(authz(owner)).send({ token: TOKEN(1) });
  assert.equal((await pool.query('SELECT COUNT(*)::int c FROM device_tokens WHERE token=$1', [TOKEN(1)])).rows[0].c, 1);
  // the owner's phone token stays
  await api.post('/api/devices').set(authz(owner)).send({ token: TOKEN(3) });
  await api.post('/api/devices').set(authz(cust)).send({ token: TOKEN(4) });
});

test('push: booking created / accepted / declined / cancelled / turf approved reach the right person', async () => {
  const day = addDays(nowIST().date, 5);
  sent.length = 0;
  const b = await api.post('/api/bookings').set(authz(cust)).send({ turfId, date: day, hours: [10, 11], sport: 'Football', paymentMethod: 'Pay at turf' });
  assert.equal(b.status, 201);
  await new Promise((r) => setTimeout(r, 300));
  const toCust = lastFor(TOKEN(1)).concat(lastFor(TOKEN(4)));
  const toOwner = lastFor(TOKEN(2)).concat(lastFor(TOKEN(3)));
  assert.ok(toCust.some((m) => /Booking confirmed/.test(m.title) && /Green Arena/.test(m.body)));
  assert.ok(toOwner.some((m) => /New booking/.test(m.title) && /Chris Customer/.test(m.body)));
  assert.equal(String(toCust[0].data.bookingId), String(b.body.id));
  // the customer must not see the owner's notification
  assert.ok(!toCust.some((m) => /Chris Customer booked/.test(m.body)));

  // manual-approval turf: request -> accept
  await pool.query('UPDATE turfs SET requires_approval=true WHERE id=$1', [turfId]);
  sent.length = 0;
  const p = await api.post('/api/bookings').set(authz(cust)).send({ turfId, date: day, hours: [14], sport: 'Football', paymentMethod: 'Pay at turf' });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(sent.some((m) => /Request sent/.test(m.title)));
  assert.ok(sent.some((m) => /New booking request/.test(m.title)));
  sent.length = 0;
  await api.post(`/api/owner/bookings/${p.body.id}/accept`).set(authz(owner));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(sent.some((m) => /Booking confirmed/.test(m.title) && m.tokens.includes(TOKEN(1))));

  // decline another one
  const p2 = await api.post('/api/bookings').set(authz(cust)).send({ turfId, date: day, hours: [16], sport: 'Football', paymentMethod: 'Pay at turf' });
  sent.length = 0;
  await api.post(`/api/owner/bookings/${p2.body.id}/reject`).set(authz(owner));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(sent.some((m) => /declined/.test(m.title) && m.tokens.includes(TOKEN(1))));

  // customer cancels -> owner told
  sent.length = 0;
  await api.post(`/api/bookings/${b.body.id}/cancel`).set(authz(cust));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(sent.some((m) => /cancelled/.test(m.title) && m.tokens.includes(TOKEN(2))));

  // turf approval pushes to the owner
  const t2 = await pool.query(`INSERT INTO turfs(owner_id,name,city,state,address,sports,price_per_hour,status,pincode) VALUES ($1,'New Turf','Bengaluru','Karnataka','Addr 12345',ARRAY['Football'],500,'pending','560001') RETURNING id`, [ownerId]);
  sent.length = 0;
  await api.post(`/api/admin/turfs/${t2.rows[0].id}/approve`).set(authz(admin));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(sent.some((m) => /live/.test(m.title) && m.tokens.includes(TOKEN(2))));
  sent.length = 0;
  await api.post(`/api/admin/turfs/${t2.rows[0].id}/reject`).set(authz(admin)).send({ reason: 'Photos are blurry' });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(sent.some((m) => /not approved/.test(m.title) && /blurry/.test(m.body)));
});

test('push: dead tokens are cleaned up, and a failing sender never breaks a booking', async () => {
  deadTokens = [TOKEN(4)];
  await notify.sendReminders(); // no-op, just exercises code
  await push.notifyUser(custId, 'hello', 'world');
  assert.equal((await pool.query('SELECT COUNT(*)::int c FROM device_tokens WHERE token=$1', [TOKEN(4)])).rows[0].c, 0);
  deadTokens = [];
  push.setSender(async () => { throw new Error('FCM down'); });
  const day = addDays(nowIST().date, 6);
  const b = await api.post('/api/bookings').set(authz(cust)).send({ turfId: 1, date: day, hours: [9], sport: 'Football', paymentMethod: 'Pay at turf' });
  assert.equal(b.status, 201);
  push.setSender(async (tokens, msg) => { sent.push({ tokens, ...msg }); return []; });
});

test('reminders: sent once, only for confirmed games starting within 2 hours', async () => {
  const ist = nowIST();
  const soon = (ist.hour + 1) % 24;
  const day = ist.hour + 1 >= 24 ? addDays(ist.date, 1) : ist.date;
  await pool.query('DELETE FROM bookings');
  const mk = async (status, d, hour) => (await pool.query(
    `INSERT INTO bookings(code,turf_id,user_id,sport,day,start_hour,end_hour,subtotal,platform_fee,commission,amount,payment_method,payment_status,status,created_at)
     VALUES ($1,$2,$3,'Football',$4,$5,$6,1000,30,100,1030,'Pay at turf','pay_at_turf',$7, now() - interval '5 hours') RETURNING id`,
    ['R' + Math.random().toString(36).slice(2, 8), turfId, custId, d, hour, hour + 1, status])).rows[0].id;
  const soonId = await mk('confirmed', day, soon);
  await mk('pending', day, soon);                          // not confirmed
  await mk('confirmed', addDays(ist.date, 3), 10);         // too far away
  sent.length = 0;
  assert.equal(await notify.sendReminders(), 1);
  assert.equal(await notify.sendReminders(), 0);           // only once
  assert.ok(sent.some((m) => /Game time/.test(m.title) && String(m.data.bookingId) === String(soonId)));
});

test('account deletion: needs Google re-confirmation, blocked by upcoming bookings, then removes personal data', async () => {
  const day = addDays(nowIST().date, 7);
  await pool.query('DELETE FROM bookings'); // start clean (earlier tests left open pay-at-turf bookings, which are capped at 3 per user)
  // admin cannot delete
  assert.equal((await api.post('/api/me/delete').set(authz(admin)).send({ idToken: tok('admin@example.com') })).status, 403);
  // wrong Google account / missing token
  assert.equal((await api.post('/api/me/delete').set(authz(cust)).send({ idToken: tok('someone.else@example.com') })).status, 403);
  assert.equal((await api.post('/api/me/delete').set(authz(cust)).send({})).status, 400);

  // upcoming booking blocks the customer...
  const b = await api.post('/api/bookings').set(authz(cust)).send({ turfId, date: day, hours: [12], sport: 'Football', paymentMethod: 'Pay at turf' });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  let r = await api.post('/api/me/delete').set(authz(cust)).send({ idToken: tok('cust@example.com') });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /upcoming booking/);
  // ...and the owner of that turf too
  r = await api.post('/api/me/delete').set(authz(owner)).send({ idToken: tok('owner@example.com') });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Customers have/);

  // customer cancels, then deletes
  await api.post(`/api/bookings/${b.body.id}/cancel`).set(authz(cust));
  r = await api.post('/api/me/delete').set(authz(cust)).send({ idToken: tok('cust@example.com') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const u = (await pool.query('SELECT * FROM users WHERE id=$1', [custId])).rows[0];
  assert.equal(u.name, 'Deleted user');
  assert.equal(u.email, '');
  assert.equal(u.phone, null);
  assert.equal(u.google_sub, null);
  assert.equal(u.active, false);
  assert.ok(u.deleted_at);
  assert.equal((await pool.query('SELECT COUNT(*)::int c FROM device_tokens WHERE user_id=$1', [custId])).rows[0].c, 0);
  assert.equal((await api.get('/api/me').set(authz(cust))).status, 401);            // old token is dead
  assert.equal((await pool.query('SELECT COUNT(*)::int c FROM bookings WHERE user_id=$1', [custId])).rows[0].c >= 1, true); // records kept for accounting
  // admin cannot bring a deleted account back
  await api.patch(`/api/admin/users/${custId}`).set(authz(admin)).send({ active: true });
  assert.equal((await pool.query('SELECT active FROM users WHERE id=$1', [custId])).rows[0].active, false);
  // the same Google account can register again as a fresh account
  const again = await reg('cust@example.com', 'Chris Again');
  assert.equal(again.status, 201);
  assert.notEqual(again.body.user.id, custId);

  // owner: no upcoming bookings left -> deletion hides their turfs and removes uploads
  await pool.query("UPDATE bookings SET status='cancelled' WHERE status IN ('pending','confirmed')");
  r = await api.post('/api/me/delete').set(authz(owner)).send({ idToken: tok('owner@example.com') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await pool.query("SELECT COUNT(*)::int c FROM turfs WHERE owner_id=$1 AND status<>'rejected'", [ownerId])).rows[0].c, 0);
  assert.equal((await api.get('/api/turfs')).body.length, 0);
});
