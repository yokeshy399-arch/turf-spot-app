const { query } = require('./db');
// Records security-relevant admin/owner actions. Never throws.
const audit = (req, action, target = '', meta = {}) =>
  query('INSERT INTO audit_log(actor_id,action,target,meta,ip) VALUES ($1,$2,$3,$4,$5)',
    [req.user?.id ?? null, action, String(target), JSON.stringify(meta), req.ip || '']).catch((e) => console.error('[audit]', e.message));
module.exports = { audit };
