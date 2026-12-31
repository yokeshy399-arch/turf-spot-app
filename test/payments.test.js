// End-to-end tests against a real Postgres with a stubbed Razorpay client.
// Run:  DATABASE_URL=postgres://postgres:postgres@localhost:5432/turfspot_test npm test
process.env.NODE_ENV = 'test';
process.env.ROUTE_ENABLED = 'false'; // these suites test other features; Route has its own suite (route.test.js)
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.ADMIN_EMAIL = 'admin@example.com';
process.env.RAZORPAY_KEY_ID = 'rzp_test_unit';
process.env.RAZORPAY_KEY_SECRET = 'unit_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_unit';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/turfspot_test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');

const { pool } = require('../src/db');
const rz = require('../src/razorpay');
const app = require('../src/server');
const { nowIST, addDays } = require('../src/util');

// ---- Razorpay stub ----
let seq = 0;
const payments = {}; // id -> entity
const refunds = [];
rz.setClient({
  orders: {
    create: async (o) => ({ id: `order_T${++seq}abcdef`, amount: o.amount, currency: o.currency }),
    fetchPayments: async (orderId) => ({ items: Object.values(payments).filter((p) => p.order_id === orderId) }),
  },
  payments: {
    fetch: async (id) => { if (!payments[id]) throw new Error('not found'); return payments[id]; },
    capture: async (id) => { payments[id].status = 'captured'; return payments[id]; },
    refund: async (id, body) => { const r = { id: `rfnd_${refunds.length + 1}abcdef`, status: 'processed', payment_id: id, amount: body.amount }; refunds.push(r); return r; },
  },
});
const pay = (orderId, amount, status = 'captured') => {
  const id = `pay_P${++seq}abcdef`;
  payments[id] = { id, order_id: orderId, amount, currency: 'INR', status };
  return id;
};
const sig = (o, p) => rz.hmac(process.env.RAZORPAY_KEY_SECRET, `${o}|${p}`);

const api = request(app);
const DAY = addDays(nowIST().date, 3);
let A, B, owner; // tokens

// Fake Google: the "ID token" is just a marker string that the stubbed verifier maps to a profile.
const google = require('../src/google');
google.setVerifier(async (t) => {
  const m = /^FAKE\|([^|]+)\|(.+?)x*$/.exec(t);
  if (!m) throw new Error('bad token');
  return { sub: `sub-${m[1]}`, email: m[1], name: m[2], picture: '' };
});
const gtoken = (email, name) => `FAKE|${email}|${name}`.padEnd(150, 'x');
async function login(email, name, role = 'customer') {
  const v = await api.post('/api/auth/google').send({ idToken: gtoken(email, name), mode: 'register', role });
  assert.ok(v.status === 200 || v.status === 201, JSON.stringify(v.body));
  return v.body.token;
}
const authz = (t) => ({ Authorization: `Bearer ${t}` });

test.before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query("INSERT INTO cities(name,state) VALUES ('Bengaluru','Karnataka')");
  const o = await pool.query("INSERT INTO users(name,phone,role) VALUES ('Own','9000000001','owner') RETURNING id");
  await pool.query(
    `INSERT INTO turfs(owner_id,name,city,state,address,sports,price_per_hour,status,open_hour,close_hour,pincode)
     VALUES ($1,'Test Turf','Bengaluru','Karnataka','Some street 1',ARRAY['Football'],1000,'approved',6,23,'560001')`, [o.rows[0].id]);
  A = await login('alice@example.com', 'Alice');
  B = await login('bob@example.com', 'Bob');
});
test.after(async () => { await pool.end(); });

const order = (t, hours) => api.post('/api/payments/order').set(authz(t)).send({ turfId: 1, date: DAY, hours, sport: 'Football' });

test('cannot fabricate a paid booking through POST /bookings', async () => {
  for (const m of ['UPI', 'Card', 'Net Banking', 'Razorpay']) {
    const r = await api.post('/api/bookings').set(authz(A)).send({ turfId: 1, date: DAY, hours: [10], sport: 'Football', paymentMethod: m });
    assert.equal(r.status, 400, m);
  }
});

test('order -> verify creates exactly one paid booking (idempotent) and rejects tampering', async () => {
  const o = await order(A, [10, 11]);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  assert.equal(o.body.keyId, 'rzp_test_unit');
  assert.ok(o.body.amount > 0 && o.body.amount % 100 === 0);

  // bad signature
  const pid = pay(o.body.orderId, o.body.amount);
  let r = await api.post('/api/payments/verify').set(authz(A)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: 'a'.repeat(64) });
  assert.equal(r.status, 400);
  // someone else cannot use my order
  r = await api.post('/api/payments/verify').set(authz(B)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: sig(o.body.orderId, pid) });
  assert.equal(r.status, 404);
  // payment with the wrong amount (valid signature) is refused
  const cheap = pay(o.body.orderId, 100);
  r = await api.post('/api/payments/verify').set(authz(A)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: cheap, razorpay_signature: sig(o.body.orderId, cheap) });
  assert.equal(r.status, 400);
  // unpaid payment (status created) refused
  const unpaid = pay(o.body.orderId, o.body.amount, 'created');
  r = await api.post('/api/payments/verify').set(authz(A)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: unpaid, razorpay_signature: sig(o.body.orderId, unpaid) });
  assert.equal(r.status, 402);

  // good
  r = await api.post('/api/payments/verify').set(authz(A)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: sig(o.body.orderId, pid) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.paymentStatus, 'paid');
  assert.equal(r.body.status, 'confirmed');
  assert.equal(r.body.amount * 100, o.body.amount);
  const again = await api.post('/api/payments/verify').set(authz(A)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: sig(o.body.orderId, pid) });
  assert.equal(again.body.id, r.body.id);
  assert.equal((await pool.query('SELECT COUNT(*)::int c FROM bookings')).rows[0].c, 1);

  // slot is now taken
  const av = await api.get(`/api/turfs/1/availability?date=${DAY}`).set(authz(B));
  assert.equal(av.body.slots.find((s) => s.hour === 10).status, 'booked');
  const o2 = await order(B, [11]);
  assert.equal(o2.status, 409);

  // cancel >24h before -> full refund, sent to Razorpay
  const c = await api.post(`/api/bookings/${r.body.id}/cancel`).set(authz(A));
  assert.equal(c.status, 200);
  assert.equal(c.body.refund, r.body.amount);
  assert.equal(c.body.refundStatus, 'processed');
  assert.equal(refunds.at(-1).amount, o.body.amount);
  assert.equal(refunds.at(-1).payment_id, pid);
});

test('webhook: signature required, fulfils orders when the app never calls verify, is idempotent', async () => {
  const o = await order(A, [14]);
  const pid = pay(o.body.orderId, o.body.amount);
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: pid, order_id: o.body.orderId, amount: o.body.amount } } } });

  let r = await api.post('/api/payments/webhook').set('content-type', 'application/json').set('x-razorpay-signature', 'f'.repeat(64)).send(body);
  assert.equal(r.status, 400);
  const good = rz.hmac('whsec_unit', body);
  for (let i = 0; i < 2; i++) {
    r = await api.post('/api/payments/webhook').set('content-type', 'application/json').set('x-razorpay-signature', good).send(body);
    assert.equal(r.status, 200);
  }
  const n = (await pool.query("SELECT COUNT(*)::int c FROM bookings WHERE razorpay_order_id=$1", [o.body.orderId])).rows[0].c;
  assert.equal(n, 1);
  const st = await api.get(`/api/payments/orders/${o.body.orderId}`).set(authz(A));
  assert.equal(st.body.status, 'paid');
  assert.equal(st.body.booking.paymentStatus, 'paid');
});

test('status polling reconciles a payment even without webhook', async () => {
  const o = await order(B, [16]);
  pay(o.body.orderId, o.body.amount);
  const st = await api.get(`/api/payments/orders/${o.body.orderId}`).set(authz(B));
  assert.equal(st.body.status, 'paid');
});

test('slot lost while paying -> customer is auto-refunded in full, no double booking', async () => {
  const o = await order(A, [18]);
  // hold expires, another customer grabs the slot (pay at turf)
  await pool.query('UPDATE slot_holds SET expires_at = now() - interval \'1 minute\'');
  const other = await api.post('/api/bookings').set(authz(B)).send({ turfId: 1, date: DAY, hours: [18], sport: 'Football', paymentMethod: 'Pay at turf' });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  const before = refunds.length;
  const pid = pay(o.body.orderId, o.body.amount);
  const r = await api.post('/api/payments/verify').set(authz(A)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: sig(o.body.orderId, pid) });
  assert.equal(r.status, 409);
  assert.equal(refunds.length, before + 1);
  assert.equal(refunds.at(-1).amount, o.body.amount);
  assert.equal((await pool.query('SELECT COUNT(*)::int c FROM booking_slots WHERE hour=18 AND day=$1', [DAY])).rows[0].c, 1);
});

test('two people cannot hold/pay the same slot at the same time', async () => {
  const [x, y] = await Promise.all([order(A, [20]), order(B, [20])]);
  assert.deepEqual([x.status, y.status].sort(), [201, 409]);
});

test('security: tokens and roles', async () => {
  assert.equal((await api.post('/api/payments/order').send({})).status, 401);
  assert.equal((await api.get('/api/admin/stats').set(authz(A))).status, 403);
  assert.equal((await api.get('/api/owner/bookings').set(authz(A))).status, 403);
  const jwt = require('jsonwebtoken');
  const forged = jwt.sign({ id: 1, role: 'admin', tv: 0 }, 'wrong-secret', { issuer: 'turfspot-api' });
  assert.equal((await api.get('/api/me').set(authz(forged))).status, 401);
  const noIssuer = jwt.sign({ id: 1, role: 'admin', tv: 0 }, process.env.JWT_SECRET);
  assert.equal((await api.get('/api/me').set(authz(noIssuer))).status, 401);
  assert.equal((await api.post('/api/auth/logout-all').set(authz(B))).status, 200);
  assert.equal((await api.get('/api/me').set(authz(B))).status, 401);
});
