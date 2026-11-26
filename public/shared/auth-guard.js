import { api } from './api.js';

export async function guard(requiredRole) {
  try {
    const { user } = await api.get('/auth/me');
    if (user.mustChangePassword) {
      window.location.href = '/auth/change-password.html';
      return null;
    }
    if (requiredRole) {
      const allowed = Array.isArray(requiredRole) ? requiredRole : [requiredRole];
      if (!allowed.includes(user.role)) {
        window.location.href = `/${user.role}/dashboard.html`;
        return null;
      }
    }
    return user;
  } catch {
    window.location.href = '/auth/login.html';
    return null;
  }
}

export async function requireAuth(requiredRole) {
  return guard(requiredRole);
}

export default guard;
