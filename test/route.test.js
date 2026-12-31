// Razorpay Route: owner payout onboarding, split payments, refunds with reversal, dues. Razorpay and Google are stubbed.
process.env.NODE_ENV = 'test';
process.env.ROUTE_ENABLED = 'true';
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
const google = require('../src/google');
const push = require('../src/push');
const app = require('../src/server');
const { nowIST, addDays } = require('../src/util');

google.setVerifier(async (t) => {
  const m = /^FAKE\|([^|]+)\|(.+?)x*$/.exec(t);
  if (!m) throw new Error('bad token');
  return { sub: `sub-${m[1]}`, email: m[1], name: m[2], picture: '' };
});
const tok = (email, name = 'Someone') => `FAKE|${email}|${name}`.padEnd(150, 'x');
const pushes = [];
push.setSender(async (tokens, msg) => { pushes.push(msg); return []; });

// ---- Razorpay stub that records everything ----
let seq = 0, productStatus = 'under_review', failRefunds = 0, linkedAccount = null;
const calls = { orders: [], accounts: [], stakeholders: [], productReq: [], productEdit: [], reverse: [], refunds: [] };
const payments = {};
rz.setClient({
  accounts: { create: async (b) => { calls.accounts.push(b); linkedAccount = `acc_TEST${++seq}abcdefgh`; return { id: linkedAccount }; } },
  stakeholders: { create: async (acc, b) => { calls.stakeholders.push([acc, b]); return { id: 'sth_TESTabcdefgh' }; } },
  products: {
    requestProductConfiguration: async (acc, b) => { calls.productReq.push([acc, b]); return { id: 'acc_prd_TESTabcdefgh', activation_status: 'needs_clarification' }; },
    edit: async (acc, pid, b) => { calls.productEdit.push([acc, pid, b]); return { id: pid, activation_status: productStatus, requirements: [] }; },
    fetch: async (acc, pid) => ({ id: pid, activation_status: productStatus, requirements: productStatus === 'needs_clarification' ? [{ field_reference: 'settlements.ifsc_code', reason_code: 'invalid_ifsc' }] : [] }),
  },
  orders: {
    create: async (o) => { calls.orders.push(o); return { id: `order_R${++seq}abcdef`, amount: o.amount, currency: o.currency }; },
    fetchPayments: async (id) => ({ items: Object.values(payments).filter((p) => p.order_id === id) }),
  },
  payments: {
    fetch: async (id) => payments[id],
    capture: async (id) => { payments[id].status = 'captured'; return payments[id]; },
    refund: async (id, body) => { if (failRefunds > 0) { failRefunds--; throw new Error('bank said no'); } calls.refunds.push([id, body]); return { id: `rfnd_${calls.refunds.length}abcdef`, status: 'processed' }; },
    fetchTransfer: async () => ({ items: [{ id: 'trf_TESTabcdef', recipient: linkedAccount }] }),
  },
  transfers: { reverse: async (id, b) => { calls.reverse.push([id, b]); return { id: 'rvrsl_1' }; } },
});
const pay = (orderId, amount) => { const id = `pay_P${++seq}abcdef`; payments[id] = { id, order_id: orderId, amount, currency: 'INR', status: 'captured' }; return id; };
const sig = (o, p) => rz.hmac(process.env.RAZORPAY_KEY_SECRET, `${o}|${p}`);

const api = request(app);
const authz = (t) => ({ Authorization: `Bearer ${t}` });
const gAuth = (email, name, body = {}) => api.post('/api/auth/google').send({ idToken: tok(email, name), ...body });
const DAY = addDays(nowIST().date, 4);
let admin, owner, ownerId, cust, turfId, adminTurfId;

const FORM = {
  legalName: 'Olly Sports', businessType: 'proprietorship', pan: 'ABCDE1234F', street: '12 MG Road', city: 'Bengaluru', state: 'Karnataka', pin: '560001',
  accountNumber: '123456789012', confirmAccountNumber: '123456789012', ifsc: 'HDFC0001234', beneficiaryName: 'Olly Sports',
};
const saveBank = (body = {}, as = owner, email = 'owner@example.com') => api.post('/api/owner/payout').set(authz(as)).send({ ...FORM, idToken: tok(email), ...body });

const TURF = { name: 'Route Arena', city: 'Bengaluru', state: 'Karnataka', area: 'HSR', pincode: '560102', address: '27th Main, HSR Layout', sports: ['Football'], price: 1000, openHour: 0, closeHour: 24, lat: 12.91, lng: 77.64 };

test.before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query("INSERT INTO cities(name,state) VALUES ('Bengaluru','Karnataka')");
  admin = (await gAuth('admin@example.com', 'Admin', { mode: 'register' })).body.token;
  const o = await gAuth('owner@example.com', 'Olly', { mode: 'register', role: 'owner', phone: '9876543210', businessName: 'Olly Sports' });
  ownerId = o.body.user.id;
  await api.post(`/api/admin/owners/${ownerId}/approve`).set(authz(admin));
  owner = (await gAuth('owner@example.com', 'Olly', { mode: 'login' })).body.token;
  cust = (await gAuth('cust@example.com', 'Chris', { mode: 'register' })).body.token;
});
test.after(async () => { await pool.end(); });

test('owner must add bank details before registering a turf; the form is validated', async () => {
  const early = await api.post('/api/owner/turfs').set(authz(owner)).send(TURF);
  assert.equal(early.status, 400);
  assert.match(early.body.error, /bank details/);

  const st = await api.get('/api/owner/payout').set(authz(owner));
  assert.equal(st.body.status, 'none');
  assert.equal(st.body.routeEnabled, true);

  assert.equal((await api.post('/api/owner/payout').set(authz(owner)).send(FORM)).status, 400); // no Google confirmation
  assert.equal((await saveBank({}, owner, 'someone.else@example.com')).status, 403);            // wrong Google account
  assert.equal((await api.post('/api/owner/payout').set(authz(cust)).send(FORM)).status, 403);  // customers cannot
  for (const bad of [
    { pan: 'abc' }, { pan: 'ABCDE12345' }, { ifsc: 'HDFC1234567' }, { ifsc: 'hdfc' }, { accountNumber: '12ab', confirmAccountNumber: '12ab' },
    { confirmAccountNumber: '999999999999' }, { businessType: 'wizard' }, { state: 'Atlantis' }, { pin: '12' }, { legalName: '<script>' }, { gst: '12345' },
  ]) assert.equal((await saveBank(bad)).status, 400, JSON.stringify(bad));
  assert.equal(calls.accounts.length, 0, 'nothing may reach Razorpay when validation fails');
});

test('onboarding sends the details to Razorpay and never stores the account number or PAN', async () => {
  const r = await saveBank();
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.status, 'under_review');
  assert.equal(r.body.bankLast4, '9012');
  assert.equal(r.body.panLast4, '234F'.slice(-4));

  const acc = calls.accounts[0];
  assert.equal(acc.type, 'route');
  assert.equal(acc.legal_info.pan, 'ABCDE1234F');
  assert.equal(acc.profile.addresses.registered.state, 'KARNATAKA');
  assert.equal(acc.email, 'owner@example.com');
  assert.equal(acc.phone, '9876543210');
  assert.deepEqual(calls.productEdit[0][2].settlements, { account_number: '123456789012', ifsc_code: 'HDFC0001234', beneficiary_name: 'Olly Sports' });
  assert.equal(calls.productEdit[0][2].tnc_accepted, true);

  // secrets must not be anywhere in our database or in the API response
  const dump = JSON.stringify((await pool.query('SELECT * FROM owner_payouts')).rows) + JSON.stringify(r.body) + JSON.stringify((await pool.query('SELECT * FROM audit_log')).rows);
  assert.ok(!dump.includes('123456789012'), 'account number leaked');
  assert.ok(!dump.includes('ABCDE1234F'), 'PAN leaked');

  // saving again resumes (does not create a second linked account)
  assert.equal((await saveBank({ ifsc: 'ICIC0000001' })).status, 201);
  assert.equal(calls.accounts.length, 1);
  assert.equal(calls.productEdit.length, 2);
});

test('online payment stays off until Razorpay activates the owner; then it turns on and the owner is told', async () => {
  const t = await api.post('/api/owner/turfs').set(authz(owner)).send(TURF);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  turfId = t.body.id;
  assert.equal(t.body.onlinePayments, false);
  await api.post(`/api/admin/turfs/${turfId}/approve`).set(authz(admin));
  assert.equal((await api.get(`/api/turfs/${turfId}`)).body.onlinePayments, false);

  const blocked = await api.post('/api/payments/order').set(authz(cust)).send({ turfId, date: DAY, hours: [10], sport: 'Football' });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /Pay at turf/);
  // ...but Pay at turf still works
  const atTurf = await api.post('/api/bookings').set(authz(cust)).send({ turfId, date: DAY, hours: [7], sport: 'Football', paymentMethod: 'Pay at turf' });
  assert.equal(atTurf.status, 201);

  // Razorpay asks for a correction, then approves. The owner's status screen reconciles from Razorpay.
  productStatus = 'needs_clarification';
  let s = await api.get('/api/owner/payout').set(authz(owner));
  assert.equal(s.body.status, 'needs_clarification');
  assert.match(s.body.statusDetail, /ifsc_code \(invalid_ifsc\)/);
  pushes.length = 0;
  await pool.query('INSERT INTO device_tokens(user_id,token) VALUES ($1,$2)', [ownerId, 'tok-owner-'.padEnd(40, 'x')]);
  productStatus = 'activated';
  s = await api.get('/api/owner/payout').set(authz(owner));
  assert.equal(s.body.status, 'activated');
  assert.equal((await api.get(`/api/turfs/${turfId}`)).body.onlinePayments, true);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(pushes.some((m) => /Payouts are active/.test(m.title)));
});

test('account webhook events re-sync payout status from Razorpay', async () => {
  productStatus = 'suspended';
  const body = JSON.stringify({ event: 'account.suspended', payload: { account: { entity: { id: linkedAccount } } } });
  const bad = await api.post('/api/payments/webhook').set('content-type', 'application/json').set('x-razorpay-signature', 'f'.repeat(64)).send(body);
  assert.equal(bad.status, 400);
  const ok = await api.post('/api/payments/webhook').set('content-type', 'application/json').set('x-razorpay-signature', rz.hmac('whsec_unit', body)).send(body);
  assert.equal(ok.status, 200);
  assert.equal((await pool.query('SELECT status FROM owner_payouts')).rows[0].status, 'suspended');
  assert.equal((await api.get(`/api/turfs/${turfId}`)).body.onlinePayments, false);
  productStatus = 'activated';
  await api.get('/api/owner/payout').set(authz(owner));
  assert.equal((await api.get(`/api/turfs/${turfId}`)).body.onlinePayments, true);
});

let booking;
test('an online booking splits the money: owner share held until after the game, platform keeps commission + fee', async () => {
  const o = await api.post('/api/payments/order').set(authz(cust)).send({ turfId, date: DAY, hours: [10, 11], sport: 'Football' });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const rzOrder = calls.orders.at(-1);
  const row = (await pool.query('SELECT * FROM payment_orders WHERE razorpay_order_id=$1', [o.body.orderId])).rows[0];
  assert.equal(rzOrder.amount, row.amount * 100);
  assert.equal(row.commission, Math.round(row.subtotal * 0.1));
  assert.equal(row.owner_share, row.subtotal - row.commission);
  const tr = rzOrder.transfers[0];
  assert.equal(rzOrder.transfers.length, 1);
  assert.equal(tr.account, linkedAccount);
  assert.equal(tr.amount, row.owner_share * 100);
  assert.ok(tr.amount < rzOrder.amount, 'platform must keep commission + fee');
  assert.equal(rzOrder.amount - tr.amount, (row.commission + row.platform_fee) * 100);
  assert.equal(tr.on_hold, true);
  const endOfGame = Date.parse(`${DAY}T00:00:00Z`) / 1000 - 19800 + 12 * 3600; // 12:00 IST
  assert.equal(tr.on_hold_until, endOfGame + 2 * 3600);

  const pid = pay(o.body.orderId, o.body.amount);
  const v = await api.post('/api/payments/verify').set(authz(cust)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: sig(o.body.orderId, pid) });
  assert.equal(v.status, 201, JSON.stringify(v.body));
  booking = v.body;
  const b = (await pool.query('SELECT owner_share,route_account FROM bookings WHERE id=$1', [booking.id])).rows[0];
  assert.equal(b.route_account, linkedAccount);
  assert.equal(b.owner_share, row.owner_share);
});

test('cancel >24h before: full refund; the owner share is reversed once, even if the refund call fails and is retried', async () => {
  failRefunds = 1; // Razorpay refund call fails the first time
  const c = await api.post(`/api/bookings/${booking.id}/cancel`).set(authz(cust));
  assert.equal(c.status, 200);
  assert.equal(c.body.refundStatus, 'failed');
  const row = (await pool.query('SELECT owner_share,amount,refund,route_reversed FROM bookings WHERE id=$1', [booking.id])).rows[0];
  assert.equal(row.refund, row.amount);
  assert.equal(row.route_reversed, row.owner_share);          // full refund pulls back the whole owner share
  assert.equal(calls.reverse.length, 1);
  assert.equal(calls.reverse[0][0], 'trf_TESTabcdef');
  assert.equal(calls.reverse[0][1].amount, row.owner_share * 100);

  const retry = await api.post(`/api/admin/bookings/${booking.id}/retry-refund`).set(authz(admin));
  assert.equal(retry.status, 200);
  assert.equal(calls.reverse.length, 1, 'a retry must never reverse the transfer twice');
  assert.equal(calls.refunds.at(-1)[1].amount, row.amount * 100);
  assert.equal((await pool.query('SELECT refund_status FROM bookings WHERE id=$1', [booking.id])).rows[0].refund_status, 'processed');
});

test('partial refund (4-24h before) takes back the same fraction from the owner; <4h refunds nothing and reverses nothing', async () => {
  const mk = async (hoursAhead) => {
    const o = await api.post('/api/payments/order').set(authz(cust)).send({ turfId, date: addDays(DAY, 1), hours: [14], sport: 'Football' });
    const pid = pay(o.body.orderId, o.body.amount);
    const v = await api.post('/api/payments/verify').set(authz(cust)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: sig(o.body.orderId, pid) });
    assert.equal(v.status, 201, JSON.stringify(v.body));
    // move the game so that it starts `hoursAhead` hours from now (IST)
    await pool.query(
      `UPDATE bookings SET day=((now() AT TIME ZONE 'Asia/Kolkata') + ($2 * interval '1 hour'))::date,
        start_hour=EXTRACT(HOUR FROM (now() AT TIME ZONE 'Asia/Kolkata') + ($2 * interval '1 hour'))::int,
        end_hour=EXTRACT(HOUR FROM (now() AT TIME ZONE 'Asia/Kolkata') + ($2 * interval '1 hour'))::int + 1 WHERE id=$1`, [v.body.id, hoursAhead]);
    return v.body.id;
  };
  const id = await mk(10);
  const before = calls.reverse.length;
  const c = await api.post(`/api/bookings/${id}/cancel`).set(authz(cust));
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const r = (await pool.query('SELECT amount,owner_share,refund FROM bookings WHERE id=$1', [id])).rows[0];
  assert.equal(r.refund, Math.round(r.amount / 2));
  assert.equal(calls.reverse.length, before + 1);
  assert.equal(calls.reverse.at(-1)[1].amount, Math.round((r.owner_share * r.refund) / r.amount) * 100);
  assert.equal(calls.refunds.at(-1)[1].amount, r.refund * 100);

  const id2 = await mk(2);
  const rb = calls.reverse.length, rf = calls.refunds.length;
  assert.equal((await api.post(`/api/bookings/${id2}/cancel`).set(authz(cust))).status, 200);
  assert.equal(calls.reverse.length, rb);
  assert.equal(calls.refunds.length, rf);
});

test('slot lost while paying: automatic full refund also reverses the owner transfer', async () => {
  const o = await api.post('/api/payments/order').set(authz(cust)).send({ turfId, date: DAY, hours: [18], sport: 'Football' });
  await pool.query("UPDATE slot_holds SET expires_at = now() - interval '1 minute'");
  const other = (await gAuth('other@example.com', 'Other', { mode: 'register' })).body.token;
  assert.equal((await api.post('/api/bookings').set(authz(other)).send({ turfId, date: DAY, hours: [18], sport: 'Football', paymentMethod: 'Pay at turf' })).status, 201);
  const pid = pay(o.body.orderId, o.body.amount);
  const v = await api.post('/api/payments/verify').set(authz(cust)).send({ razorpay_order_id: o.body.orderId, razorpay_payment_id: pid, razorpay_signature: sig(o.body.orderId, pid) });
  assert.equal(v.status, 409);
  const last = calls.refunds.at(-1);
  assert.equal(last[1].amount, o.body.amount);
  assert.equal(last[1].reverse_all, 1);
});

test('platform-owned turfs and legacy mode do not split; commission on pay-at-turf is tracked as dues', async () => {
  const mine = await api.post('/api/admin/turfs').set(authz(admin)).send({ ...TURF, name: 'Platform Arena' });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  adminTurfId = mine.body.id;
  assert.equal(mine.body.onlinePayments, true);
  const o = await api.post('/api/payments/order').set(authz(cust)).send({ turfId: adminTurfId, date: DAY, hours: [9], sport: 'Football' });
  assert.equal(o.status, 201);
  assert.equal(calls.orders.at(-1).transfers, undefined);

  // dues: a pay-at-turf game that has been played, commission not yet collected
  await pool.query("UPDATE bookings SET day=(now() AT TIME ZONE 'Asia/Kolkata')::date - 3 WHERE payment_method='Pay at turf' AND turf_id=$1", [turfId]);
  const e = await api.get('/api/owner/earnings').set(authz(owner));
  assert.ok(e.body.commissionDue > 0);
  const list = await api.get('/api/admin/owners?status=approved').set(authz(admin));
  assert.equal(list.body[0].commissionDue, e.body.commissionDue);
  assert.equal(list.body[0].payoutStatus, 'activated');
  assert.equal((await api.post(`/api/admin/owners/${ownerId}/settle-dues`).set(authz(cust))).status, 403);
  const settled = await api.post(`/api/admin/owners/${ownerId}/settle-dues`).set(authz(admin));
  assert.equal(settled.body.amount, e.body.commissionDue);
  assert.equal((await api.get('/api/owner/earnings').set(authz(owner))).body.commissionDue, 0);
});
