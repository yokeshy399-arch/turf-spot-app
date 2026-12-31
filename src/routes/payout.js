const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { query } = require('../db');
const { requireRole } = require('../auth');
const config = require('../config');
const { h, bad, HttpError } = require('../util');
const { verifyGoogleToken } = require('../google');
const { audit } = require('../audit');
const payout = require('../services/payout');

router.use(requireRole('owner'));

const view = (r) => (!r ? { status: 'none' } : {
  status: r.status, statusDetail: r.status_detail, legalName: r.legal_name, businessType: r.business_type,
  bankLast4: r.bank_last4, ifsc: r.ifsc, beneficiary: r.beneficiary, panLast4: r.pan_last4,
});

router.get('/', h(async (req, res) => {
  if (!config.routeEnabled()) return res.json({ routeEnabled: false, status: 'not_required' });
  const row = await payout.sync(req.user.id); // refresh from Razorpay while it is still being verified
  res.json({ routeEnabled: true, businessTypes: payout.BUSINESS_TYPES, ...view(row) });
}));

// Save / change bank details. Sensitive, so it needs a fresh Google confirmation, is rate limited, and the numbers are never stored.
const perUser = (limit, extra = {}) => rateLimit({ windowMs: 3600_000, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `u${req.user?.id}`, message: { error: 'Too many attempts. Try again in an hour.' }, ...extra });
// 10 saves per hour that actually reach Razorpay, and 60 attempts per hour of any kind (typos are free, abuse is not).
router.post('/', perUser(60), perUser(10, { skipFailedRequests: true }), h(async (req, res) => {
  const idToken = String(req.body.idToken || '');
  if (idToken.length < 100 || idToken.length > 4096) throw bad('Please confirm with Google to save bank details.');
  const g = await verifyGoogleToken(idToken);
  const me = (await query('SELECT google_sub FROM users WHERE id=$1', [req.user.id])).rows[0];
  if (!me?.google_sub || me.google_sub !== g.sub) throw new HttpError(403, 'Please confirm with the same Google account you signed in with.');
  const row = await payout.onboard(req.user, req.body);
  audit(req, 'payout.update', req.user.id, { status: row.status, bankLast4: row.bank_last4 });
  res.status(201).json({ routeEnabled: true, businessTypes: payout.BUSINESS_TYPES, ...view(row) });
}));

module.exports = router;
