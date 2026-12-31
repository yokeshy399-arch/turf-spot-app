// Central configuration + startup validation. Fails fast on unsafe settings.
require('dotenv').config();

const env = process.env;
const isProd = env.NODE_ENV === 'production';

function fail(msg) {
  console.error(`\n[config] ${msg}\n`);
  process.exit(1);
}

const PLACEHOLDER = /change-this|changeme|secret$|password/i;

function validate() {
  if (!env.DATABASE_URL) fail('DATABASE_URL is missing. Copy .env.example to .env and fill it in.');
  if (!env.JWT_SECRET) fail('JWT_SECRET is missing.');
  if (env.JWT_SECRET.length < 32 || PLACEHOLDER.test(env.JWT_SECRET)) {
    if (isProd) fail('JWT_SECRET must be a random string of at least 32 characters. Generate one: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
    console.warn('[config] WARNING: weak JWT_SECRET. Fine for local testing only.');
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(env.ADMIN_EMAIL || '')) fail('ADMIN_EMAIL must be the Google account that should become the admin.');
  if (!env.GOOGLE_CLIENT_ID && env.NODE_ENV !== 'test') fail('GOOGLE_CLIENT_ID is missing. Use the OAuth *Web application* client ID from Google Cloud Console (see README).');

  if (isProd && !env.SUPPORT_EMAIL) fail('SUPPORT_EMAIL is required in production (shown in the Privacy Policy, Terms and the app).');
  if (!env.FIREBASE_SERVICE_ACCOUNT) console.warn('[config] FIREBASE_SERVICE_ACCOUNT not set: push notifications are disabled.');

  const hasKeys = !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
  if (!hasKeys) {
    if (isProd) fail('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are required in production.');
    console.warn('[config] Razorpay keys not set: online payments are disabled (Pay at turf still works).');
  } else {
    const mode = env.RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'LIVE' : 'TEST';
    console.log(`[config] Razorpay ${mode} mode`);
    if (isProd && !env.RAZORPAY_WEBHOOK_SECRET) fail('RAZORPAY_WEBHOOK_SECRET is required in production (webhooks confirm payments if the app is closed mid-payment).');
    if (!env.RAZORPAY_WEBHOOK_SECRET) console.warn('[config] RAZORPAY_WEBHOOK_SECRET not set: webhook endpoint disabled. Payments still confirm via the app + status polling.');
  }
}

module.exports = {
  isProd,
  validate,
  razorpayEnabled: () => !!(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET),
  // Razorpay Route: money is split at payment time (owner gets their share, platform keeps commission + fee).
  // Set ROUTE_ENABLED=false until Razorpay has enabled Route on your account: all money then goes to your account (legacy mode).
  routeEnabled: () => process.env.ROUTE_ENABLED !== 'false',
  route: () => ({ category: process.env.ROUTE_CATEGORY || 'services', subcategory: process.env.ROUTE_SUBCATEGORY || 'professional_services' }),
  allowPayAtTurf: env.ALLOW_PAY_AT_TURF !== 'false',
  corsOrigins: (env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
};
