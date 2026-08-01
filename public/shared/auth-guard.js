import { api } from './api.js';

export async function guard(requiredRole) {
  try {
    const { user } = await api.get('/auth/me');
    if (requiredRole && user.role !== requiredRole) {
      window.location.href = `/${user.role}/dashboard.html`;
      return null;
    }
    return user;
  } catch {
    window.location.href = '/auth/login.html';
    return null;
  }
}
