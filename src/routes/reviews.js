const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { query, tx } = require('../db');
const { auth, requireRole } = require('../auth');
const { h, bad, HttpError } = require('../util');
const { recalc, clean } = require('../services/reviews');
const { notifyUser } = require('../push');
const { audit } = require('../audit');

const limiter = rateLimit({ windowMs: 3600_000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `u${req.user?.id}`, message: { error: 'Too many requests. Try again later.' } });

// Owner: reviews on my turfs (unanswered first).
router.get('/owner', requireRole('owner'), h(async (req, res) => {
  const { rows } = await query(
    `SELECT r.id,r.rating,r.comment,r.created_at,r.owner_reply,r.replied_at,t.name turf,u.name user_name,u.picture
     FROM reviews r JOIN turfs t ON t.id=r.turf_id JOIN users u ON u.id=r.user_id
     WHERE t.owner_id=$1 ORDER BY (r.owner_reply='') DESC, r.created_at DESC LIMIT 100`, [req.user.id]);
  res.json(rows.map((r) => ({ id: r.id, turfName: r.turf, userName: r.user_name, userPicture: r.picture || '', rating: r.rating, comment: r.comment, createdAt: r.created_at, ownerReply: r.owner_reply, repliedAt: r.replied_at })));
}));

// Owner replies publicly to a review of their turf.
router.post('/:id/reply', requireRole('owner'), limiter, h(async (req, res) => {
  const reply = clean(req.body.reply, 500);
  if (reply.length < 2) throw bad('Write a short reply');
  const r = (await query(
    `UPDATE reviews r SET owner_reply=$3, replied_at=now() FROM turfs t WHERE t.id=r.turf_id AND t.owner_id=$2 AND r.id=$1 RETURNING r.user_id, t.name`,
    [parseInt(req.params.id) || 0, req.user.id, reply])).rows[0];
  if (!r) throw new HttpError(404, 'Review not found');
  notifyUser(r.user_id, 'The owner replied to your review', `${r.name}: ${reply.slice(0, 100)}`, { type: 'review' });
  res.json({ ok: true });
}));

// The author can remove their own review; admins can remove any (abuse).
router.post('/:id/delete', auth, h(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const r = (await query('SELECT turf_id,user_id FROM reviews WHERE id=$1', [id])).rows[0];
  if (!r) throw new HttpError(404, 'Review not found');
  if (r.user_id !== req.user.id && req.user.role !== 'admin') throw new HttpError(403, 'You can only delete your own review');
  await tx(async (c) => { await c.query('DELETE FROM reviews WHERE id=$1', [id]); await recalc(c, r.turf_id); });
  if (req.user.role === 'admin' && r.user_id !== req.user.id) audit(req, 'review.delete', id);
  res.json({ ok: true });
}));

module.exports = router;
