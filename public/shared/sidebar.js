import { api } from './api.js';

const NAV = {
  student: [
    { label: 'Workspace', items: [
      ['dashboard.html', 'ti-layout-dashboard', 'Dashboard'],
      ['timeline.html', 'ti-timeline', 'Timeline'],
      ['browse.html', 'ti-search', 'Browse & Book'],
      ['bookings.html', 'ti-calendar-event', 'My Bookings'],
      ['counseling.html', 'ti-message-2', 'Counseling'],
      ['history.html', 'ti-history', 'History'],
    ]},
    { label: 'Account', items: [
      ['notifications.html', 'ti-bell', 'Notifications'],
      ['profile.html', 'ti-user', 'Profile'],
    ]},
  ],
  teacher: [
    { label: 'Workspace', items: [
      ['dashboard.html', 'ti-layout-dashboard', 'Dashboard'],
      ['rooms.html', 'ti-door', 'My Rooms'],
      ['create-room.html', 'ti-square-plus', 'Create Room'],
      ['bookings.html', 'ti-calendar-event', 'Bookings'],
      ['calendar.html', 'ti-calendar', 'Schedule'],
      ['counseling.html', 'ti-message-2', 'Counseling'],
      ['history.html', 'ti-history', 'History'],
    ]},
    { label: 'Account', items: [
      ['notifications.html', 'ti-bell', 'Notifications'],
      ['profile.html', 'ti-user', 'Profile'],
    ]},
  ],
  admin: [
    { label: 'Workspace', items: [
      ['dashboard.html', 'ti-layout-dashboard', 'Dashboard'],
      ['users.html', 'ti-users', 'Users'],
      ['rooms.html', 'ti-door', 'Rooms'],
      ['bookings.html', 'ti-calendar-event', 'Bookings'],
      ['submissions.html', 'ti-file-certificate', 'Submissions'],
    ]},
    { label: 'Admin', items: [
      ['courses.html', 'ti-book', 'Courses'],
      ['counseling.html', 'ti-message-2', 'Counseling'],
      ['reports.html', 'ti-report', 'Reports'],
      ['activity.html', 'ti-activity', 'Activity Log'],
      ['analytics.html', 'ti-chart-bar', 'Analytics'],
      ['settings.html', 'ti-settings', 'Settings'],
    ]},
    { label: 'Account', items: [
      ['notifications.html', 'ti-bell', 'Notifications'],
      ['profile.html', 'ti-user', 'Profile'],
    ]},
  ],
};

export function mountSidebar(role) {
  const sections = NAV[role] || [];
  const current = window.location.pathname.split('/').pop();

  const el = document.createElement('aside');
  el.id = 'app-sidebar';
  el.className = 'w-64 shrink-0 bg-s1 border-r border-bord h-screen sticky top-0 flex flex-col max-md:fixed max-md:left-0 max-md:top-0 max-md:z-50 max-md:-translate-x-full transition-transform duration-200 ease-in-out md:translate-x-0';
  el.innerHTML = `
    <div class="flex items-center justify-between px-5 py-3 border-b border-bord shrink-0">
      <div class="flex items-center gap-3">
        <span class="inline-flex items-center justify-center w-9 h-9 rounded-md bg-accent text-white text-sm font-bold shrink-0">SH</span>
      <div class="leading-tight">
          <div class="font-bold text-[24px] md:text-[28px] text-tx leading-none">SlotHive</div>
          <div class="text-[11px] md:text-xs text-tx3 mt-1">Room Booking System</div>
        </div>
      </div>
      <button id="close-sidebar-btn" class="md:hidden p-1.5 text-tx3 hover:text-tx hover:bg-s2 rounded-lg" aria-label="Close navigation">
        <i class="ti ti-x text-lg"></i>
      </button>
    </div>
    <nav class="flex-1 overflow-y-auto py-4 space-y-4">
      ${sections.map(({ label, items }) => `
        <div>
          <div class="px-5 mb-1 text-[10px] font-semibold uppercase tracking-wider text-tx3">${label}</div>
          ${items.map(([href, icon, itemLabel]) => `
            <a href="${href}" class="navlink ${href === current ? 'active' : ''}">
              <i class="ti ${icon} text-lg"></i><span>${itemLabel}</span>
            </a>`).join('')}
        </div>`).join('')}
    </nav>
    <div class="p-4 border-t border-bord shrink-0">
      <button id="logout-btn" class="btn btn-secondary w-full"><i class="ti ti-logout"></i> Log out</button>
    </div>`;

  el.querySelector('#logout-btn').addEventListener('click', async () => {
    try { await api.post('/auth/logout'); } catch {}
    window.location.href = '/auth/login.html';
  });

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
    if (el.classList.contains('max-md:-translate-x-full')) {
      openMobileSidebar();
    } else {
      closeMobileSidebar();
    }
  }

  window.addEventListener('toggle-sidebar', toggleMobileSidebar);
  backdrop.addEventListener('click', closeMobileSidebar);
  el.querySelector('#close-sidebar-btn')?.addEventListener('click', closeMobileSidebar);

  document.getElementById('sidebar-slot').appendChild(el);
}



