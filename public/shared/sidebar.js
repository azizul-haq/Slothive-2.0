import { api } from './api.js';

const NAV = {
  student: [
    { label: 'WORKSPACE', items: [
      ['dashboard.html', 'ti-layout-dashboard', 'Dashboard'],
      ['timeline.html', 'ti-timeline', 'Timeline'],
      ['browse.html', 'ti-search', 'Browse & Book'],
      ['bookings.html', 'ti-calendar-event', 'My Bookings'],
      ['counseling.html', 'ti-message-2', 'Counseling'],
      ['history.html', 'ti-history', 'History'],
    ]},
    { label: 'ACCOUNT', items: [
      ['notifications.html', 'ti-bell', 'Notifications'],
      ['profile.html', 'ti-user', 'Profile'],
    ]},
  ],
  teacher: [
    { label: 'WORKSPACE', items: [
      ['dashboard.html', 'ti-layout-dashboard', 'Dashboard'],
      ['rooms.html', 'ti-door', 'My Rooms'],
      ['create-room.html', 'ti-square-plus', 'Create Room'],
      ['bookings.html', 'ti-calendar-event', 'Bookings'],
      ['calendar.html', 'ti-calendar', 'Schedule'],
      ['counseling.html', 'ti-message-2', 'Counseling'],
      ['history.html', 'ti-history', 'History'],
    ]},
    { label: 'ACCOUNT', items: [
      ['notifications.html', 'ti-bell', 'Notifications'],
      ['profile.html', 'ti-user', 'Profile'],
    ]},
  ],
  admin: [
    { label: 'WORKSPACE', items: [
      ['dashboard.html', 'ti-layout-dashboard', 'Dashboard'],
      ['rooms.html', 'ti-door', 'Rooms'],
      ['bookings.html', 'ti-calendar-event', 'Bookings'],
      ['submissions.html', 'ti-file-certificate', 'Submissions'],
      ['counseling.html', 'ti-message-2', 'Counseling'],
      ['courses.html', 'ti-book', 'Courses'],
      ['users.html', 'ti-users', 'Users'],
    ]},
    { label: 'REPORTS & SYSTEM', items: [
      ['reports.html', 'ti-report', 'Reports'],
      ['activity.html', 'ti-activity', 'Activity Log'],
      ['settings.html', 'ti-settings', 'Settings'],
    ]},
    { label: 'ACCOUNT', items: [
      ['notifications.html', 'ti-bell', 'Notifications'],
      ['profile.html', 'ti-user', 'Profile'],
    ]},
  ],
};

const ICON_COLORS = {
  'Dashboard': 'text-emerald-400',
  'Timeline': 'text-sky-400',
  'Analytics': 'text-sky-400',
  'Reports': 'text-sky-400',
  'Browse & Book': 'text-cyan-400',
  'Rooms': 'text-cyan-400',
  'My Rooms': 'text-cyan-400',
  'My Bookings': 'text-emerald-400',
  'Bookings': 'text-emerald-400',
  'Schedule': 'text-sky-400',
  'Counseling': 'text-violet-400',
  'Counseling': 'text-violet-400',
  'Courses': 'text-teal-400',
  'Create Room': 'text-teal-400',
  'Submissions': 'text-orange-400',
  'Users': 'text-sky-400',
  'History': 'text-indigo-400',
  'Activity Log': 'text-indigo-400',
  'Settings': 'text-zinc-300',
  'Notifications': 'text-amber-400',
  'Profile': 'text-sky-300',
};

export function mountSidebar(role) {
  if (localStorage.getItem('sh_sidebar_collapsed') === '1') {
    document.documentElement.classList.add('sidebar-collapsed');
  }
  const sections = NAV[role] || [];
  const current = window.location.pathname.split('/').pop();
  const isAdmin = role === 'admin';

  const el = document.createElement('aside');
  el.id = 'app-sidebar';
  el.className = 'w-64 shrink-0 bg-[#18181B] border-r border-[#27272A] h-screen sticky top-0 flex flex-col max-md:fixed max-md:left-0 max-md:top-0 max-md:z-50 max-md:-translate-x-full transition-transform duration-200 ease-in-out md:translate-x-0';
  el.innerHTML = `
    <div class="flex items-center justify-between gap-3 px-4 ${isAdmin ? 'py-2' : 'py-3'} border-b border-[#27272A] shrink-0 w-full">
      <div class="sidebar-brand flex flex-1 items-center gap-2 min-w-0">
        <img src="/logo-dark.svg" alt="SlotHive" class="sidebar-logo-full h-9 w-auto shrink-0 select-none" />
        <img src="/favicon.svg" alt="SlotHive" class="sidebar-logo-mini hidden h-8 w-8 shrink-0 select-none" />
      </div>
      <button id="close-sidebar-btn" class="md:hidden p-1.5 text-[#D4D4D8] hover:text-white hover:bg-[#27272A] rounded-lg" aria-label="Close navigation">
        <i class="ti ti-x text-lg"></i>
      </button>
    </div>
    <div class="px-3 ${isAdmin ? 'py-2' : 'py-3'} shrink-0">
      <div class="sidebar-search-wrap relative">
        <i class="ti ti-search absolute left-2.5 top-1/2 -translate-y-1/2 text-[#A1A1AA] text-sm"></i>
        <input id="sidebar-search" type="text" placeholder="Search pages..." class="w-full bg-[#27272A] border border-[#3F3F46] rounded-md pl-8 pr-8 py-1.5 text-sm text-white placeholder-[#A1A1AA] focus:outline-none focus:border-[#10B981]" />
        <span class="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-[#A1A1AA] border border-[#3F3F46] rounded px-1">/</span>
      </div>
    </div>
    <nav id="sidebar-nav" class="flex-1 overflow-y-auto ${isAdmin ? 'py-1 space-y-2' : 'py-2 space-y-4'}">
      ${sections.map(({ label, items }) => `
        <div data-group>
          <div class="sidebar-group-label px-5 ${isAdmin ? 'mb-0.5 text-[10px]' : 'mb-1 text-[11px]'} font-semibold uppercase text-[#71717A]">${label}</div>
          ${items.map(([href, icon, itemLabel]) => {
            const isActive = href === current;
            const iconCls = isActive ? '' : (ICON_COLORS[itemLabel] || 'text-[#D4D4D8]');
            return `
            <a href="${href}" data-navlink data-label="${itemLabel.toLowerCase()}" title="${itemLabel}" class="navlink ${isAdmin ? '!py-1.5 text-[13px]' : ''} ${isActive ? 'active' : ''}">
              <i class="ti ${icon} text-lg ${iconCls}"></i><span class="sidebar-label truncate">${itemLabel}</span>
            </a>`;
          }).join('')}
        </div>`).join('')}
    </nav>
    <div id="sidebar-footer" class="${isAdmin ? 'p-2.5' : 'p-3'} border-t border-[#27272A] shrink-0">
      <div class="flex items-center gap-2">
        <div id="sidebar-avatar" class="w-8 h-8 rounded-full bg-[#27272A] grid place-items-center text-white text-xs font-semibold overflow-hidden shrink-0"></div>
        <div class="min-w-0 flex-1 sidebar-user-meta">
          <div id="sidebar-name" class="text-sm font-medium text-white truncate">User</div>
          <div id="sidebar-email" class="text-xs text-[#A1A1AA] truncate"></div>
        </div>
        <button id="logout-btn" class="p-1.5 text-rose-400 hover:text-rose-300 hover:bg-[#27272A] rounded-md shrink-0 transition-colors" aria-label="Log out" title="Log out">
          <i class="ti ti-logout text-lg"></i>
        </button>
      </div>
    </div>`;

  el.querySelector('#logout-btn').addEventListener('click', async () => {
    try { await api.post('/auth/logout'); } catch {}
    window.location.href = '/auth/login.html';
  });

  // search filter
  const searchInput = el.querySelector('#sidebar-search');
  const nav = el.querySelector('#sidebar-nav');
  searchInput.addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase().trim();
    nav.querySelectorAll('[data-navlink]').forEach((a) => {
      const label = a.getAttribute('data-label') || '';
      a.style.display = !q || label.includes(q) ? '' : 'none';
    });
    nav.querySelectorAll('[data-group]').forEach((g) => {
      const visible = g.querySelectorAll('[data-navlink]:not([style*="display: none"])').length;
      g.style.display = visible ? '' : 'none';
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !e.metaKey && !e.ctrlKey) {
      const active = document.activeElement;
      const tag = active && active.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && !active?.isContentEditable) {
        e.preventDefault();
        searchInput.focus();
      }
    }
  });

  // user card
  (async () => {
    try {
      const u = await api.get('/auth/me');
      const user = u.user || u;
      const avatar = el.querySelector('#sidebar-avatar');
      if (user.avatarUrl) avatar.innerHTML = `<img src="${user.avatarUrl}" alt="" class="w-full h-full object-cover" />`;
      else avatar.textContent = String(user.fullName || '?').split(' ').map(p=>p[0]).slice(0,2).join('').toUpperCase();
      el.querySelector('#sidebar-name').textContent = user.fullName || 'User';
      el.querySelector('#sidebar-email').textContent = user.email || user.role || '';
    } catch {}
  })();

  const backdrop = document.createElement('div');
  backdrop.id = 'sidebar-backdrop';
  backdrop.className = 'fixed inset-0 bg-[#1E293B]/40 z-40 hidden md:hidden';
  document.body.appendChild(backdrop);

  function closeMobileSidebar() {
    el.classList.add('max-md:-translate-x-full');
    el.classList.remove('max-md:translate-x-0');
    backdrop.classList.add('hidden');
  }
  function openMobileSidebar() {
    el.classList.remove('max-md:-translate-x-full');
    el.classList.add('max-md:translate-x-0');
    backdrop.classList.remove('hidden');
  }
  function toggleMobileSidebar() {
    if (el.classList.contains('max-md:-translate-x-full')) openMobileSidebar();
    else closeMobileSidebar();
  }
  window.addEventListener('toggle-sidebar', toggleMobileSidebar);
  backdrop.addEventListener('click', closeMobileSidebar);
  el.querySelector('#close-sidebar-btn')?.addEventListener('click', closeMobileSidebar);

  document.getElementById('sidebar-slot').appendChild(el);
}
