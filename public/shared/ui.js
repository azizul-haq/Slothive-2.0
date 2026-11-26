/**
 * SlotHive UI Component Library
 * Reusable, accessible, zero-dependency ES module components matching SlotHive theme.
 *
 * Usage Examples:
 *
 * // 1. Toast notifications:
 * import { showToast } from './ui.js';
 * showToast('User created successfully!', 'success'); // auto-dismisses after 4s
 * showToast('Network connection failed.', 'error');
 *
 * // 2. Confirm Dialog:
 * import { confirmDialog } from './ui.js';
 * const confirmed = await confirmDialog({
 *   title: 'Deactivate Account',
 *   message: 'Are you sure you want to deactivate this account? User will be logged out.',
 *   confirmText: 'Deactivate',
 *   danger: true
 * });
 * if (confirmed) { ... }
 *
 * // 3. Accessible Modal with focus trap, loading state & error banner:
 * import { openModal, formField } from './ui.js';
 * const input = formField.text({ label: 'Course Code', name: 'code', required: true });
 * const modal = openModal({
 *   title: 'Add Course',
 *   bodyHtmlOrNode: input,
 *   submitText: 'Save',
 *   onSubmit: async ({ setError, setLoading, close }) => {
 *     const val = input.querySelector('input').value.trim();
 *     if (!val) { setError('Course code is required.'); return false; }
 *     // async saving handled automatically with loading state and error handling
 *   }
 * });
 *
 * // 4. Pagination Bar:
 * import { renderPagination } from './ui.js';
 * renderPagination(document.getElementById('pagination-container'), {
 *   page: 1,
 *   limit: 10,
 *   total: 45,
 *   onChange: (newPage) => loadUsers(newPage)
 * });
 */

export { apiFetch, escapeHtml } from './api.js';

// ============================================================================
// 1. TOAST NOTIFICATIONS (showToast)
// ============================================================================

const TOAST_VARIANTS = {
  success: {
    border: 'border-ok/40',
    iconColor: 'text-ok',
    icon: 'ti-circle-check',
    role: 'status',
  },
  error: {
    border: 'border-danger/40',
    iconColor: 'text-danger',
    icon: 'ti-alert-circle',
    role: 'alert',
  },
  warning: {
    border: 'border-warn/40',
    iconColor: 'text-warn',
    icon: 'ti-alert-triangle',
    role: 'status',
  },
  info: {
    border: 'border-accent/40',
    iconColor: 'text-accent2',
    icon: 'ti-info-circle',
    role: 'status',
  },
};

// Aliases for compatibility with legacy variants ('ok', 'danger', 'warn', 'neutral')
const VARIANT_ALIASES = {
  ok: 'success',
  danger: 'error',
  warn: 'warning',
  neutral: 'info',
};

let toastContainer = null;

function ensureToastContainer() {
  if (!toastContainer || !document.body.contains(toastContainer)) {
    toastContainer = document.createElement('div');
    toastContainer.id = 'toast-container';
    toastContainer.className =
      'fixed top-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none px-4 sm:px-0';
    toastContainer.setAttribute('aria-live', 'polite');
    toastContainer.setAttribute('aria-atomic', 'false');
    document.body.appendChild(toastContainer);
  }
  return toastContainer;
}

/**
 * Display an accessible, auto-dismissing toast notification stacked at top-right.
 * Uses textContent to guarantee zero user-data HTML injection.
 *
 * @param {string} message - Notification text
 * @param {'success'|'error'|'info'|'warning'|'ok'|'danger'|'warn'|'neutral'} [type='info'] - Variant
 * @param {number} [duration=4000] - Duration in ms before auto-dismiss (4s default)
 */
export function showToast(message, type = 'info', duration = 4000) {
  const normalizedType = VARIANT_ALIASES[type] || type;
  const variant = TOAST_VARIANTS[normalizedType] || TOAST_VARIANTS.info;
  const container = ensureToastContainer();

  const toast = document.createElement('div');
  toast.className = `card pointer-events-auto border ${variant.border} bg-s1 text-tx shadow-hive text-sm py-2.5 px-3.5 flex items-center gap-3 transition-all duration-200 transform translate-y-0 opacity-100`;
  toast.setAttribute('role', variant.role);

  // Icon
  const icon = document.createElement('i');
  icon.className = `ti ${variant.icon} ${variant.iconColor} text-lg shrink-0`;
  toast.appendChild(icon);

  // Message (safely rendered using textContent)
  const msgSpan = document.createElement('span');
  msgSpan.className = 'flex-1 text-xs sm:text-sm font-medium leading-snug break-words';
  msgSpan.textContent = String(message || '');
  toast.appendChild(msgSpan);

  // Dismiss button
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className =
    'shrink-0 text-tx3 hover:text-tx grid place-items-center rounded p-1 transition-colors focus:outline-none';
  closeBtn.setAttribute('aria-label', 'Dismiss notification');
  closeBtn.innerHTML = '<i class="ti ti-x text-sm"></i>';
  toast.appendChild(closeBtn);

  container.appendChild(toast);

  let dismissed = false;
  let timerId = null;

  function dismiss() {
    if (dismissed) return;
    dismissed = true;
    if (timerId) clearTimeout(timerId);
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-6px)';
    setTimeout(() => {
      if (toast.parentNode) toast.remove();
    }, 200);
  }

  closeBtn.addEventListener('click', dismiss);

  // Pause on hover
  toast.addEventListener('mouseenter', () => {
    if (timerId) clearTimeout(timerId);
  });
  toast.addEventListener('mouseleave', () => {
    if (!dismissed) timerId = setTimeout(dismiss, 1500);
  });

  timerId = setTimeout(dismiss, duration);
}

// ============================================================================
// 2. CONFIRM DIALOG (confirmDialog)
// ============================================================================

/**
 * Display an accessible confirmation modal returning a Promise<boolean>.
 * Replaces native window.confirm().
 *
 * @param {Object} options
 * @param {string} [options.title='Confirm Action'] - Dialog heading
 * @param {string} options.message - Confirmation text (rendered via textContent)
 * @param {string} [options.confirmText='Confirm'] - Action button text
 * @param {string} [options.cancelText='Cancel'] - Cancel button text
 * @param {boolean} [options.danger=false] - When true, uses danger styling
 * @returns {Promise<boolean>} Resolves true on confirm, false on cancel/ESC/backdrop
 */
export function confirmDialog({
  title,
  message,
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  danger = false,
}) {
  return new Promise((resolve) => {
    const previousActiveElement = document.activeElement;

    // Backdrop
    const backdrop = document.createElement('div');
    backdrop.className =
      'fixed inset-0 modal-backdrop z-50 flex items-center justify-center p-4 overflow-y-auto animate-[fadeIn_.15s_ease]';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');

    // Dialog card
    const card = document.createElement('div');
    card.className =
      'card w-full max-w-md shadow-hive bg-s1 border border-bord text-tx relative focus:outline-none p-5 sm:p-6';
    card.tabIndex = -1;

    // Header
    const header = document.createElement('div');
    header.className = 'flex items-center justify-between gap-3 mb-3';

    const titleEl = document.createElement('h3');
    titleEl.className = 'text-base font-semibold text-tx leading-tight';
    titleEl.textContent = title || (danger ? 'Confirm Deletion' : 'Confirm Action');
    header.appendChild(titleEl);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className =
      'text-tx3 hover:text-tx grid place-items-center rounded p-1 transition-colors focus:outline-none';
    closeBtn.setAttribute('aria-label', 'Close dialog');
    closeBtn.innerHTML = '<i class="ti ti-x text-lg"></i>';
    header.appendChild(closeBtn);

    card.appendChild(header);

    // Message (safe textContent)
    const msgEl = document.createElement('p');
    msgEl.className = 'text-sm text-tx2 mb-6 leading-relaxed';
    msgEl.textContent = message || 'Are you sure you want to proceed?';
    card.appendChild(msgEl);

    // Footer actions
    const footer = document.createElement('div');
    footer.className = 'flex items-center justify-end gap-3';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-secondary text-sm px-4 py-2';
    cancelBtn.textContent = cancelText;

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = danger
      ? 'btn btn-danger text-sm px-4 py-2 bg-danger/10 text-danger border-danger/40 hover:bg-danger hover:text-white'
      : 'btn btn-primary text-sm px-4 py-2';
    confirmBtn.textContent = confirmText;

    footer.appendChild(cancelBtn);
    footer.appendChild(confirmBtn);
    card.appendChild(footer);

    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    let finished = false;

    function cleanup(result) {
      if (finished) return;
      finished = true;
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      if (previousActiveElement && typeof previousActiveElement.focus === 'function') {
        previousActiveElement.focus();
      }
      resolve(result);
    }

    // Focus Trap & Keyboard Navigation
    function onKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup(false);
        return;
      }

      if (e.key === 'Tab') {
        const focusable = card.querySelectorAll(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener('keydown', onKeyDown);

    // Close on backdrop click
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) cleanup(false);
    });

    closeBtn.addEventListener('click', () => cleanup(false));
    cancelBtn.addEventListener('click', () => cleanup(false));
    confirmBtn.addEventListener('click', () => cleanup(true));

    // Focus default button: if destructive, focus cancel to avoid accidental enter
    if (danger) {
      cancelBtn.focus();
    } else {
      confirmBtn.focus();
    }
  });
}

// ============================================================================
// 3. ACCESSIBLE MODAL (openModal)
// ============================================================================

/**
 * Open a fully-featured, accessible modal dialog with focus trap, ESC handling,
 * loading state management, and inline validation error container.
 *
 * @param {Object} options
 * @param {string} options.title - Modal title heading
 * @param {string|Node} options.bodyHtmlOrNode - Content HTML string or DOM Node
 * @param {Function} [options.onSubmit] - async ({ close, setError, setLoading }) => void | boolean
 * @param {string} [options.submitText='Save'] - Text for submit button
 * @param {string} [options.cancelText='Cancel'] - Text for cancel button
 * @param {'sm'|'md'|'lg'|'xl'} [options.size='md'] - Max width size
 * @returns {{ close: Function, setError: Function, setLoading: Function, element: HTMLElement, modalBox: HTMLElement }}
 */
export function openModal({
  title,
  bodyHtmlOrNode,
  onSubmit,
  submitText = 'Save',
  cancelText = 'Cancel',
  size = 'md',
}) {
  const previousActiveElement = document.activeElement;

  const sizeClasses = {
    sm: 'max-w-sm',
    md: 'max-w-md',
    lg: 'max-w-lg',
    xl: 'max-w-2xl',
  };

  // Backdrop
  const backdrop = document.createElement('div');
  backdrop.className =
    'fixed inset-0 modal-backdrop z-50 flex items-center justify-center p-4 overflow-y-auto animate-[fadeIn_.15s_ease]';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');

  // Card box
  const card = document.createElement('div');
  card.className = `card w-full ${sizeClasses[size] || sizeClasses.md} shadow-hive bg-s1 border border-bord text-tx relative focus:outline-none p-5 sm:p-6 my-auto max-h-[90vh] flex flex-col`;
  card.tabIndex = -1;

  // Header
  const header = document.createElement('div');
  header.className = 'flex items-center justify-between gap-3 mb-4 shrink-0 border-b border-bord pb-3';

  const titleEl = document.createElement('h3');
  titleEl.className = 'text-base font-semibold text-tx leading-tight';
  titleEl.textContent = title || 'Dialog';
  header.appendChild(titleEl);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className =
    'text-tx3 hover:text-tx grid place-items-center rounded p-1 transition-colors focus:outline-none';
  closeBtn.setAttribute('aria-label', 'Close modal');
  closeBtn.innerHTML = '<i class="ti ti-x text-lg"></i>';
  header.appendChild(closeBtn);

  card.appendChild(header);

  // Inline error banner
  const errorBox = document.createElement('div');
  errorBox.className =
    'hidden text-xs sm:text-sm rounded-lg p-3 bg-danger/10 border border-danger/30 text-danger mb-4 items-center gap-2.5 shrink-0';
  errorBox.setAttribute('role', 'alert');
  errorBox.innerHTML = '<i class="ti ti-alert-circle text-base shrink-0"></i><span class="error-text"></span>';
  card.appendChild(errorBox);

  // Body container (scrollable if contents overflow)
  const bodyWrap = document.createElement('div');
  bodyWrap.className = 'modal-body overflow-y-auto pr-1 space-y-4 mb-5 flex-1';

  if (typeof bodyHtmlOrNode === 'string') {
    bodyWrap.innerHTML = bodyHtmlOrNode;
  } else if (bodyHtmlOrNode instanceof Node) {
    bodyWrap.appendChild(bodyHtmlOrNode);
  }
  card.appendChild(bodyWrap);

  // Footer buttons
  const footer = document.createElement('div');
  footer.className = 'flex items-center justify-end gap-3 pt-3 border-t border-bord shrink-0';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-secondary text-sm px-4 py-2';
  cancelBtn.textContent = cancelText;
  footer.appendChild(cancelBtn);

  let submitBtn = null;
  if (typeof onSubmit === 'function') {
    submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'btn btn-primary text-sm px-4 py-2 inline-flex items-center gap-2';
    submitBtn.innerHTML = `<span>${submitText}</span>`;
    footer.appendChild(submitBtn);
  }

  card.appendChild(footer);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  let isClosed = false;

  const modalApi = {
    element: backdrop,
    modalBox: card,
    close: () => {
      if (isClosed) return;
      isClosed = true;
      document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
      if (previousActiveElement && typeof previousActiveElement.focus === 'function') {
        previousActiveElement.focus();
      }
    },
    setError: (msg) => {
      const textSpan = errorBox.querySelector('.error-text');
      if (msg) {
        textSpan.textContent = String(msg);
        errorBox.classList.remove('hidden');
        errorBox.classList.add('flex');
        errorBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        textSpan.textContent = '';
        errorBox.classList.add('hidden');
        errorBox.classList.remove('flex');
      }
    },
    setLoading: (loading) => {
      if (!submitBtn) return;
      submitBtn.disabled = !!loading;
      cancelBtn.disabled = !!loading;
      if (loading) {
        submitBtn.innerHTML =
          '<i class="ti ti-loader-2 animate-spin text-sm"></i> <span>Processing...</span>';
      } else {
        submitBtn.innerHTML = `<span>${submitText}</span>`;
      }
    },
  };

  // Focus trap & ESC handling
  function onKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      modalApi.close();
      return;
    }

    if (e.key === 'Tab') {
      const focusable = card.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  document.addEventListener('keydown', onKeyDown);

  // Close when clicking outside on backdrop
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) modalApi.close();
  });

  closeBtn.addEventListener('click', () => modalApi.close());
  cancelBtn.addEventListener('click', () => modalApi.close());

  // Submit handling
  if (submitBtn && typeof onSubmit === 'function') {
    submitBtn.addEventListener('click', async () => {
      modalApi.setError(null);
      modalApi.setLoading(true);
      try {
        const result = await onSubmit(modalApi);
        if (result !== false) {
          modalApi.close();
        }
      } catch (err) {
        modalApi.setError(err.message || 'Operation failed.');
      } finally {
        modalApi.setLoading(false);
      }
    });
  }

  // Auto-focus first input or submit button
  setTimeout(() => {
    const firstInput = card.querySelector('input:not([disabled]), select:not([disabled]), textarea:not([disabled])');
    if (firstInput) {
      firstInput.focus();
    } else if (submitBtn) {
      submitBtn.focus();
    } else {
      cancelBtn.focus();
    }
  }, 50);

  return modalApi;
}

// ============================================================================
// 4. FORM FIELD BUILDERS (formField)
// ============================================================================

/**
 * Accessible form field DOM helpers that construct nodes with safe textContent.
 */
export const formField = {
  /**
   * Text / Email / Password Input
   */
  text({
    label,
    id,
    name,
    value = '',
    placeholder = '',
    required = false,
    type = 'text',
    helper = '',
    disabled = false,
  }) {
    const wrap = document.createElement('div');
    wrap.className = 'space-y-1.5';

    if (label) {
      const lbl = document.createElement('label');
      lbl.className = 'label';
      if (id) lbl.htmlFor = id;
      lbl.textContent = label;
      if (required) {
        const reqSpan = document.createElement('span');
        reqSpan.className = 'text-danger ml-0.5';
        reqSpan.textContent = '*';
        lbl.appendChild(reqSpan);
      }
      wrap.appendChild(lbl);
    }

    const input = document.createElement('input');
    input.type = type;
    input.className = 'input';
    if (id) input.id = id;
    if (name) input.name = name;
    input.value = value;
    if (placeholder) input.placeholder = placeholder;
    if (required) input.required = true;
    if (disabled) input.disabled = true;
    wrap.appendChild(input);

    if (helper) {
      const h = document.createElement('p');
      h.className = 'text-xs text-tx3 mt-1';
      h.textContent = helper;
      wrap.appendChild(h);
    }

    return wrap;
  },

  /**
   * Select Dropdown
   */
  select({
    label,
    id,
    name,
    value = '',
    options = [],
    required = false,
    helper = '',
    disabled = false,
  }) {
    const wrap = document.createElement('div');
    wrap.className = 'space-y-1.5';

    if (label) {
      const lbl = document.createElement('label');
      lbl.className = 'label';
      if (id) lbl.htmlFor = id;
      lbl.textContent = label;
      if (required) {
        const reqSpan = document.createElement('span');
        reqSpan.className = 'text-danger ml-0.5';
        reqSpan.textContent = '*';
        lbl.appendChild(reqSpan);
      }
      wrap.appendChild(lbl);
    }

    const select = document.createElement('select');
    select.className = 'input';
    if (id) select.id = id;
    if (name) select.name = name;
    if (required) select.required = true;
    if (disabled) select.disabled = true;

    options.forEach((opt) => {
      const optEl = document.createElement('option');
      if (typeof opt === 'object' && opt !== null) {
        optEl.value = opt.value ?? '';
        optEl.textContent = opt.label ?? opt.value ?? '';
        if (opt.disabled) optEl.disabled = true;
      } else {
        optEl.value = String(opt);
        optEl.textContent = String(opt);
      }
      if (String(optEl.value) === String(value)) {
        optEl.selected = true;
      }
      select.appendChild(optEl);
    });

    wrap.appendChild(select);

    if (helper) {
      const h = document.createElement('p');
      h.className = 'text-xs text-tx3 mt-1';
      h.textContent = helper;
      wrap.appendChild(h);
    }

    return wrap;
  },

  /**
   * Number Input
   */
  number({
    label,
    id,
    name,
    value = '',
    min,
    max,
    step,
    placeholder = '',
    required = false,
    helper = '',
  }) {
    const wrap = formField.text({
      label,
      id,
      name,
      value,
      placeholder,
      required,
      type: 'number',
      helper,
    });
    const input = wrap.querySelector('input');
    if (min !== undefined) input.min = String(min);
    if (max !== undefined) input.max = String(max);
    if (step !== undefined) input.step = String(step);
    return wrap;
  },

  /**
   * Date Input
   */
  date({
    label,
    id,
    name,
    value = '',
    min,
    max,
    required = false,
    helper = '',
  }) {
    const wrap = formField.text({
      label,
      id,
      name,
      value,
      required,
      type: 'date',
      helper,
    });
    const input = wrap.querySelector('input');
    if (min) input.min = min;
    if (max) input.max = max;
    return wrap;
  },

  /**
   * Textarea Input
   */
  textarea({
    label,
    id,
    name,
    value = '',
    rows = 3,
    placeholder = '',
    required = false,
    helper = '',
  }) {
    const wrap = document.createElement('div');
    wrap.className = 'space-y-1.5';

    if (label) {
      const lbl = document.createElement('label');
      lbl.className = 'label';
      if (id) lbl.htmlFor = id;
      lbl.textContent = label;
      if (required) {
        const reqSpan = document.createElement('span');
        reqSpan.className = 'text-danger ml-0.5';
        reqSpan.textContent = '*';
        lbl.appendChild(reqSpan);
      }
      wrap.appendChild(lbl);
    }

    const textarea = document.createElement('textarea');
    textarea.className = 'input';
    if (id) textarea.id = id;
    if (name) textarea.name = name;
    textarea.rows = rows;
    textarea.value = value;
    if (placeholder) textarea.placeholder = placeholder;
    if (required) textarea.required = true;
    wrap.appendChild(textarea);

    if (helper) {
      const h = document.createElement('p');
      h.className = 'text-xs text-tx3 mt-1';
      h.textContent = helper;
      wrap.appendChild(h);
    }

    return wrap;
  },
};

// ============================================================================
// 5. PAGINATION COMPONENT (renderPagination)
// ============================================================================

/**
 * Render an accessible pagination bar with item summary, Prev/Next, and smart page numbers.
 *
 * @param {HTMLElement|string} container - Container node or CSS selector
 * @param {Object} options
 * @param {number} options.page - Current page (1-based index)
 * @param {number} options.limit - Items per page
 * @param {number} options.total - Total items count
 * @param {Function} options.onChange - Callback (newPage: number) => void
 */
export function renderPagination(container, { page = 1, limit = 10, total = 0, onChange }) {
  const target = typeof container === 'string' ? document.querySelector(container) : container;
  if (!target) return;

  target.innerHTML = '';
  if (total <= 0) return;

  const totalPages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.min(Math.max(1, page), totalPages);
  const startItem = (currentPage - 1) * limit + 1;
  const endItem = Math.min(total, currentPage * limit);

  const wrap = document.createElement('div');
  wrap.className =
    'flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-bord text-xs text-tx2 w-full select-none';

  // Summary Text: "Showing 1–10 of 45 results"
  const summary = document.createElement('div');
  summary.className = 'text-tx3';
  summary.innerHTML = `Showing <span class="font-medium text-tx">${startItem}–${endItem}</span> of <span class="font-medium text-tx">${total}</span> items`;
  wrap.appendChild(summary);

  // Pagination navigation container
  const nav = document.createElement('nav');
  nav.className = 'flex items-center gap-1.5';
  nav.setAttribute('aria-label', 'Pagination');

  // Helper to create page button
  function createButton({ text, icon, pageTarget, active = false, disabled = false, ariaLabel }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    if (active) btn.setAttribute('aria-current', 'page');

    if (active) {
      btn.className =
        'btn btn-primary text-xs px-2.5 py-1 min-w-[32px] h-8 font-mono font-medium rounded-lg shadow-sm';
    } else {
      btn.className =
        'btn btn-secondary text-xs px-2.5 py-1 min-w-[32px] h-8 font-mono text-tx2 hover:text-tx rounded-lg transition-colors';
    }

    if (icon) {
      btn.innerHTML = `<i class="ti ${icon} text-sm"></i>`;
    } else {
      btn.textContent = text;
    }

    if (disabled) {
      btn.disabled = true;
      btn.className += ' opacity-40 cursor-not-allowed hover:text-tx2';
    } else if (pageTarget && typeof onChange === 'function') {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        if (pageTarget !== currentPage) {
          onChange(pageTarget);
        }
      });
    }

    return btn;
  }

  // Previous Button
  const prevBtn = createButton({
    icon: 'ti-chevron-left',
    pageTarget: currentPage - 1,
    disabled: currentPage <= 1,
    ariaLabel: 'Previous page',
  });
  nav.appendChild(prevBtn);

  // Page Numbers with Smart Windowing
  function getPageNumbers() {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    if (currentPage <= 4) {
      return [1, 2, 3, 4, 5, '...', totalPages];
    }
    if (currentPage >= totalPages - 3) {
      return [1, '...', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
    }
    return [1, '...', currentPage - 1, currentPage, currentPage + 1, '...', totalPages];
  }

  const pages = getPageNumbers();
  pages.forEach((p) => {
    if (p === '...') {
      const dots = document.createElement('span');
      dots.className = 'px-1.5 text-tx3 font-mono text-xs select-none';
      dots.textContent = '…';
      nav.appendChild(dots);
    } else {
      const pageBtn = createButton({
        text: String(p),
        pageTarget: p,
        active: p === currentPage,
        ariaLabel: `Page ${p}`,
      });
      nav.appendChild(pageBtn);
    }
  });

  // Next Button
  const nextBtn = createButton({
    icon: 'ti-chevron-right',
    pageTarget: currentPage + 1,
    disabled: currentPage >= totalPages,
    ariaLabel: 'Next page',
  });
  nav.appendChild(nextBtn);

  wrap.appendChild(nav);
  target.appendChild(wrap);
}
