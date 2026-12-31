// Google auth, owner approval, sessions, photo upload, admin add-turf and nearby search.
process.env.NODE_ENV = 'test';
process.env.ROUTE_ENABLED = 'false'; // these suites test other features; Route has its own suite (route.test.js)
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
const app = require('../src/server');

google.setVerifier(async (t) => {
  const m = /^FAKE\|([^|]+)\|(.+?)x*$/.exec(t);
  if (!m) throw new Error('bad token');
  return { sub: `sub-${m[1]}`, email: m[1], name: m[2], picture: '' };
});
const tok = (email, name = 'Someone') => `FAKE|${email}|${name}`.padEnd(150, 'x');
const api = request(app);
const authz = (t) => ({ Authorization: `Bearer ${t}` });
const g = (email, name, body = {}) => api.post('/api/auth/google').send({ idToken: tok(email, name), ...body });
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);

let admin, customer, ownerA, ownerAId, ownerB, ownerBId;

test.before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await pool.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.sql'), 'utf8'));
  await pool.query("INSERT INTO cities(name,state) VALUES ('Bengaluru','Karnataka'),('Mumbai','Maharashtra')");
});
test.after(async () => { await pool.end(); });

test('google: login needs an account, register creates one, nobody can self-register as admin', async () => {
  assert.equal((await api.post('/api/auth/google').send({ idToken: 'short' })).status, 400);
  const miss = await g('cust@example.com', 'Cust');
  assert.equal(miss.status, 404);
  assert.equal(miss.body.needsRegistration, true);

  const reg = await g('cust@example.com', 'Cust', { mode: 'register', role: 'admin' }); // role "admin" is ignored
  assert.equal(reg.status, 201);
  assert.equal(reg.body.user.role, 'customer');
  assert.ok(reg.body.token && reg.body.refreshToken);
  customer = reg.body.token;
  assert.equal((await g('cust@example.com', 'Cust')).status, 200);

  const a = await g('admin@example.com', 'The Admin', { mode: 'register', role: 'customer' });
  assert.equal(a.body.user.role, 'admin');
  admin = a.body.token;
  assert.equal((await api.get('/api/admin/stats').set(authz(admin))).status, 200);
  assert.equal((await api.get('/api/admin/stats').set(authz(customer))).status, 403);

  const noPhone = await g('o0@example.com', 'O', { mode: 'register', role: 'owner', businessName: 'Biz' });
  assert.equal(noPhone.status, 400);
});

test('owner accounts need admin approval before they can sign in', async () => {
  const r = await g('owner@example.com', 'Olly Owner', { mode: 'register', role: 'owner', phone: '9876543210', businessName: 'Olly Sports' });
  assert.equal(r.status, 201);
  assert.equal(r.body.status, 'owner_pending');
  assert.equal(r.body.token, undefined);
  ownerAId = r.body.user.id;
  const again = await g('owner@example.com', 'Olly Owner');
  assert.equal(again.body.status, 'owner_pending');
  assert.equal(again.body.token, undefined);

  const list = await api.get('/api/admin/owners?status=pending').set(authz(admin));
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].businessName, 'Olly Sports');
  assert.equal((await api.post(`/api/admin/owners/${ownerAId}/approve`).set(authz(customer))).status, 403);
  assert.equal((await api.get('/api/admin/stats').set(authz(admin))).body.pendingOwners, 1);

  assert.equal((await api.post(`/api/admin/owners/${ownerAId}/approve`).set(authz(admin))).status, 200);
  const ok = await g('owner@example.com', 'Olly Owner');
  assert.equal(ok.body.status, 'ok');
  ownerA = ok.body.token;
  assert.equal((await api.get('/api/owner/turfs').set(authz(ownerA))).status, 200);

  // second owner: rejected with a reason; a rejected owner's live session dies immediately
  const r2 = await g('owner2@example.com', 'Second', { mode: 'register', role: 'owner', phone: '9876500000', businessName: 'Second Sports' });
  ownerBId = r2.body.user.id;
  assert.equal((await api.post(`/api/admin/owners/${ownerBId}/reject`).set(authz(admin)).send({})).status, 400);
  await api.post(`/api/admin/owners/${ownerBId}/approve`).set(authz(admin));
  ownerB = (await g('owner2@example.com', 'Second')).body.token;
  assert.equal((await api.get('/api/owner/turfs').set(authz(ownerB))).status, 200);
  assert.equal((await api.post(`/api/admin/owners/${ownerBId}/reject`).set(authz(admin)).send({ reason: 'Documents missing' })).status, 200);
  assert.equal((await api.get('/api/owner/turfs').set(authz(ownerB))).status, 401);
  const rej = await g('owner2@example.com', 'Second');
  assert.equal(rej.body.status, 'owner_rejected');
  assert.match(rej.body.message, /Documents missing/);
  // approve again for the later tests
  await api.post(`/api/admin/owners/${ownerBId}/approve`).set(authz(admin));
  ownerB = (await g('owner2@example.com', 'Second')).body.token;
});

test('refresh tokens rotate and re-use of an old one revokes the login', async () => {
  const login = await g('cust@example.com', 'Cust');
  const r1 = await api.post('/api/auth/refresh').send({ refreshToken: login.body.refreshToken });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.body.refreshToken, login.body.refreshToken);
  assert.equal((await api.get('/api/me').set(authz(r1.body.token))).status, 200);
  // attacker replays the old token
  assert.equal((await api.post('/api/auth/refresh').send({ refreshToken: login.body.refreshToken })).status, 401);
  // ...which also kills the new refresh token and the access tokens
  assert.equal((await api.post('/api/auth/refresh').send({ refreshToken: r1.body.refreshToken })).status, 401);
  assert.equal((await api.get('/api/me').set(authz(r1.body.token))).status, 401);
  assert.equal((await api.post('/api/auth/refresh').send({ refreshToken: 'x'.repeat(64) })).status, 401);
  customer = (await g('cust@example.com', 'Cust')).body.token;
});

test('photo upload: only owners/admins, only real images, size-limited', async () => {
  assert.equal((await api.post('/api/uploads/images').attach('image', JPEG, 'a.jpg')).status, 401);
  assert.equal((await api.post('/api/uploads/images').set(authz(customer)).attach('image', JPEG, 'a.jpg')).status, 403);
  const text = await api.post('/api/uploads/images').set(authz(ownerA)).attach('image', Buffer.from('<script>alert(1)</script>'.padEnd(40, ' ')), 'evil.jpg');
  assert.equal(text.status, 415);
  const big = await api.post('/api/uploads/images').set(authz(ownerA)).attach('image', Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]), 'big.jpg');
  assert.equal(big.status, 413);

  const up = await api.post('/api/uploads/images').set(authz(ownerA)).attach('image', JPEG, 'x.jpg');
  assert.equal(up.status, 201);
  assert.match(up.body.url, /^\/api\/images\/[a-f0-9]{32}$/);
  const got = await api.get(up.body.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-type'], 'image/jpeg');
  assert.match(got.headers['cache-control'], /immutable/);
  assert.equal((await api.get('/api/images/' + 'a'.repeat(32))).status, 404);
  assert.equal((await api.get('/api/images/..%2f..%2fetc')).status, 404);
});

const turfBody = (extra = {}) => ({
  name: 'Green Arena', city: 'Bengaluru', state: 'Karnataka', area: 'Indiranagar', pincode: '560038', address: '100 Feet Road, Indiranagar',
  sports: ['Football'], price: 1000, openHour: 6, closeHour: 23, lat: 12.9784, lng: 77.6408, images: [], ...extra,
});

test('owner adds a turf with uploaded photos; location required; photos cannot be borrowed', async () => {
  const photo = (await api.post('/api/uploads/images').set(authz(ownerA)).attach('image', JPEG, 'p.jpg')).body.url;
  // "by location" mode needs coordinates; manual mode does not; half a coordinate is always invalid
  assert.equal((await api.post('/api/owner/turfs').set(authz(ownerA)).send(turfBody({ lat: '', lng: '', locationMode: 'gps' }))).status, 400);
  assert.equal((await api.post('/api/owner/turfs').set(authz(ownerA)).send(turfBody({ lng: '' }))).status, 400);
  assert.equal((await api.post('/api/owner/turfs').set(authz(ownerA)).send(turfBody({ state: 'Atlantis' }))).status, 400);
  const manual = await api.post('/api/owner/turfs').set(authz(ownerA)).send(turfBody({ lat: '', lng: '', locationMode: 'manual', name: 'Manual Turf', city: 'Mysuru' }));
  assert.equal(manual.status, 201, JSON.stringify(manual.body));
  assert.ok(!manual.body.lat);
  assert.equal((await api.post('/api/owner/turfs').set(authz(ownerA)).send(turfBody({ images: ['http://evil.example/x.jpg'] }))).status, 400);
  assert.equal((await api.post('/api/owner/turfs').set(authz(ownerA)).send(turfBody({ images: ['/api/images/' + 'b'.repeat(32)] }))).status, 400);
  // another owner cannot attach my photo
  assert.equal((await api.post('/api/owner/turfs').set(authz(ownerB)).send(turfBody({ images: [photo] }))).status, 400);

  const ok = await api.post('/api/owner/turfs').set(authz(ownerA)).send(turfBody({ images: [photo] }));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'pending');
  assert.deepEqual(ok.body.images, [photo]);
  // pending turfs are not public until approved
  assert.equal((await api.get('/api/turfs')).body.length, 0);
  assert.equal((await api.post(`/api/admin/turfs/${ok.body.id}/approve`).set(authz(admin))).status, 200);
  assert.equal((await api.get('/api/turfs')).body.length, 1);
});

test('admin can add turfs (own or on behalf of an approved owner) and edit them', async () => {
  const photo = (await api.post('/api/uploads/images').set(authz(admin)).attach('image', JPEG, 'p.jpg')).body.url;
  assert.equal((await api.post('/api/admin/turfs').set(authz(ownerA)).send(turfBody())).status, 403);
  const own = await api.post('/api/admin/turfs').set(authz(admin)).send(turfBody({ name: 'Platform Turf', requiresApproval: true, images: [photo] }));
  assert.equal(own.status, 201, JSON.stringify(own.body));
  assert.equal(own.body.status, 'approved');
  assert.equal(own.body.requiresApproval, false);
  const forOwner = await api.post('/api/admin/turfs').set(authz(admin)).send(turfBody({ name: 'Owner Turf', ownerId: ownerBId, lat: 19.07, lng: 72.87, city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }));
  assert.equal(forOwner.status, 201);
  assert.equal(forOwner.body.ownerId, ownerBId);
  assert.equal((await api.post('/api/admin/turfs').set(authz(admin)).send(turfBody({ ownerId: 99999 }))).status, 400);
  assert.equal((await api.post('/api/admin/turfs').set(authz(admin)).send(turfBody({ ownerId: 1 }))).status, 400); // customer/admin id is not an owner
  const edit = await api.put(`/api/admin/turfs/${own.body.id}`).set(authz(admin)).send(turfBody({ name: 'Platform Turf 2', images: [photo] }));
  assert.equal(edit.status, 200);
  assert.equal(edit.body.name, 'Platform Turf 2');
});

test('nearby: sorted by distance, radius filter, validates coordinates, ignores turfs without location', async () => {
  await pool.query(`INSERT INTO turfs(owner_id,name,city,state,address,sports,price_per_hour,status,pincode) VALUES ($1,'No Location','Bengaluru','Karnataka','Somewhere 1',ARRAY['Football'],500,'approved','560001')`, [ownerAId]);
  // user stands in Koramangala, Bengaluru
  const q = '/api/turfs?lat=12.9352&lng=77.6245&sort=nearby';
  const all = await api.get(q);
  assert.equal(all.status, 200);
  const names = all.body.map((t) => t.name);
  assert.ok(!names.includes('No Location'));
  const ds = all.body.map((t) => t.distanceKm);
  assert.ok(ds.every((d) => typeof d === 'number'));
  assert.deepEqual(ds, [...ds].sort((a, b) => a - b));
  assert.equal(all.body.at(-1).city, 'Mumbai');
  assert.ok(ds[0] < 10 && ds.at(-1) > 800);

  const near = await api.get(q + '&radiusKm=25');
  assert.ok(near.body.length >= 2 && near.body.every((t) => t.distanceKm <= 25 && t.city === 'Bengaluru'));
  assert.equal((await api.get('/api/turfs?lat=abc&lng=77')).status, 400);
  // Coordinates outside India are valid (emulator default is in California; travellers exist): no error, just nothing nearby.
  const london = await api.get('/api/turfs?lat=51.5&lng=-0.1&sort=nearby&radiusKm=50');
  assert.equal(london.status, 200);
  assert.deepEqual(london.body, []);
  assert.equal((await api.get('/api/turfs?lat=91&lng=0')).status, 400);
  assert.equal((await api.get('/api/turfs?lat=12.9')).status, 400);
  // without a location nothing changes
  const plain = await api.get('/api/turfs');
  assert.equal(plain.body[0].distanceKm, null);
});

test('geo lists: states and districts', async () => {
  const st = await api.get('/api/geo/states');
  assert.ok(st.body.includes('Karnataka') && st.body.length >= 36);
  const d = await api.get('/api/geo/districts?state=Karnataka');
  assert.ok(d.body.includes('Mysuru') && d.body.includes('Bengaluru Urban'));
  assert.equal((await api.get('/api/geo/districts?state=Nowhere')).status, 400);
  // a turf approved in a district that is not in the cities table adds that district to the city picker
  const t = (await pool.query("SELECT id FROM turfs WHERE name='Manual Turf'")).rows[0];
  await api.post(`/api/admin/turfs/${t.id}/approve`).set(authz(admin));
  assert.ok((await api.get('/api/cities')).body.some((c) => c.name === 'Mysuru'));
});
