const jwt = require('jsonwebtoken');
const { query } = require('./db');
const { HttpError } = require('./util');

const ISSUER = 'turfspot-api';
const OPTS = { algorithms: ['HS256'], issuer: ISSUER };

async function load(req, required) {
  const hdr = req.headers.authorization || '';
  const tok = hdr.startsWith('Bearer ') ? hdr.slice(7) : null;
  if (!tok) { if (required) throw new HttpError(401, 'Please log in'); return; }
  let p;
  try { p = jwt.verify(tok, process.env.JWT_SECRET, OPTS); }
  catch { if (required) throw new HttpError(401, 'Session expired. Please log in again.'); return; }
  const { rows } = await query('SELECT id,name,phone,email,role,business_name,active,token_version,picture,owner_status,owner_reject_reason FROM users WHERE id=$1', [p.id]);
  const u = rows[0];
  // token_version lets us revoke every issued token for a user (logout-all / security reset).
  if (!u || !u.active || (p.tv ?? 0) !== u.token_version) { if (required) throw new HttpError(401, 'Session expired. Please log in again.'); return; }
  if (u.role === 'owner' && u.owner_status !== 'approved') { if (required) throw new HttpError(403, 'Your owner account is awaiting admin approval.'); return; }
  req.user = u;
}

const auth = (req, res, next) => load(req, true).then(() => next(), next);
const optionalAuth = (req, res, next) => load(req, false).then(() => next(), next);
const requireRole = (...roles) => [auth, (req, res, next) =>
  roles.includes(req.user.role) ? next() : next(new HttpError(403, 'You do not have access to this'))];
const sign = (u) => jwt.sign({ id: u.id, role: u.role, tv: u.token_version ?? 0 }, process.env.JWT_SECRET,
  { expiresIn: '30m', algorithm: 'HS256', issuer: ISSUER });

module.exports = { auth, optionalAuth, requireRole, sign };
