const IST_MS = 19800000; // UTC+5:30

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function nowIST() {
  const d = new Date(Date.now() + IST_MS);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}
// Strict calendar check: '2027-02-30' must be rejected (JavaScript silently rolls it over to March 2).
function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}
function addDays(s, n) { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function isPast(date, hour) { const n = nowIST(); return date < n.date || (date === n.date && hour <= n.hour); }
function startMs(date, hour) { return Date.parse(date + 'T00:00:00Z') + hour * 3600000 - IST_MS; }

// Dynamic pricing: evening peak (6-10pm) +25%, early morning (before 10am) -10%, weekends +15%.
// Exact integer arithmetic (no floating point), rounded to the nearest 10 rupees, halves rounded up.
function slotPrice(base, date, hour) {
  let n = 1, d = 1;
  if (hour >= 18 && hour < 22) { n *= 5; d *= 4; } else if (hour < 10) { n *= 9; d *= 10; }
  const dow = new Date(date + 'T00:00:00Z').getUTCDay();
  if (dow === 0 || dow === 6) { n *= 23; d *= 20; }
  return Math.floor((2 * base * n + 10 * d) / (20 * d)) * 10;
}

function validateHours(turf, date, hours) {
  if (!isDate(date)) throw bad('Invalid date');
  const n = nowIST();
  if (date < n.date || date > addDays(n.date, 90)) throw bad('Date is out of range');
  if (!Array.isArray(hours) || hours.length < 1 || hours.length > 4) throw bad('Select 1 to 4 hours');
  const hs = hours.map(Number);
  if (!hs.every(Number.isInteger)) throw bad('Invalid hours');
  hs.sort((a, b) => a - b);
  for (let i = 1; i < hs.length; i++) if (hs[i] !== hs[i - 1] + 1) throw bad('Hours must be consecutive');
  if (hs[0] < turf.open_hour || hs[hs.length - 1] >= turf.close_hour) throw bad('Outside operating hours');
  if (hs.some((x) => isPast(date, x))) throw bad('That slot is in the past');
  return hs;
}

module.exports = { HttpError, bad, h, nowIST, isDate, addDays, isPast, startMs, slotPrice, validateHours };
