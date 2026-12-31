const config = require('./config');
config.validate();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { pool } = require('./db');

const app = express();
app.disable('x-powered-by');
// Behind a reverse proxy / PaaS (Render, Railway, Nginx) so req.ip and https detection are correct.
app.set('trust proxy', process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : (config.isProd ? 1 : false));

app.use(helmet());
// Native apps do not use CORS. Only allow browser origins you list explicitly in CORS_ORIGINS.
app.use(cors({ origin: config.corsOrigins.length ? config.corsOrigins : false }));

if (config.isProd) {
  app.use((req, res, next) => {
    if (req.secure) return next();
    res.status(426).json({ error: 'HTTPS is required' });
  });
}

app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Please slow down.' } }));

app.get('/api/health', (req, res) => res.json({ ok: true }));

const payments = require('./routes/payments');
// Webhook needs the raw bytes (signature is computed over them), so it is mounted BEFORE express.json().
app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '200kb' }), payments.webhook);

app.use(express.json({ limit: '100kb' }));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/geo', require('./routes/geo'));
app.use('/api/legal', require('./routes/legal').api);
app.use('/legal', require('./routes/legal').web);
app.use('/api/devices', require('./routes/devices'));
app.use('/api/payments', payments);
app.use('/api/images', require('./routes/uploads').publicRouter);
app.use('/api/uploads', require('./routes/uploads').router);
app.use('/api', require('./routes/account'));
app.use('/api/turfs', require('./routes/turfs'));
app.use('/api/reviews', require('./routes/reviews'));
app.use('/api/bookings', require('./routes/bookings'));
app.use('/api/owner/payout', require('./routes/payout'));
app.use('/api/owner', require('./routes/owner'));
app.use('/api/admin', require('./routes/admin'));

app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  if (err.status) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  if (err.code === '23505') return res.status(409).json({ error: 'That already exists or was just booked by someone else.' });
  if (err.code === '23503') return res.status(400).json({ error: 'Related record not found.' });
  console.error(err); // never send internals to the client
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

// Housekeeping: expired holds, old sessions, unused photos.
setInterval(() => {
  pool.query('DELETE FROM slot_holds WHERE expires_at < now()').catch(() => {});
  pool.query("DELETE FROM sessions WHERE expires_at < now() - interval '7 days'").catch(() => {});
  // photos that were uploaded but never attached to a turf
  pool.query(`DELETE FROM images i WHERE i.created_at < now() - interval '2 days'
    AND NOT EXISTS (SELECT 1 FROM turfs t WHERE ('/api/images/' || i.id) = ANY(t.images))`).catch(() => {});
}, 10 * 60_000).unref();

// Booking reminders (about 2 hours before the game).
setInterval(() => require('./services/notify').sendReminders().catch((e) => console.error('[reminders]', e.message)), 5 * 60_000).unref();

if (require.main === module) {
  const port = process.env.PORT || 4000;
  app.listen(port, () => console.log(`TurfSpot API running on http://localhost:${port}`));
}
module.exports = app;
