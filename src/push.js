const { query } = require('./db');

// Push notifications through Firebase Cloud Messaging (FCM).
// Configure with FIREBASE_SERVICE_ACCOUNT = the service-account JSON (raw JSON or base64 of it). Without it, push is a silent no-op.
let sender;          // function(tokens, {title, body, data}) -> Promise<string[]>  (returns invalid tokens)
let initialised = false;
const setSender = (f) => { sender = f; initialised = true; }; // tests

function buildFirebaseSender() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const json = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    const admin = require('firebase-admin');
    admin.initializeApp({ credential: admin.credential.cert(json) });
    const dead = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);
    return async (tokens, { title, body, data }) => {
      const res = await admin.messaging().sendEachForMulticast({
        tokens, notification: { title, body },
        data: Object.fromEntries(Object.entries(data || {}).map(([k, v]) => [k, String(v)])),
        android: { priority: 'high' },
      });
      return res.responses.map((r, i) => (!r.success && dead.has(r.error?.code) ? tokens[i] : null)).filter(Boolean);
    };
  } catch (e) {
    console.error('[push] FIREBASE_SERVICE_ACCOUNT is invalid, push disabled:', e.message);
    return null;
  }
}

const getSender = () => {
  if (!initialised) { initialised = true; sender = buildFirebaseSender(); if (!sender) console.warn('[push] Firebase not configured: push notifications are disabled.'); }
  return sender;
};

/** Sends a notification to every device of a user. Never throws. */
async function notifyUser(userId, title, body, data = {}) {
  try {
    const send = getSender();
    if (!send || !userId) return;
    const tokens = (await query('SELECT token FROM device_tokens WHERE user_id=$1', [userId])).rows.map((r) => r.token);
    if (!tokens.length) return;
    const invalid = await send(tokens, { title, body, data });
    if (invalid?.length) await query('DELETE FROM device_tokens WHERE token = ANY($1::text[])', [invalid]);
  } catch (e) { console.error('[push] send failed:', e.message); }
}

module.exports = { notifyUser, setSender };
