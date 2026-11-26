const fs = require('fs');
const http = require('http');
const path = require('path');

const { loadEnv } = require('./lib/env');
const { sendJson } = require('./lib/http');
const { createPool, closePool } = require('./db/pool');
const { reloadSettings } = require('./lib/settings');
const { startScheduler, stopScheduler } = require('./lib/scheduler');
const { serveStatic } = require('./middleware/static');
const { attachUser } = require('./middleware/session');
const router = require('./router');

loadEnv();

fs.readdirSync(path.join(__dirname, 'routes'))
  .filter((file) => file.endsWith('.routes.js'))
  .forEach((file) => require(path.join(__dirname, 'routes', file)));

const PORT = process.env.PORT || 3000;

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const { pathname, searchParams } = new URL(req.url, 'http://localhost');
  req.query = Object.fromEntries(searchParams);

  // Security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  try {
    if (pathname.startsWith('/api/')) {
      req.user = await attachUser(req);
      const match = router.match(req.method, pathname);
      if (!match) return sendJson(res, 404, { error: { code: 404, message: 'Not found.' } });
      req.params = match.params;
      await match.handler(req, res);
    } else if (!serveStatic(req, res, pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    }
  } catch (err) {
    console.error('Unhandled error:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: { code: 500, message: 'Internal server error.' } });
    }
  } finally {
    const user = req.user ? ` user=${req.user.id}` : '';
    console.log(`${req.method} ${pathname} -> ${res.statusCode} (${Date.now() - started}ms)${user}`);
  }
});

async function start() {
  await createPool();
  await reloadSettings();
  startScheduler();
  server.listen(PORT, () => console.log(`SlotHive server listening on http://localhost:${PORT}`));
}

async function shutdown() {
  console.log('Shutting down...');
  stopScheduler();
  server.close();
  await closePool();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
