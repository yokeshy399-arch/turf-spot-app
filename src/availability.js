const { nowIST, addDays, isPast } = require('./util');

/** Map of "turf|date|hour" -> 'booked' | 'blocked' | 'held' for the given turfs and days. */
async function slotStateMap(client, turfIds, days, userId = null) {
  const out = new Map();
  const put = (rows, v) => rows.forEach((r) => { const k = `${r.turf_id}|${r.d}|${r.hour}`; if (!out.has(k)) out.set(k, v); });
  const a = await client.query(`SELECT turf_id,to_char(day,'YYYY-MM-DD') d,hour FROM booking_slots WHERE turf_id=ANY($1::int[]) AND day=ANY($2::date[])`, [turfIds, days]);
  put(a.rows, 'booked');
  const b = await client.query(`SELECT turf_id,to_char(day,'YYYY-MM-DD') d,hour FROM blocked_slots WHERE turf_id=ANY($1::int[]) AND day=ANY($2::date[])`, [turfIds, days]);
  put(b.rows, 'blocked');
  const c = await client.query(
    `SELECT turf_id,to_char(day,'YYYY-MM-DD') d,hour FROM slot_holds
     WHERE turf_id=ANY($1::int[]) AND day=ANY($2::date[]) AND expires_at>now() AND ($3::int IS NULL OR user_id<>$3::int)`, [turfIds, days, userId]);
  put(c.rows, 'held');
  return out;
}

function statusOf(turfId, date, hour, map) {
  const s = map.get(`${turfId}|${date}|${hour}`);
  if (s === 'booked') return 'booked';
  if (s === 'blocked') return 'unavailable';
  if (isPast(date, hour)) return 'unavailable';
  if (s === 'held') return 'held';
  return 'available';
}

/** Adds nextLabel / nextSlots (first 3 free hours today, else tomorrow) to mapped turfs. */
async function withNextSlots(client, turfs) {
  if (!turfs.length) return turfs;
  const today = nowIST().date;
  const days = [today, addDays(today, 1)];
  const map = await slotStateMap(client, turfs.map((t) => t.id), days);
  return turfs.map((t) => {
    for (let i = 0; i < days.length; i++) {
      const hrs = [];
      for (let h = t.openHour; h < t.closeHour && hrs.length < 3; h++) {
        if (statusOf(t.id, days[i], h, map) === 'available') hrs.push(h);
      }
      if (hrs.length) return { ...t, nextLabel: i === 0 ? 'Today' : 'Tomorrow', nextSlots: hrs };
    }
    return { ...t, nextLabel: '', nextSlots: [] };
  });
}

async function getSettings(client) {
  const { rows } = await client.query('SELECT key,value FROM settings');
  const m = Object.fromEntries(rows.map((r) => [r.key, Number(r.value)]));
  return { commissionPercent: m.commission_percent ?? 10, platformFeePercent: m.platform_fee_percent ?? 3 };
}

module.exports = { slotStateMap, statusOf, withNextSlots, getSettings };
