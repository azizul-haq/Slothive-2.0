import { api } from './api.js';

function esc(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

const SEARCH = {
  student: { placeholder: 'Search rooms or courses…', url: (q) => `/student/browse.html?room=${encodeURIComponent(q)}` },
  teacher: { placeholder: 'Search rooms…', url: (q) => `/teacher/rooms.html?room=${encodeURIComponent(q)}` },
  admin: { placeholder: 'Search users…', url: (q) => `/admin/users.html?q=${encodeURIComponent(q)}` },
};

function initials(name) {
  return String(name || '?').split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase();
}

export async function mountTopbar(user, { title = '' } = {}) {
  const role = user.role || 'student';
  const search = SEARCH[role] || SEARCH.student;

  const el = document.createElement('header');
  el.className = 'h-16 border-b border-bord bg-s1/60 backdrop-blur flex items-center gap-3 sm:gap-6 px-4 sm:px-6 sticky top-0 z-10';
  el.innerHTML = `
    <button id="mobile-sidebar-toggle" class="md:hidden p-1.5 text-tx2 hover:text-tx hover:bg-s2 rounded-lg -ml-1 shrink-0" aria-label="Toggle navigation">
      <i class="ti ti-menu-2 text-xl"></i>
    </button>
    <h1 class="text-base sm:text-lg font-semibold text-tx shrink-0">${title}</h1>
    <div class="flex-1 min-w-0">
      <div class="relative max-w-md mx-auto">
        <i class="ti ti-search absolute left-3 top-1/2 -translate-y-1/2 text-tx3"></i>
        <input id="topbar-search" type="text" placeholder="${search.placeholder}"
          class="w-full bg-s2 border border-bord rounded-lg pl-9 pr-3 py-2 text-sm text-tx placeholder-tx3 focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent" />
      </div>
    </div>
    <div class="flex items-center gap-4 shrink-0 relative">
      <button id="notif-btn" class="relative w-9 h-9 grid place-items-center rounded-lg hover:bg-s2 text-tx2">
        <i class="ti ti-bell text-lg"></i>
        <span id="notif-dot" class="hidden absolute top-1 right-1 min-w-4 h-4 px-1 rounded-full bg-danger text-[9px] font-bold text-white grid place-items-center"></span>
      </button>
      <div id="notif-dropdown" class="hidden absolute right-0 top-14 w-80 card p-0 overflow-hidden shadow-hive"></div>
      <span class="chip chip-accent">${role.toUpperCase()}</span>
      <div id="topbar-avatar" class="w-9 h-9 rounded-full bg-accent grid place-items-center text-white text-xs font-semibold overflow-hidden">
        ${user.avatarUrl
          ? `<img src="${user.avatarUrl}" alt="" class="w-full h-full object-cover" />`
          : initials(user.fullName)}
      </div>
    </div>`;
  document.getElementById('topbar-slot').appendChild(el);

  el.querySelector('#mobile-sidebar-toggle')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('toggle-sidebar'));
  });

  el.querySelector('#topbar-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.value.trim()) {
      window.location.href = search.url(e.target.value.trim());
    }
  });

  const btn = el.querySelector('#notif-btn');
  const dropdown = el.querySelector('#notif-dropdown');
  const dot = el.querySelector('#notif-dot');

  async function loadNotifications() {
    try {
      const data = await api.get('/notifications');
      const notifications = data.notifications || [];
      const unread = data.unreadCount != null ? data.unreadCount : notifications.filter((n) => !n.isRead).length;
      dot.classList.toggle('hidden', unread === 0);
      if (unread > 0) dot.textContent = unread > 9 ? '9+' : String(unread);
      const list = notifications.slice(0, 6);
      dropdown.innerHTML = `
        <div class="max-h-80 overflow-y-auto">
          ${list.length
            ? list.map((n) => `
                <div class="px-4 py-3 border-b border-bord last:border-0 flex gap-3 cursor-pointer hover:bg-s2 transition-colors ${n.isRead ? '' : 'bg-accent/5'}"
                     onclick="window.location.href='${n.linkUrl || `/${role}/notifications.html`}'">
                  <i class="ti ti-bell text-tx3 mt-0.5"></i>
                  <div class="flex-1 min-w-0">
                    <p class="text-sm text-tx ${n.isRead ? '' : 'font-medium'}">${esc(n.message)}</p>
                    <p class="text-xs text-tx3 mt-1">${new Date(n.createdAt).toLocaleString(undefined, { hour12: true })}</p>
                  </div>
                  ${!n.isRead ? `<span class="w-2 h-2 rounded-full bg-accent mt-1.5 flex-shrink-0"></span>` : ''}
                </div>`).join('')
            : `<div class="px-4 py-6 text-center text-sm text-tx3">No notifications yet.</div>`}
        </div>
        <a href="/${role}/notifications.html" class="block px-4 py-3 text-center text-sm text-accent2 hover:bg-s2 border-t border-bord">View All Notifications</a>`;
    } catch { /* non-fatal */ }
  }

  btn.addEventListener('click', async () => {
    dropdown.classList.toggle('hidden');
    if (!dropdown.classList.contains('hidden')) {
      await loadNotifications();
      await api.patch('/notifications/read-all').catch(() => {});
      dot.classList.add('hidden');
    }
  });

  document.addEventListener('click', (e) => {
    if (!el.contains(e.target)) dropdown.classList.add('hidden');
  });

  loadNotifications();
  // Header bell polls every 15 s
  setInterval(loadNotifications, 15000);
}

export function updateTopbarAvatar(url) {
  const box = document.getElementById('topbar-avatar');
  if (box) box.innerHTML = `<img src="${url}" alt="" class="w-full h-full object-cover" />`;
}
