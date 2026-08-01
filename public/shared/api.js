const BASE = '/api';

async function request(method, path, body) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
  };
  if (body !== undefined) opts.body = JSON.stringify(body);

  const res = await fetch(BASE + path, opts);

  if (res.status === 401 && !path.startsWith('/auth/')) {
    window.location.href = '/auth/login.html';
    return new Promise(() => {});
  }

  let data = null;
  try { data = await res.json(); } catch { /* no body, e.g. CSV export */ }

  if (!res.ok) {
    const message = (data && data.error && data.error.message) || `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data;
}

export const api = {
  get: (path) => request('GET', path),
  post: (path, body) => request('POST', path, body),
  put: (path, body) => request('PUT', path, body),
  patch: (path, body) => request('PATCH', path, body),
  del: (path) => request('DELETE', path),
};
