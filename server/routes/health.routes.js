const router = require('../router');
const { withConnection, oracledb } = require('../db/pool');
const { sendJson, handle } = require('../lib/http');

const startedAt = Date.now();

router.get('/api/health', handle(async (req, res) => {
  let dbStatus = 'ok';
  let dbError = null;

  try {
    await withConnection((conn) => conn.execute('SELECT 1 FROM dual'));
  } catch (err) {
    dbStatus = 'unreachable';
    dbError = err.message;
  }

  sendJson(res, dbStatus === 'ok' ? 200 : 503, {
    status: dbStatus === 'ok' ? 'ok' : 'degraded',
    service: 'SlotHive',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    database: {
      status: dbStatus,
      driver: 'node-oracledb',
      error: dbError,
    },
    nodeVersion: process.version,
  });
}, 'Health check failed.'));
