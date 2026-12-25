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
  student: { placeholder: 'Search rooms or courses...', url: (q) => `/student/browse.html?room=${encodeURIComponent(q)}` },
  teacher: { placeholder: 'Search rooms...', url: (q) => `/teacher/rooms.html?room=${encodeURIComponent(q)}` },
  admin: { placeholder: 'Search users...', url: (q) => `/admin/users.html?q=${encodeURIComponent(q)}` },
};

function initials(name) {
  return String(name || '?').split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase();
}

export async function mountTopbar(user, { title = '' } = {}) {
  const role = user.role || 'student';
  const search = SEARCH[role] || SEARCH.student;

  const el = document.createElement('header');
  el.id = 'app-topbar';
  el.className = 'h-14 bg-white border-b border-[#E4E4E7] flex items-center justify-between gap-3 px-4 sm:px-6 sticky top-0 z-10';
  el.innerHTML = `
    <div class="flex items-center gap-2.5 shrink-0">
      <button id="mobile-sidebar-toggle" class="md:hidden p-1.5 text-[#52525B] hover:text-[#09090B] hover:bg-[#F4F4F5] rounded-lg -ml-1 shrink-0" aria-label="Toggle navigation">
        <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/></svg>
      </button>
      <button id="sidebar-collapse-btn" class="hidden lg:grid place-items-center w-8 h-8 text-[#52525B] hover:text-[#09090B] hover:bg-[#F4F4F5] rounded-lg shrink-0" aria-label="Collapse sidebar">
        <svg class="w-[18px] h-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="m15 10-2 2 2 2"/></svg>
      </button>
      <h1 class="text-sm font-medium text-[#09090B] shrink-0 whitespace-nowrap">${esc(title)}</h1>
    </div>

    <div class="flex-1 flex items-center justify-center min-w-0 px-4">
      <div class="group relative w-full max-w-[380px] min-w-0 flex items-center h-9 bg-[#F8FAFC] hover:bg-white focus-within:bg-white border border-[#E4E4E7] focus-within:border-[#10B981] focus-within:ring-2 focus-within:ring-emerald-500/15 rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-all">
        <svg class="w-4 h-4 ml-3.5 text-[#64748B] group-focus-within:text-[#059669] transition-colors shrink-0 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        <input id="global-search" type="text" placeholder="${esc(search.placeholder)}"
          class="w-full h-full bg-transparent border-0 pl-2.5 pr-4 text-[13.5px] text-[#09090B] placeholder:text-[#71717A] focus:outline-none focus:ring-0" />
      </div>
    </div>

    <div class="shrink-0 flex items-center gap-3 relative">
      <span class="inline-flex items-center px-2.5 py-0.5 rounded-full bg-[#F4F4F5] border border-[#E4E4E7] text-[11px] font-semibold text-[#18181B]">${role.toUpperCase()}</span>
      <button id="notif-btn" type="button" aria-label="Notifications" class="relative w-9 h-9 rounded-full bg-amber-50/90 hover:bg-amber-100 border border-amber-200/80 text-amber-600 inline-flex items-center justify-center transition-colors">
        <svg class="w-[18px] h-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
        <span id="notif-dot" class="hidden absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white border-2 border-white text-[10.5px] font-bold leading-none grid place-items-center"></span>
      </button>
      <div id="notif-dropdown" class="hidden absolute right-0 top-12 w-80 bg-white border border-[#E4E4E7] rounded-lg shadow-lg p-0 overflow-hidden"></div>
    </div>`;
  document.getElementById('topbar-slot').appendChild(el);

  el.querySelector('#mobile-sidebar-toggle')?.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('toggle-sidebar'));
  });

  const collapseBtn = el.querySelector('#sidebar-collapse-btn');
  collapseBtn.addEventListener('click', () => {
    if (window.matchMedia('(max-width: 1023px)').matches) {
      window.dispatchEvent(new CustomEvent('toggle-sidebar'));
      return;
    }
    const collapsed = document.documentElement.classList.toggle('sidebar-collapsed');
    localStorage.setItem('sh_sidebar_collapsed', collapsed ? '1' : '0');
  });

  el.querySelector('#global-search').addEventListener('keydown', (e) => {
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
                    <p class="text-xs text-[#52525B] mt-1">${new Date(n.createdAt).toLocaleString(undefined, { hour12: true })}</p>
                  </div>
                  ${!n.isRead ? `<span class="w-2 h-2 rounded-full bg-accent mt-1.5 flex-shrink-0"></span>` : ''}
                </div>`).join('')
            : `<div class="px-4 py-6 text-center text-sm text-[#52525B]">No notifications yet.</div>`}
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

  await loadNotifications();
  // Header bell polls every 15 s
  setInterval(loadNotifications, 15000);
}

export function updateTopbarAvatar(url) {
  const box = document.getElementById('topbar-avatar');
  if (box) box.innerHTML = `<img src="${url}" alt="" class="w-full h-full object-cover" />`;
}
