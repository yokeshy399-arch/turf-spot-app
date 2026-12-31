const crypto = require('crypto');
const { query, tx } = require('../db');
const { sign } = require('../auth');
const { HttpError } = require('../util');
const { mapUser } = require('../mappers');

const REFRESH_DAYS = 30;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function newRefresh(c, userId, family) {
  const raw = crypto.randomBytes(48).toString('base64url');
  await c.query(`INSERT INTO sessions(user_id,family,token_hash,expires_at) VALUES ($1,$2,$3,now()+($4::int * interval '1 day'))`,
    [userId, family, sha(raw), REFRESH_DAYS]);
  return raw;
}

/** Issues access token (30 min) + refresh token (30 days, rotating). */
async function startSession(user) {
  const refresh = await newRefresh({ query }, user.id, crypto.randomUUID());
  return { token: sign(user), refreshToken: refresh, user: mapUser(user) };
}

async function rotate(rawToken) {
  const bad401 = () => new HttpError(401, 'Session expired. Please log in again.');
  // NOTE: throwing inside tx() rolls the transaction back, so the "reuse" branch returns a flag and throws after COMMIT.
  const out = await tx(async (c) => {
    const s = (await c.query('SELECT * FROM sessions WHERE token_hash=$1 FOR UPDATE', [sha(String(rawToken))])).rows[0];
    if (!s) throw bad401();
    if (s.rotated_at || s.revoked_at) {
      // A refresh token was used twice: it was probably stolen. Kill every login of this user.
      await c.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [s.user_id]);
      await c.query('UPDATE users SET token_version=token_version+1 WHERE id=$1', [s.user_id]);
      console.warn('[security] refresh token reuse detected for user', s.user_id);
      return { reuse: true };
    }
    if (s.expires_at < new Date()) throw bad401();
    const u = (await c.query('SELECT * FROM users WHERE id=$1', [s.user_id])).rows[0];
    if (!u || !u.active) throw bad401();
    if (u.role === 'owner' && u.owner_status !== 'approved') throw new HttpError(403, 'Your owner account is awaiting admin approval.');
    await c.query('UPDATE sessions SET rotated_at=now() WHERE id=$1', [s.id]);
    const refresh = await newRefresh(c, u.id, s.family);
    return { token: sign(u), refreshToken: refresh, user: mapUser(u) };
  });
  if (out.reuse) throw bad401();
  return out;
}

async function revoke(rawToken) {
  await query('UPDATE sessions SET revoked_at=now() WHERE family=(SELECT family FROM sessions WHERE token_hash=$1) AND revoked_at IS NULL', [sha(String(rawToken))]);
}
async function revokeAll(userId) {
  await query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [userId]);
  await query('UPDATE users SET token_version=token_version+1 WHERE id=$1', [userId]);
}

module.exports = { startSession, rotate, revoke, revokeAll };
