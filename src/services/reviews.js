/** Recomputes a turf's rating and review count from its reviews. */
async function recalc(c, turfId) {
  await c.query(
    `UPDATE turfs SET rating=COALESCE((SELECT ROUND(AVG(rating)::numeric,1) FROM reviews WHERE turf_id=$1),0),
     review_count=(SELECT COUNT(*) FROM reviews WHERE turf_id=$1) WHERE id=$1`, [turfId]);
}
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
module.exports = { recalc, clean };
