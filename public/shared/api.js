// Lightweight fetch wrapper with JSON handling, error extraction, and 401 redirect
const BASE = '/api';

export async function apiFetch(url, options = {}) {
  const targetUrl = url.startsWith('/api/') || url === '/api' || url.startsWith('http://') || url.startsWith('https://')
    ? url
    : (url.startsWith('/') ? BASE + url : BASE + '/' + url);

  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };

  const opts = {
    ...options,
    headers,
    credentials: options.credentials || 'include',
  };

  if (opts.body !== undefined && typeof opts.body === 'object' && !(opts.body instanceof FormData) && !(opts.body instanceof Blob)) {
    opts.body = JSON.stringify(opts.body);
  }

  const res = await fetch(targetUrl, opts);

  if (res.status === 401 && !targetUrl.includes('/auth/login') && !targetUrl.includes('/auth/signup')) {
    window.location.href = '/auth/login.html';
    return new Promise(() => {}); // Halts downstream execution on redirect
  }

  let data = null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try { data = await res.json(); } catch { data = null; }
  } else {
    try { data = await res.text(); } catch { data = null; }
  }

  if (!res.ok) {
    const message = (data && data.error && data.error.message) ||
                    (typeof data === 'string' && data.trim()) ||
                    `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    err.data = data;
    throw err;
  }

  return data;
}

export const api = {
  get: (path, opts) => apiFetch(path, { ...opts, method: 'GET' }),
  post: (path, body, opts) => apiFetch(path, { ...opts, method: 'POST', body }),
  put: (path, body, opts) => apiFetch(path, { ...opts, method: 'PUT', body }),
  patch: (path, body, opts) => apiFetch(path, { ...opts, method: 'PATCH', body }),
  del: (path, opts) => apiFetch(path, { ...opts, method: 'DELETE' }),
  delete: (path, opts) => apiFetch(path, { ...opts, method: 'DELETE' }),
};

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// Global term (semester / exam type) helpers — kept as no-ops for backward
// compatibility after removing the global topbar term dropdowns.
// ---------------------------------------------------------------------------
function clearStaleTermStorage() {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('sh_semester');
      localStorage.removeItem('sh_exam_type');
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('sh_semester');
      sessionStorage.removeItem('sh_exam_type');
    }
  } catch { /* ignore storage errors */ }
}

clearStaleTermStorage();

export function getSelectedTerm() {
  clearStaleTermStorage();
  return {
    semester: '',
    examType: '',
  };
}

export function setSelectedTerm() {
  clearStaleTermStorage();
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('slothive:term-change', {
      detail: { semester: '', examType: '' },
    }));
  }
}

export function appendTermParams(path) {
  clearStaleTermStorage();
  return path;
}

