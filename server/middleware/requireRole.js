const { sendError } = require('../lib/http');

function requireAuth(req, res) {
  if (req.user) return true;
  sendError(res, 401, 'Not authenticated.');
  return false;
}

function requireRole(req, res, roles) {
  if (!requireAuth(req, res)) return false;
  if (roles.includes(req.user.role)) return true;
  sendError(res, 403, 'Forbidden for this role.');
  return false;
}

module.exports = { requireAuth, requireRole };
