const { OAuth2Client } = require('google-auth-library');
const { HttpError } = require('./util');

const client = new OAuth2Client();
let override = null;
const setVerifier = (f) => { override = f; }; // tests

/** Verifies a Google ID token (signature, issuer, expiry, audience) and returns the trusted profile. */
async function verifyGoogleToken(idToken) {
  if (override) return override(idToken);
  const audience = String(process.env.GOOGLE_CLIENT_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!audience.length) throw new HttpError(503, 'Google sign-in is not configured on the server.');
  let p;
  try {
    p = (await client.verifyIdToken({ idToken, audience })).getPayload();
  } catch (e) {
    console.error('[google] token rejected:', e.message);
    throw new HttpError(401, 'Google sign-in could not be verified. Please try again.');
  }
  if (!p?.sub || !p.email || p.email_verified !== true) throw new HttpError(401, 'Your Google email is not verified.');
  return { sub: p.sub, email: p.email.toLowerCase(), name: (p.name || p.email.split('@')[0]).slice(0, 80), picture: String(p.picture || '').slice(0, 300) };
}

module.exports = { verifyGoogleToken, setVerifier };
