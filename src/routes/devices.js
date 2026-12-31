const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { query } = require('../db');
const { auth } = require('../auth');
const { h, bad } = require('../util');

const limit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `u${req.user?.id}`, message: { error: 'Too many requests.' } });
const valid = (t) => typeof t === 'string' && t.length >= 20 && t.length <= 4096 && !/\s/.test(t);

// Registers this phone for push notifications. A token always belongs to the latest user who signed in on that phone.
router.post('/', auth, limit, h(async (req, res) => {
  if (!valid(req.body.token)) throw bad('Invalid device token');
  await query(
    `INSERT INTO device_tokens(user_id,token,platform) VALUES ($1,$2,'android')
     ON CONFLICT (token) DO UPDATE SET user_id=EXCLUDED.user_id, updated_at=now()`, [req.user.id, req.body.token]);
  // keep at most 10 devices per user
  await query(`DELETE FROM device_tokens WHERE user_id=$1 AND id NOT IN (SELECT id FROM device_tokens WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 10)`, [req.user.id]);
  res.json({ ok: true });
}));

router.post('/unregister', auth, limit, h(async (req, res) => {
  if (!valid(req.body.token)) throw bad('Invalid device token');
  await query('DELETE FROM device_tokens WHERE token=$1 AND user_id=$2', [req.body.token, req.user.id]);
  res.json({ ok: true });
}));

module.exports = router;
