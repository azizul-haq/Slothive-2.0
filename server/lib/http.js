const MAX_BODY_BYTES = 120 * 1024 * 1024; // 120MB to accommodate presentation file uploads

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendError(res, status, message) {
  sendJson(res, status, { error: { code: status, message } });
}

// Business errors: `throw httpError(409, 'Already taken.')`.
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// Wraps a route handler so both expected (status-carrying) errors and
// unexpected failures produce a consistent JSON response and a log line.
function handle(fn, fallbackMessage) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err.status) return sendError(res, err.status, err.message);
      console.error(fallbackMessage, err);
      sendError(res, 500, fallbackMessage);
    }
  };
}

// Oracle DATE columns come back as JS Date objects, which JSON-serialize to
// full UTC ISO timestamps and shift the calendar date by the timezone.
// Re-format to the plain YYYY-MM-DD the user entered.
function fmtDate(d) {
  if (!(d instanceof Date)) return d;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Times are stored as VARCHAR2(5) in 24-hour "HH:MM" form. Re-format to
// 12-hour "h:MM AM/PM" for display, leaving already-formatted values alone.
function fmtTime(t) {
  if (t == null) return t;
  const str = String(t).trim();
  if (!str || /[ap]m$/i.test(str)) return str;
  const [h, m] = str.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return str;
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

module.exports = { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime };
