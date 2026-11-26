// Minimal router: no framework, ':param' path segments, exact length match.
const routes = [];

function add(method, pattern, handler) {
  routes.push({ method, segments: pattern.split('/').filter(Boolean), handler });
}

function match(method, pathname) {
  const pathSegments = pathname.split('/').filter(Boolean);
  for (const route of routes) {
    if (route.method !== method || route.segments.length !== pathSegments.length) continue;
    const params = {};
    const matched = route.segments.every((segment, i) => {
      if (segment.startsWith(':')) {
        params[segment.slice(1)] = decodeURIComponent(pathSegments[i]);
        return true;
      }
      return segment === pathSegments[i];
    });
    if (matched) return { handler: route.handler, params };
  }
  return null;
}

module.exports = {
  get: (p, h) => add('GET', p, h),
  post: (p, h) => add('POST', p, h),
  put: (p, h) => add('PUT', p, h),
  patch: (p, h) => add('PATCH', p, h),
  del: (p, h) => add('DELETE', p, h),
  delete: (p, h) => add('DELETE', p, h),
  match,
};
