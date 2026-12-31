const express = require('express');
const { docs, company, UPDATED } = require('../legalContent');
const { HttpError } = require('../util');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const NAMES = { privacy: 'Privacy Policy', terms: 'Terms of Service', refund: 'Refunds', 'delete-account': 'Delete account' };

function page(key) {
  const d = docs()[key];
  const body = d.sections.map((s) =>
    `<h2>${esc(s.h)}</h2>${(s.p || []).map((p) => `<p>${esc(p)}</p>`).join('')}${s.ul ? `<ul>${s.ul.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}`).join('');
  const nav = Object.entries(NAMES).map(([k, n]) => `<a href="/legal/${k}">${esc(n)}</a>`).join(' · ');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(d.title)} – ${esc(company().name)}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:24px;color:#1b2a22}h1{font-size:28px;margin-bottom:0}h2{margin-top:28px;font-size:19px}
.u{color:#667;font-size:13px}nav{margin:14px 0 22px;font-size:14px}a{color:#0e9f6e}li{margin:4px 0}</style></head>
<body><h1>${esc(d.title)}</h1><div class="u">${esc(company().name)} · Last updated ${esc(UPDATED)}</div><nav>${nav}</nav>${body}</body></html>`;
}

// Public web pages (use these links in Google Play, Google sign-in consent screen and Razorpay).
const web = express.Router();
web.get('/:doc', (req, res, next) => {
  if (!docs()[req.params.doc]) return next(new HttpError(404, 'Not found'));
  res.set('Cache-Control', 'public, max-age=300').type('html').send(page(req.params.doc));
});

// The same text as JSON for the in-app screens.
const api = express.Router();
api.get('/contact', (req, res) => { const c = company(); res.json({ companyName: c.name, supportEmail: c.email, supportPhone: c.phone }); });
api.get('/:doc', (req, res, next) => {
  const d = docs()[req.params.doc];
  if (!d) return next(new HttpError(404, 'Not found'));
  res.json({ ...d, updated: UPDATED });
});

module.exports = { web, api };
