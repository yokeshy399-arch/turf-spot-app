
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const ssl = process.env.DATABASE_SSL === 'true'
    ? {
      ca: fs.readFileSync(
          path.join(__dirname, '..', 'certs', 'prod-ca-2021.crt'),
          'utf8'
      ),
      rejectUnauthorized: true,
    }
    : undefined;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl,
  max: 10,
  statement_timeout: 15000,
});

pool.on('error', (e) => {
  console.error('[db] idle client error', e.message);
});

async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

module.exports = {
  pool,
  query: (t, p) => pool.query(t, p),
  tx,
};
