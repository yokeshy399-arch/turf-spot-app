const router = require('express').Router();
const { query, tx } = require('../db');
const { auth } = require('../auth');
const { h, bad, HttpError } = require('../util');
const { verifyGoogleToken } = require('../google');
const { audit } = require('../audit');
const { mapUser } = require('../mappers');
const { getSettings } = require('../availability');
const { pool } = require('../db');

router.get('/me', auth, h(async (req, res) => res.json(mapUser(req.user))));

router.put('/me', auth, h(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length < 2) throw bad('Name is required');
  const phone = String(req.body.phone || '').trim();
  if (phone && !/^[6-9]\d{9}$/.test(phone)) throw bad('Enter a valid 10-digit Indian mobile number');
  if (!phone && req.user.role === 'owner') throw bad('Mobile number is required for turf owners');
  try {
    const { rows } = await query('UPDATE users SET name=$1, phone=$2 WHERE id=$3 RETURNING *', [name.slice(0, 80), phone || null, req.user.id]);
    res.json(mapUser(rows[0]));
  } catch (e) { if (e.code === '23505') throw new HttpError(409, 'That mobile number is already used by another account.'); throw e; }
}));

// Permanently removes your personal data (Play Store requires this). Needs a fresh Google confirmation.
router.post('/me/delete', auth, h(async (req, res) => {
  const u = req.user;
  if (u.role === 'admin') throw new HttpError(403, 'Admin accounts cannot be deleted from the app.');
  const idToken = String(req.body.idToken || '');
  if (idToken.length < 100 || idToken.length > 4096) throw bad('Please confirm with Google to delete your account.');
  const g = await verifyGoogleToken(idToken);
  const mine = (await query('SELECT google_sub FROM users WHERE id=$1', [u.id])).rows[0];
  if (!mine?.google_sub || g.sub !== mine.google_sub) throw new HttpError(403, 'Please confirm with the same Google account you signed in with.');

  const upcoming = `((b.day + b.start_hour * interval '1 hour') AT TIME ZONE 'Asia/Kolkata') > now() AND b.status IN ('pending','confirmed')`;
  const mineBookings = (await query(`SELECT COUNT(*)::int c FROM bookings b WHERE b.user_id=$1 AND ${upcoming}`, [u.id])).rows[0].c;
  if (mineBookings) throw new HttpError(409, `You have ${mineBookings} upcoming booking${mineBookings > 1 ? 's' : ''}. Please cancel ${mineBookings > 1 ? 'them' : 'it'} first, then delete your account.`);
  if (u.role === 'owner') {
    const onTurfs = (await query(`SELECT COUNT(*)::int c FROM bookings b JOIN turfs t ON t.id=b.turf_id WHERE t.owner_id=$1 AND ${upcoming}`, [u.id])).rows[0].c;
    if (onTurfs) throw new HttpError(409, `Customers have ${onTurfs} upcoming booking${onTurfs > 1 ? 's' : ''} on your turfs. Reject or complete them first.`);
  }

  await tx(async (c) => {
    if (u.role === 'owner') await c.query("UPDATE turfs SET status='rejected', featured=false, reject_reason='Owner account deleted', images='{}' WHERE owner_id=$1", [u.id]);
    await c.query('DELETE FROM images WHERE uploader_id=$1', [u.id]);
    await c.query('DELETE FROM device_tokens WHERE user_id=$1', [u.id]);
    await c.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [u.id]);
    await c.query(
      `UPDATE users SET name='Deleted user', phone=NULL, email='', google_sub=NULL, picture='', business_name='',
         active=false, owner_status='rejected', owner_reject_reason='', deleted_at=now(), token_version=token_version+1 WHERE id=$1`, [u.id]);
  });
  audit(req, 'account.delete', u.id, { role: u.role });
  res.json({ ok: true });
}));

router.get('/cities', h(async (req, res) => {
  const { rows } = await query(
    `SELECT c.name, c.state, COUNT(t.id)::int AS turf_count FROM cities c
     LEFT JOIN turfs t ON t.city=c.name AND t.status='approved' WHERE c.active
     GROUP BY c.id ORDER BY c.name`);
  res.json(rows.map((r) => ({ name: r.name, state: r.state, turfCount: r.turf_count })));
}));

router.get('/settings', h(async (req, res) => res.json(await getSettings(pool))));

router.post('/complaints', auth, h(async (req, res) => {
  const subject = String(req.body.subject || '').trim().slice(0, 120);
  const message = String(req.body.message || '').trim().slice(0, 2000);
  if (subject.length < 3 || message.length < 5) throw bad('Please add a subject and a short description');
  const bookingId = req.body.bookingId ? parseInt(req.body.bookingId) : null;
  await query('INSERT INTO complaints(user_id,booking_id,subject,message) VALUES ($1,$2,$3,$4)', [req.user.id, bookingId, subject, message]);
  res.status(201).json({ ok: true });
}));

module.exports = router;
