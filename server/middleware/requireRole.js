const { sendError } = require('../lib/http');

function requireAuth(req, res) {
  if (!req.user) {
    sendError(res, 401, 'Not authenticated.');
    return false;
  }

  // If must_change_password flag is set, block all API routes except change-password, logout, and auth/me
  if (req.user.mustChangePassword) {
    const urlPath = req.url ? req.url.split('?')[0] : '';
    const allowedEndpoints = ['/api/auth/change-password', '/api/auth/logout', '/api/auth/me'];
    if (!allowedEndpoints.includes(urlPath)) {
      sendError(res, 403, 'Password change required before accessing the system.');
      return false;
    }
  }

  return true;
}

function requireRole(req, res, roles) {
  if (!requireAuth(req, res)) return false;
  if (roles.includes(req.user.role)) return true;
  sendError(res, 403, 'Forbidden for this role.');
  return false;
}

module.exports = { requireAuth, requireRole };
