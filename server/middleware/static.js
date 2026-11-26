const fs = require('fs');
const path = require('path');

const PUBLIC_ROOT = path.join(__dirname, '..', '..', 'public');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Stat cache to avoid disk thrashing on frequent asset requests
const statCache = new Map();
const STAT_CACHE_TTL_MS = 60 * 1000;

function getStat(filePath) {
  const now = Date.now();
  const cached = statCache.get(filePath);
  if (cached && (now - cached.time < STAT_CACHE_TTL_MS)) {
    return cached.stat;
  }
  try {
    const stat = fs.statSync(filePath);
    statCache.set(filePath, { stat, time: now });
    return stat;
  } catch {
    statCache.set(filePath, { stat: null, time: now });
    return null;
  }
}

// Serves a file from /public for the given pathname; returns true if handled.
function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? '/auth/login.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC_ROOT, relative));

  if (!filePath.startsWith(PUBLIC_ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }

  // Do not expose sensitive uploads (e.g. student ID cards) publicly through static file serving
  const normalizedRel = relative.replace(/\\/g, '/').toLowerCase();
  if (normalizedRel.startsWith('/uploads/idcards') || normalizedRel.startsWith('uploads/idcards')) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden: Protected upload resource.');
    return true;
  }

  const stat = getStat(filePath);
  if (!stat || stat.isDirectory()) {
    return false;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';

  const headers = {
    'Content-Type': contentType,
    'Content-Length': stat.size,
  };

  // Cache control: HTML and application JS/CSS/JSON should revalidate so updates take effect immediately
  if (ext === '.html' || ext === '.js' || ext === '.css' || ext === '.json') {
    headers['Cache-Control'] = 'no-cache, must-revalidate';
  } else {
    headers['Cache-Control'] = 'public, max-age=86400';
  }

  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
  return true;
}

module.exports = { serveStatic };
