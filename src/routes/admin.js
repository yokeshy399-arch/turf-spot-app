const router = require('express').Router();
const { query, pool } = require('../db');
const { requireRole } = require('../auth');
const { h, bad, HttpError } = require('../util');
const { mapUser, mapTurf, mapBooking, BOOKING_SQL } = require('../mappers');
const { getSettings } = require('../availability');
const { issueRefund } = require('../services/refunds');
const { parseTurf, cols, ensureCity } = require('../services/turfInput');
const { audit } = require('../audit');
const notify = require('../services/notify');
const { revokeAll } = require('../services/sessions');

router.use(requireRole('admin'));

router.get('/stats', h(async (req, res) => {
  const one = async (sql) => (await query(sql)).rows;
  const users = await one('SELECT role, COUNT(*)::int c FROM users GROUP BY role');
  const turfs = await one('SELECT status, COUNT(*)::int c FROM turfs GROUP BY status');
  const b = (await one(`SELECT COUNT(*)::int total,
      COUNT(*) FILTER (WHERE day=(now() AT TIME ZONE 'Asia/Kolkata')::date)::int today,
      COALESCE(SUM(subtotal) FILTER (WHERE status='confirmed'),0)::int gmv,
      COALESCE(SUM(commission+platform_fee) FILTER (WHERE status='confirmed'),0)::int revenue FROM bookings`))[0];
  const open = (await one("SELECT COUNT(*)::int c FROM complaints WHERE status='open'"))[0].c;
  const pendingOwners = (await one("SELECT COUNT(*)::int c FROM users WHERE role='owner' AND owner_status='pending'"))[0].c;
  const pick = (rows, k) => Object.fromEntries(rows.map((r) => [r[k], r.c]));
  res.json({ users: pick(users, 'role'), turfs: pick(turfs, 'status'), bookings: { total: b.total, today: b.today }, gmv: b.gmv, platformRevenue: b.revenue, openComplaints: open, pendingOwners });
}));

router.get('/users', h(async (req, res) => {
  const role = ['customer', 'owner', 'admin'].includes(req.query.role) ? req.query.role : null;
  const { rows } = await query('SELECT * FROM users WHERE ($1::text IS NULL OR role=$1) ORDER BY created_at DESC LIMIT 300', [role]);
  res.json(rows.map(mapUser));
}));

router.patch('/users/:id', h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  if (id === req.user.id) throw bad('You cannot deactivate your own account');
  const { rows } = await query('UPDATE users SET active=$2 WHERE id=$1 AND deleted_at IS NULL RETURNING *', [id, !!req.body.active]);
  if (!rows[0]) throw new HttpError(404, 'User not found');
  if (!rows[0].active) await revokeAll(id);
  audit(req, rows[0].active ? 'user.activate' : 'user.deactivate', id);
  res.json(mapUser(rows[0]));
}));

router.get('/turfs', h(async (req, res) => {
  const st = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const { rows } = await query(
    `SELECT t.*, u.name owner_name, u.phone owner_phone FROM turfs t JOIN users u ON u.id=t.owner_id
     WHERE ($1::text IS NULL OR t.status=$1) ORDER BY t.created_at DESC LIMIT 200`, [st]);
  res.json(rows.map(mapTurf));
}));

router.post('/turfs/:id/approve', h(async (req, res) => {
  const r = await query("UPDATE turfs SET status='approved', reject_reason='' WHERE id=$1 RETURNING id", [parseInt(req.params.id) || 0]);
  if (!r.rowCount) throw new HttpError(404, 'Turf not found');
  await query('INSERT INTO cities(name,state) SELECT city,state FROM turfs WHERE id=$1 ON CONFLICT (name,state) DO NOTHING', [r.rows[0].id]);
  notify.turfDecision(r.rows[0].id, true);
  audit(req, 'turf.approve', req.params.id);
  res.json({ ok: true });
}));

router.post('/turfs/:id/reject', h(async (req, res) => {
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (reason.length < 3) throw bad('Please give a reason so the owner can fix the listing');
  const r = await query("UPDATE turfs SET status='rejected', featured=false, reject_reason=$2 WHERE id=$1 RETURNING id", [parseInt(req.params.id) || 0, reason]);
  if (!r.rowCount) throw new HttpError(404, 'Turf not found');
  notify.turfDecision(r.rows[0].id, false, reason);
  res.json({ ok: true });
}));

router.patch('/turfs/:id', h(async (req, res) => {
  const r = await query("UPDATE turfs SET featured=$2 WHERE id=$1 AND status='approved' RETURNING id", [parseInt(req.params.id) || 0, !!req.body.featured]);
  if (!r.rowCount) throw new HttpError(404, 'Approved turf not found');
  res.json({ ok: true });
}));


// ---- Owner approvals -----------------------------------------------------------------------
router.get('/owners', h(async (req, res) => {
  const st = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
  const { rows } = await query(
    `SELECT u.*, (SELECT COUNT(*)::int FROM turfs t WHERE t.owner_id=u.id) AS turf_count, p.status AS payout_status, p.status_detail AS payout_detail,
       COALESCE((SELECT SUM(b.commission)::int FROM bookings b JOIN turfs t ON t.id=b.turf_id WHERE t.owner_id=u.id AND b.payment_method='Pay at turf' AND b.status='confirmed' AND NOT b.commission_settled
         AND ((b.day + b.end_hour * interval '1 hour') AT TIME ZONE 'Asia/Kolkata') <= now()),0) AS commission_due
     FROM users u LEFT JOIN owner_payouts p ON p.owner_id=u.id WHERE u.role='owner' AND u.owner_status=$1 ORDER BY u.created_at DESC LIMIT 300`, [st]);
  res.json(rows.map((u) => ({ ...mapUser(u), turfCount: u.turf_count, createdAt: u.created_at, payoutStatus: u.payout_status || 'none', payoutDetail: u.payout_detail || '', commissionDue: u.commission_due })));
}));

router.post('/owners/:id/approve', h(async (req, res) => {
  const r = await query("UPDATE users SET owner_status='approved', owner_reject_reason='' WHERE id=$1 AND role='owner' RETURNING id", [parseInt(req.params.id) || 0]);
  if (!r.rowCount) throw new HttpError(404, 'Owner not found');
  audit(req, 'owner.approve', req.params.id);
  res.json({ ok: true });
}));

// Commission on pay-at-turf bookings is collected from the owner outside the app; mark it as collected here.
router.post('/owners/:id/settle-dues', h(async (req, res) => {
  const r = await query(
    `UPDATE bookings b SET commission_settled=true FROM turfs t
     WHERE t.id=b.turf_id AND t.owner_id=$1 AND b.payment_method='Pay at turf' AND b.status='confirmed' AND NOT b.commission_settled
       AND ((b.day + b.end_hour * interval '1 hour') AT TIME ZONE 'Asia/Kolkata') <= now() RETURNING b.commission`, [parseInt(req.params.id) || 0]);
  const total = r.rows.reduce((a, x) => a + x.commission, 0);
  audit(req, 'dues.settle', req.params.id, { bookings: r.rowCount, amount: total });
  res.json({ ok: true, settledBookings: r.rowCount, amount: total });
}));

router.post('/owners/:id/reject', h(async (req, res) => {
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (reason.length < 3) throw bad('Please give a short reason');
  const id = parseInt(req.params.id) || 0;
  const r = await query("UPDATE users SET owner_status='rejected', owner_reject_reason=$2 WHERE id=$1 AND role='owner' RETURNING id", [id, reason]);
  if (!r.rowCount) throw new HttpError(404, 'Owner not found');
  await revokeAll(id); // kicks the owner out of any device immediately
  audit(req, 'owner.reject', id, { reason });
  res.json({ ok: true });
}));

// ---- Admin adds / edits turfs --------------------------------------------------------------
// ownerId is optional: without it the turf belongs to the admin account (a platform-listed turf).
async function resolveOwner(req) {
  if (req.body.ownerId == null || req.body.ownerId === '') return { id: req.user.id, isAdmin: true };
  const o = (await query("SELECT id FROM users WHERE id=$1 AND role='owner' AND owner_status='approved' AND active", [parseInt(req.body.ownerId) || 0])).rows[0];
  if (!o) throw bad('Choose an approved turf owner');
  return { id: o.id, isAdmin: false };
}

router.post('/turfs', h(async (req, res) => {
  const owner = await resolveOwner(req);
  const t = await parseTurf(req.body, { ownerId: owner.id, actorId: req.user.id, requireLocation: req.body.locationMode === 'gps' });
  if (owner.isAdmin) t.requiresApproval = false; // nobody could accept manual approvals on an admin-owned turf
  const { rows } = await query(
    `INSERT INTO turfs(owner_id,name,city,state,area,pincode,address,lat,lng,sports,amenities,images,price_per_hour,open_hour,close_hour,indoor,dimensions,flooring,phone,requires_approval,status,featured)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'approved',$21) RETURNING *`,
    [owner.id, ...cols(t), !!req.body.featured]);
  await ensureCity({ query }, rows[0].city, rows[0].state);
  if (owner.isAdmin) await query('UPDATE turfs SET online_payments=true WHERE id=$1', [rows[0].id]); else await require('../services/payout').refreshTurfPayments(owner.id);
  audit(req, 'turf.create', rows[0].id, { owner: owner.id });
  res.status(201).json(mapTurf((await query('SELECT * FROM turfs WHERE id=$1', [rows[0].id])).rows[0]));
}));

router.put('/turfs/:id', h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const cur = (await query('SELECT owner_id FROM turfs WHERE id=$1', [id])).rows[0];
  if (!cur) throw new HttpError(404, 'Turf not found');
  const t = await parseTurf(req.body, { ownerId: cur.owner_id, actorId: req.user.id, requireLocation: false });
  const { rows } = await query(
    `UPDATE turfs SET name=$2,city=$3,state=$4,area=$5,pincode=$6,address=$7,lat=$8,lng=$9,sports=$10,amenities=$11,images=$12,
       price_per_hour=$13,open_hour=$14,close_hour=$15,indoor=$16,dimensions=$17,flooring=$18,phone=$19,requires_approval=$20 WHERE id=$1 RETURNING *`,
    [id, ...cols(t)]);
  audit(req, 'turf.edit', id);
  res.json(mapTurf(rows[0]));
}));

router.get('/bookings', h(async (req, res) => {
  const st = ['pending', 'confirmed', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : null;
  const { rows } = await query(BOOKING_SQL + ' WHERE ($1::text IS NULL OR b.status=$1) ORDER BY b.created_at DESC LIMIT 200', [st]);
  res.json(rows.map(mapBooking));
}));

router.get('/transactions', h(async (req, res) => {
  const { rows } = await query(BOOKING_SQL + ' ORDER BY b.created_at DESC LIMIT 200');
  res.json(rows.map(mapBooking));
}));

router.post('/bookings/:id/retry-refund', h(async (req, res) => {
  const r = await issueRefund(parseInt(req.params.id) || 0);
  if (r.skipped) throw bad('No pending or failed refund for this booking');
  res.json({ ok: !r.failed, ...r });
}));

router.get('/settings', h(async (req, res) => res.json(await getSettings(pool))));

router.put('/settings', h(async (req, res) => {
  audit(req, 'settings.update', '', { commission: req.body.commissionPercent, fee: req.body.platformFeePercent });
  const c = Number(req.body.commissionPercent), f = Number(req.body.platformFeePercent);
  if (!(c >= 0 && c <= 50) || !(f >= 0 && f <= 20)) throw bad('Commission must be 0-50% and platform fee 0-20%');
  await query("INSERT INTO settings(key,value) VALUES ('commission_percent',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [String(c)]);
  await query("INSERT INTO settings(key,value) VALUES ('platform_fee_percent',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [String(f)]);
  res.json(await getSettings(pool));
}));

router.get('/complaints', h(async (req, res) => {
  const { rows } = await query(
    `SELECT c.*, u.name user_name, u.phone user_phone FROM complaints c JOIN users u ON u.id=c.user_id ORDER BY (c.status='open') DESC, c.created_at DESC LIMIT 200`);
  res.json(rows.map((r) => ({ id: r.id, subject: r.subject, message: r.message, status: r.status, adminNote: r.admin_note, userName: r.user_name, userPhone: r.user_phone, createdAt: r.created_at })));
}));

router.patch('/complaints/:id', h(async (req, res) => {
  const status = req.body.status === 'open' ? 'open' : 'resolved';
  const r = await query('UPDATE complaints SET status=$2, admin_note=$3 WHERE id=$1 RETURNING id', [parseInt(req.params.id) || 0, status, String(req.body.adminNote || '').slice(0, 500)]);
  if (!r.rowCount) throw new HttpError(404, 'Complaint not found');
  res.json({ ok: true });
}));

router.get('/cities', h(async (req, res) => {
  const { rows } = await query('SELECT id,name,state,active FROM cities ORDER BY state,name');
  res.json(rows);
}));

router.post('/cities', h(async (req, res) => {
  const name = String(req.body.name || '').trim(), state = String(req.body.state || '').trim();
  if (name.length < 2 || state.length < 2) throw bad('City and state are required');
  await query('INSERT INTO cities(name,state) VALUES ($1,$2)', [name.slice(0, 60), state.slice(0, 60)]);
  res.status(201).json({ ok: true });
}));

router.patch('/cities/:id', h(async (req, res) => {
  await query('UPDATE cities SET active=$2 WHERE id=$1', [parseInt(req.params.id) || 0, !!req.body.active]);
  res.json({ ok: true });
}));

module.exports = router;
