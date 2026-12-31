const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { query, tx } = require('../db');
const { auth } = require('../auth');
const { h, bad, HttpError } = require('../util');
const { mapUser } = require('../mappers');
const { verifyGoogleToken } = require('../google');
const { startSession, rotate, revoke, revokeAll } = require('../services/sessions');

const PHONE = /^[6-9]\d{9}$/;
const limiter = (windowMs, limit, message) => rateLimit({ windowMs, limit, standardHeaders: true, legacyHeaders: false, message: { error: message } });

/**
 * Register / log in with Google. The app sends the Google ID token; the server verifies it with Google's keys.
 *   mode "login"    -> only existing accounts (404 + needsRegistration otherwise)
 *   mode "register" -> creates the account (role customer | owner). Owners must be approved by an admin first.
 */
router.post('/google', limiter(60_000, Number(process.env.AUTH_RATE_LIMIT) || 15, 'Too many attempts. Please wait a minute.'), h(async (req, res) => {
  const idToken = String(req.body.idToken || '');
  if (idToken.length < 100 || idToken.length > 4096) throw bad('Invalid Google token');
  const mode = req.body.mode === 'register' ? 'register' : 'login';
  const g = await verifyGoogleToken(idToken);
  const isAdminEmail = g.email === String(process.env.ADMIN_EMAIL || '').toLowerCase();

  const user = await tx(async (c) => {
    let u = (await c.query('SELECT * FROM users WHERE google_sub=$1 FOR UPDATE', [g.sub])).rows[0];
    if (!u) {
      // Google verified this email, so an existing account (e.g. the seeded admin) can be linked to it.
      u = (await c.query("SELECT * FROM users WHERE lower(email)=$1 AND google_sub IS NULL FOR UPDATE", [g.email])).rows[0];
      if (u) u = (await c.query('UPDATE users SET google_sub=$2 WHERE id=$1 RETURNING *', [u.id, g.sub])).rows[0];
    }
    if (!u) {
      if (mode !== 'register') throw Object.assign(new HttpError(404, 'No account found for this Google account. Please register first.'), { extra: { needsRegistration: true } });
      const role = isAdminEmail ? 'admin' : (req.body.role === 'owner' ? 'owner' : 'customer');
      const phone = String(req.body.phone || '').trim();
      if (phone && !PHONE.test(phone)) throw bad('Enter a valid 10-digit Indian mobile number');
      const business = String(req.body.businessName || '').trim().slice(0, 120);
      if (role === 'owner') {
        if (!phone) throw bad('Mobile number is required for turf owners');
        if (business.length < 2) throw bad('Enter your business / turf company name');
      }
      try {
        u = (await c.query(
          `INSERT INTO users(name,phone,email,role,business_name,google_sub,picture,owner_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [g.name, phone || null, g.email, role, role === 'owner' ? business : '', g.sub, g.picture, role === 'owner' ? 'pending' : 'approved'])).rows[0];
      } catch (e) { if (e.code === '23505') throw new HttpError(409, 'That mobile number is already registered with another account.'); throw e; }
      return { u, created: true };
    }
    if (!u.active) throw new HttpError(403, 'This account has been deactivated. Contact support.');
    if (isAdminEmail && u.role !== 'admin') u = (await c.query("UPDATE users SET role='admin', owner_status='approved' WHERE id=$1 RETURNING *", [u.id])).rows[0];
    if (g.picture && g.picture !== u.picture) u = (await c.query('UPDATE users SET picture=$2 WHERE id=$1 RETURNING *', [u.id, g.picture])).rows[0];
    return { u };
  });

  const u = user.u;
  if (u.role === 'owner' && u.owner_status === 'pending') {
    return res.status(user.created ? 201 : 200).json({ status: 'owner_pending', message: 'Your owner account is waiting for admin approval. We will let you in as soon as it is approved.', user: mapUser(u) });
  }
  if (u.role === 'owner' && u.owner_status === 'rejected') {
    return res.json({ status: 'owner_rejected', message: u.owner_reject_reason || 'Your owner application was not approved.', user: mapUser(u) });
  }
  res.status(user.created ? 201 : 200).json({ status: 'ok', ...(await startSession(u)) });
}));

router.post('/refresh', limiter(60_000, 60, 'Too many requests.'), h(async (req, res) => {
  const t = String(req.body.refreshToken || '');
  if (t.length < 32 || t.length > 200) throw new HttpError(401, 'Session expired. Please log in again.');
  res.json(await rotate(t));
}));

router.post('/logout', h(async (req, res) => {
  if (req.body.refreshToken) await revoke(req.body.refreshToken);
  res.json({ ok: true });
}));

// Signs the user out of every device.
router.post('/logout-all', auth, h(async (req, res) => {
  await revokeAll(req.user.id);
  res.json({ ok: true });
}));

module.exports = router;
