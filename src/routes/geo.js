const router = require('express').Router();
const india = require('../data/india');
const { h, bad } = require('../util');

// Public lists used by the turf location form (state -> district).
router.get('/states', (req, res) => res.json(Object.keys(india).sort()));
router.get('/districts', h(async (req, res) => {
  const list = india[String(req.query.state || '')];
  if (!list) throw bad('Unknown state');
  res.json([...list].sort());
}));

module.exports = router;
