const { query } = require('../db');
const { notifyUser } = require('../push');

const hr = (h) => `${h % 12 || 12}${h % 24 < 12 ? ' AM' : ' PM'}`;
const INFO = `SELECT b.id,b.code,b.status,b.user_id,t.owner_id,t.name turf, to_char(b.day,'DD Mon') d, b.start_hour, b.end_hour, u.name customer
  FROM bookings b JOIN turfs t ON t.id=b.turf_id JOIN users u ON u.id=b.user_id WHERE b.id=$1`;
const when = (b) => `${b.turf} • ${b.d}, ${hr(b.start_hour)}–${hr(b.end_hour)}`;
const get = async (id) => (await query(INFO, [id])).rows[0];
const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { console.error('[notify]', e.message); } };

const bookingCreated = safe(async (id) => {
  const b = await get(id); if (!b) return;
  const data = { type: 'booking', bookingId: b.id };
  if (b.status === 'confirmed') {
    await notifyUser(b.user_id, 'Booking confirmed ✅', when(b), data);
    await notifyUser(b.owner_id, 'New booking', `${b.customer} booked ${when(b)}`, data);
  } else {
    await notifyUser(b.user_id, 'Request sent', `Waiting for the owner to confirm: ${when(b)}`, data);
    await notifyUser(b.owner_id, 'New booking request', `${b.customer} wants ${when(b)}. Open the app to accept or decline.`, data);
  }
});

const bookingDecision = safe(async (id) => {
  const b = await get(id); if (!b) return;
  const data = { type: 'booking', bookingId: b.id };
  if (b.status === 'confirmed') await notifyUser(b.user_id, 'Booking confirmed ✅', `The owner accepted: ${when(b)}`, data);
  if (b.status === 'rejected') await notifyUser(b.user_id, 'Booking declined', `The owner could not accept ${when(b)}. Any online payment is being refunded.`, data);
});

const bookingCancelled = safe(async (id) => {
  const b = await get(id); if (!b) return;
  await notifyUser(b.owner_id, 'Booking cancelled', `${b.customer} cancelled ${when(b)}`, { type: 'booking', bookingId: b.id });
});

const turfDecision = safe(async (turfId, approved, reason = '') => {
  const t = (await query('SELECT owner_id,name FROM turfs WHERE id=$1', [turfId])).rows[0]; if (!t) return;
  await notifyUser(t.owner_id, approved ? 'Your turf is live 🎉' : 'Turf not approved',
    approved ? `${t.name} is now visible to players.` : `${t.name}: ${reason || 'please review the details and resubmit.'}`, { type: 'turf', turfId });
});

/** Reminder ~2 hours before a confirmed booking. Call every few minutes. Returns how many were sent. */
async function sendReminders() {
  const { rows } = await query(
    `UPDATE bookings b SET reminded_at=now() FROM turfs t
     WHERE t.id=b.turf_id AND b.status='confirmed' AND b.reminded_at IS NULL AND b.created_at < now() - interval '30 minutes'
       AND ((b.day + b.start_hour * interval '1 hour') AT TIME ZONE 'Asia/Kolkata') BETWEEN now() AND now() + interval '2 hours'
     RETURNING b.id`);
  for (const r of rows) {
    const b = await get(r.id);
    if (b) await notifyUser(b.user_id, 'Game time soon ⚽', `Reminder: ${when(b)}`, { type: 'booking', bookingId: b.id });
  }
  return rows.length;
}

module.exports = { bookingCreated, bookingDecision, bookingCancelled, turfDecision, sendReminders };
