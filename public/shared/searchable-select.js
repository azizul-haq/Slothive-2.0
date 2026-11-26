// Searchable combobox used anywhere a plain <select> would be too long.
//
// mountSearchableSelect({
//   root,                 // container element to render into
//   fetcher: async (q) => [{ id, label, sublabel }],  // called on input + at mount
//   onSelect: (item | null) => {},
//   placeholder,
// }) -> { getValue(), select, clear }

function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function mountSearchableSelect({ root, fetcher, onSelect, placeholder = 'Search…' }) {
  root.classList.add('relative');
  root.innerHTML = `
    <input type="text" class="input" placeholder="${placeholder}" autocomplete="off" />
    <div class="hidden absolute z-20 mt-1 w-full max-h-64 overflow-y-auto card p-0" data-role="menu"></div>
  `;
  const input = root.querySelector('input');
  const menu = root.querySelector('[data-role="menu"]');

  let selected = null;
  let items = [];
  let debounceTimer = null;

  function select(item) {
    selected = item || null;
    input.value = item ? item.label : '';
    menu.classList.add('hidden');
    onSelect(selected);
  }

  function renderMenu() {
    if (!items.length) {
      menu.innerHTML = `<div class="px-3 py-2 text-sm text-tx3">No matches.</div>`;
    } else {
      menu.innerHTML = items.map((it) => `
        <button type="button" data-id="${it.id}" class="w-full text-left px-3 py-2 text-sm hover:bg-s2 border-b border-bord last:border-0">
          <div class="text-tx">${esc(it.label)}</div>
          ${it.sublabel ? `<div class="text-xs text-tx3">${esc(it.sublabel)}</div>` : ''}
        </button>`).join('');
      menu.querySelectorAll('button[data-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          select(items.find((it) => String(it.id) === btn.dataset.id));
        });
      });
    }
    menu.classList.remove('hidden');
  }

  async function search(q) {
    items = await fetcher(q);
    renderMenu();
  }

  input.addEventListener('focus', () => search(input.value.trim()));
  input.addEventListener('input', () => {
    selected = null;
    onSelect(null);
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => search(input.value.trim()), 200);
  });
  document.addEventListener('click', (e) => {
    if (!root.contains(e.target)) menu.classList.add('hidden');
  });

  return {
    getValue: () => selected,
    select,
    clear: () => { selected = null; input.value = ''; onSelect(null); },
  };
}
