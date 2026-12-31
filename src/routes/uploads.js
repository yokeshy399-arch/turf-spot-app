const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { query } = require('../db');
const { requireRole } = require('../auth');
const { h, bad, HttpError } = require('../util');

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PER_USER = 150;

// Identify the file by its first bytes. We never trust the client's filename or Content-Type.
function sniff(b) {
  if (b.length > 12 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 2, parts: 4 } });
const perUser = rateLimit({
  windowMs: 10 * 60_000, limit: 40, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `u${req.user?.id}`, message: { error: 'Too many uploads. Please wait a few minutes.' },
});

const router = express.Router();
// Owners and admins can upload turf photos.
router.post('/images', requireRole('owner', 'admin'), perUser, (req, res, next) =>
  upload.single('image')(req, res, (e) => {
    if (e?.code === 'LIMIT_FILE_SIZE') return next(new HttpError(413, 'Photo is too large (max 4 MB).'));
    next(e ? bad('Invalid upload') : undefined);
  }),
  h(async (req, res) => {
    if (!req.file) throw bad('No photo received');
    const mime = sniff(req.file.buffer);
    if (!mime) throw new HttpError(415, 'Only JPG, PNG or WebP photos are allowed.');
    const n = (await query('SELECT COUNT(*)::int c FROM images WHERE uploader_id=$1', [req.user.id])).rows[0].c;
    if (n >= MAX_PER_USER) throw new HttpError(429, 'Photo limit reached. Remove unused photos or contact support.');
    const id = crypto.randomBytes(16).toString('hex');
    await query('INSERT INTO images(id,uploader_id,mime,size,data) VALUES ($1,$2,$3,$4,$5)', [id, req.user.id, mime, req.file.size, req.file.buffer]);
    res.status(201).json({ url: `/api/images/${id}` });
  }));

// Public read-only photo endpoint (turf photos are public).
const publicRouter = express.Router();
publicRouter.get('/:id', h(async (req, res) => {
  if (!/^[a-f0-9]{32}$/.test(req.params.id)) throw new HttpError(404, 'Not found');
  const r = (await query('SELECT mime,data FROM images WHERE id=$1', [req.params.id])).rows[0];
  if (!r) throw new HttpError(404, 'Not found');
  res.set({
    'Content-Type': r.mime,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  res.send(r.data);
}));

module.exports = { router, publicRouter };
