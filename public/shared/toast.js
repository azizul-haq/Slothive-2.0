// Re-export showToast from the consolidated ui.js component library for backward compatibility
import { showToast } from './ui.js';

export const toast = {
  success: (msg) => showToast(msg, 'success'),
  error: (msg) => showToast(msg, 'error'),
  warning: (msg) => showToast(msg, 'warning'),
  info: (msg) => showToast(msg, 'info'),
};

export { showToast };
export default toast;
