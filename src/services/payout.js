const { query } = require('../db');
const config = require('../config');
const { getClient } = require('../razorpay');
const { HttpError, bad } = require('../util');
const { notifyUser } = require('../push');
const india = require('../data/india');

const BUSINESS_TYPES = ['individual', 'proprietorship', 'partnership', 'private_limited', 'public_limited', 'llp', 'trust', 'society', 'ngo', 'huf'];
const PAN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const GST = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/;
const STATUS = { activated: 'activated', under_review: 'under_review', needs_clarification: 'needs_clarification', suspended: 'suspended', rejected: 'rejected' };

/** Validates and normalises the onboarding form. Account number / PAN are passed to Razorpay and never stored or logged. */
function parseForm(b) {
  const s = (v, max) => String(v ?? '').trim().slice(0, max);
  const d = {
    legalName: s(b.legalName, 120), businessType: s(b.businessType, 30), pan: s(b.pan, 10).toUpperCase(), gst: s(b.gst, 15).toUpperCase(),
    accountNumber: s(b.accountNumber, 20).replace(/\s/g, ''), confirmAccountNumber: s(b.confirmAccountNumber, 20).replace(/\s/g, ''),
    ifsc: s(b.ifsc, 11).toUpperCase(), beneficiaryName: s(b.beneficiaryName, 120),
    street: s(b.street, 100), city: s(b.city, 60), state: s(b.state, 60), pin: s(b.pin, 6),
  };
  if (!/^[\p{L}0-9 .,&'()/-]{2,120}$/u.test(d.legalName)) throw bad('Enter your legal name or business name exactly as on your PAN');
  if (!BUSINESS_TYPES.includes(d.businessType)) throw bad('Choose a business type');
  if (!PAN.test(d.pan)) throw bad('Enter a valid PAN (like ABCDE1234F)');
  if (d.gst && !GST.test(d.gst)) throw bad('Enter a valid GSTIN or leave it empty');
  if (!/^\d{9,18}$/.test(d.accountNumber)) throw bad('Enter a valid bank account number (9 to 18 digits)');
  if (d.accountNumber !== d.confirmAccountNumber) throw bad('Account numbers do not match');
  if (!IFSC.test(d.ifsc)) throw bad('Enter a valid IFSC code (like HDFC0001234)');
  if (!/^[\p{L} .'-]{2,120}$/u.test(d.beneficiaryName)) throw bad('Enter the account holder name as in your bank records');
  if (d.street.length < 3 || d.city.length < 2 || !india[d.state] || !/^\d{6}$/.test(d.pin)) throw bad('Enter your full address (street, city, state, PIN)');
  return d;
}

// Razorpay errors carry a human description; show it (never include the request, which has PAN/bank details).
async function rz(step, fn) {
  try { return await fn(); } catch (e) {
    const msg = e?.error?.description || e?.message || 'unknown error';
    console.error(`[route] ${step} failed:`, msg);
    throw new HttpError(e?.statusCode && e.statusCode < 500 ? 400 : 502, `Razorpay could not ${step}: ${msg}`);
  }
}

const detailOf = (product) => (product?.requirements || []).slice(0, 4).map((r) => `${r.field_reference}${r.reason_code ? ` (${r.reason_code})` : ''}`).join(', ');

/** Online payment is offered for a turf only if its owner can receive payouts. */
async function refreshTurfPayments(ownerId) {
  await query("UPDATE turfs SET online_payments = EXISTS (SELECT 1 FROM owner_payouts p WHERE p.owner_id=$1 AND p.status='activated') WHERE owner_id=$1", [ownerId]);
}

/** Creates (or resumes) the Razorpay linked account for this owner, then sets the bank account. Safe to retry after a failure. */
async function onboard(user, form) {
  if (!config.routeEnabled()) throw bad('Payouts are handled directly by TurfSpot right now. No bank details are needed.');
  if (!user.phone) throw bad('Add your mobile number in Profile first');
  const d = parseForm(form);
  const rzp = getClient();
  let row = (await query('SELECT * FROM owner_payouts WHERE owner_id=$1', [user.id])).rows[0];

  if (!row?.rzp_account_id) {
    const cat = config.route();
    const acc = await rz('create your payout account', () => rzp.accounts.create({
      email: user.email, phone: user.phone, type: 'route', reference_id: `turfspot_owner_${user.id}`,
      legal_business_name: d.legalName, business_type: d.businessType, contact_name: d.legalName,
      profile: {
        category: cat.category, subcategory: cat.subcategory,
        addresses: { registered: { street1: d.street, street2: '-', city: d.city, state: d.state.toUpperCase(), postal_code: d.pin, country: 'IN' } },
      },
      legal_info: { pan: d.pan, ...(d.gst ? { gst: d.gst } : {}) },
    }));
    row = (await query(
      `INSERT INTO owner_payouts(owner_id,legal_name,business_type,rzp_account_id,pan_last4) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (owner_id) DO UPDATE SET rzp_account_id=EXCLUDED.rzp_account_id, legal_name=EXCLUDED.legal_name, business_type=EXCLUDED.business_type, pan_last4=EXCLUDED.pan_last4, updated_at=now()
       RETURNING *`, [user.id, d.legalName, d.businessType, acc.id, d.pan.slice(-4)])).rows[0];
  }

  if (!row.rzp_stakeholder_id) {
    const sh = await rz('add your KYC details', () => rzp.stakeholders.create(row.rzp_account_id, {
      name: d.legalName, email: user.email, phone: { primary: user.phone }, percentage_ownership: 100, kyc: { pan: d.pan },
    }));
    row = (await query('UPDATE owner_payouts SET rzp_stakeholder_id=$2, updated_at=now() WHERE owner_id=$1 RETURNING *', [user.id, sh.id])).rows[0];
  }

  if (!row.rzp_product_id) {
    const pr = await rz('enable payouts', () => rzp.products.requestProductConfiguration(row.rzp_account_id, { product_name: 'route', tnc_accepted: true }));
    row = (await query('UPDATE owner_payouts SET rzp_product_id=$2, updated_at=now() WHERE owner_id=$1 RETURNING *', [user.id, pr.id])).rows[0];
  }

  const prod = await rz('save your bank account', () => rzp.products.edit(row.rzp_account_id, row.rzp_product_id, {
    settlements: { account_number: d.accountNumber, ifsc_code: d.ifsc, beneficiary_name: d.beneficiaryName }, tnc_accepted: true,
  }));
  row = (await query(
    `UPDATE owner_payouts SET status=$2, status_detail=$3, bank_last4=$4, ifsc=$5, beneficiary=$6, updated_at=now() WHERE owner_id=$1 RETURNING *`,
    [user.id, STATUS[prod.activation_status] || 'under_review', detailOf(prod), d.accountNumber.slice(-4), d.ifsc, d.beneficiaryName])).rows[0];
  await refreshTurfPayments(user.id);
  return row;
}

/** Asks Razorpay for the latest status (the source of truth) and updates our copy. */
async function sync(ownerId) {
  const row = (await query('SELECT * FROM owner_payouts WHERE owner_id=$1', [ownerId])).rows[0];
  if (!row?.rzp_account_id || !row.rzp_product_id || !config.routeEnabled()) return row;
  let prod;
  try { prod = await getClient().products.fetch(row.rzp_account_id, row.rzp_product_id); }
  catch (e) { console.error('[route] status fetch failed:', e?.error?.description || e.message); return row; }
  const status = STATUS[prod.activation_status] || row.status;
  const detail = detailOf(prod);
  if (status === row.status && detail === row.status_detail) return row;
  const next = (await query('UPDATE owner_payouts SET status=$2, status_detail=$3, updated_at=now() WHERE owner_id=$1 RETURNING *', [ownerId, status, detail])).rows[0];
  await refreshTurfPayments(ownerId);
  if (status === 'activated') notifyUser(ownerId, 'Payouts are active ✅', 'Customers can now pay you online. Your share is sent to your bank automatically.', { type: 'payout' });
  else if (status === 'needs_clarification') notifyUser(ownerId, 'Action needed for payouts', detail ? `Razorpay needs: ${detail}` : 'Please check your bank details in the app.', { type: 'payout' });
  return next;
}

/** Webhook: any account / product event for a linked account we know -> re-sync from Razorpay. */
async function syncFromEvent(evt) {
  const ids = [...new Set(JSON.stringify(evt).match(/acc_[A-Za-z0-9]{8,}/g) || [])];
  if (!ids.length) return;
  const rows = (await query('SELECT owner_id FROM owner_payouts WHERE rzp_account_id = ANY($1::text[])', [ids])).rows;
  for (const r of rows) await sync(r.owner_id);
}

/** Who gets the owner's share for a booking on this turf? null = platform keeps everything (no split). Throws if the owner cannot receive money yet. */
async function routeFor(c, turf) {
  if (!config.routeEnabled()) return null;
  const o = (await c.query('SELECT u.role, p.rzp_account_id, p.status FROM users u LEFT JOIN owner_payouts p ON p.owner_id=u.id WHERE u.id=$1', [turf.owner_id])).rows[0];
  if (o?.role === 'admin') return null;
  if (o?.status === 'activated' && o.rzp_account_id) return { account: o.rzp_account_id };
  throw new HttpError(409, 'This turf accepts "Pay at turf" only for now. Online payment will be available soon.');
}

module.exports = { onboard, sync, syncFromEvent, routeFor, refreshTurfPayments, BUSINESS_TYPES };
