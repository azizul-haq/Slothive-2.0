const VARIANTS = {
  ok: 'border-ok/40 text-ok',
  danger: 'border-danger/40 text-danger',
  warn: 'border-warn/40 text-warn',
  neutral: 'border-bord text-tx',
};

let container;

function ensureContainer() {
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'fixed top-4 right-4 z-50 flex flex-col gap-2';
    document.body.appendChild(container);
  }
  return container;
}

export function showToast(message, variant = 'neutral') {
  const el = document.createElement('div');
  el.className = `card border ${VARIANTS[variant] || VARIANTS.neutral} shadow-hive text-sm py-2.5 px-4 min-w-[220px] animate-[fadeIn_.15s_ease]`;
  el.textContent = message;
  ensureContainer().appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity .2s';
    setTimeout(() => el.remove(), 200);
  }, 3200);
}
