import { api } from './api.js';

const NAV = {
  student: [
    { label: 'Workspace', items: [
      ['dashboard.html', 'ti-layout-dashboard', 'Dashboard'],
      ['browse.html', 'ti-search', 'Browse & Book'],
      ['bookings.html', 'ti-calendar-event', 'My Bookings'],
      ['counseling.html', 'ti-message-2', 'Counseling'],
      ['history.html', 'ti-history', 'History'],
      ['feedback.html', 'ti-star', 'Feedback'],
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
      ['bookings.html', 'ti-calendar-event', 'Bookings'],
    ]},
    { label: 'Admin', items: [
      ['courses.html', 'ti-book', 'Courses'],
      ['reports.html', 'ti-report', 'Reports'],
      ['activity.html', 'ti-activity', 'Activity Log'],
      ['analytics.html', 'ti-chart-bar', 'Analytics'],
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
  el.className = 'w-64 shrink-0 bg-s1 border-r border-bord h-screen sticky top-0 flex flex-col';
  el.innerHTML = `
    <div class="flex items-center gap-3 px-5 py-3 border-b border-bord shrink-0">
      <span class="text-[40px] leading-none">🐝</span>
      <div class="leading-tight">
        <div class="font-bold text-[28px] text-tx leading-none">SlotHive</div>
        <div class="text-xs text-tx3 mt-1.5">Room Booking System</div>
      </div>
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

  document.getElementById('sidebar-slot').appendChild(el);
}
