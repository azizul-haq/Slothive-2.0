import { api, getTermFilters } from './api.js';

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

function termSwitcher() {
  const { semester, examType } = getTermFilters();
  const semesterOptions = ['All Semesters', 'Spring 2026', 'Fall 2026', 'Spring 2027']
    .map((v) => `<option value="${v}" ${v === semester ? 'selected' : ''}>${v}</option>`).join('');
  const examOptions = ['All Exams', 'Mid', 'Final']
    .map((v) => `<option value="${v}" ${v === examType ? 'selected' : ''}>${v}</option>`).join('');
  return `
    <div class="flex items-center gap-2 shrink-0">
      <div class="flex items-center gap-1.5">
        <span class="text-[10px] font-semibold text-tx3 uppercase tracking-wider leading-none">Semester</span>
        <select id="term-semester" class="input h-8 min-h-[1.9rem] px-2 text-xs leading-none bg-[#F4F4F5] border border-[#E4E4E7] rounded-md focus:outline-none focus:border-[#10B981] focus:ring-1 focus:ring-[#10B981]">${semesterOptions}</select>
      </div>
      <div class="flex items-center gap-1.5">
        <span class="text-[10px] font-semibold text-tx3 uppercase tracking-wider leading-none">Exam</span>
        <select id="term-exam" class="input h-8 min-h-[1.9rem] px-2 text-xs leading-none bg-[#F4F4F5] border border-[#E4E4E7] rounded-md focus:outline-none focus:border-[#10B981] focus:ring-1 focus:ring-[#10B981]">${examOptions}</select>
      </div>
    </div>`;
}

export async function mountTopbar(user, { title = '' } = {}) {
  const role = user.role || 'student';
  const search = SEARCH[role] || SEARCH.student;

  const el = document.createElement('header');
  el.id = 'app-topbar';
  el.className = 'h-14 bg-white border-b border-[#E4E4E7] flex items-center gap-3 px-4 sm:px-6 sticky top-0 z-10';
  el.innerHTML = `
    <button id="mobile-sidebar-toggle" class="md:hidden p-1.5 text-[#52525B] hover:text-[#09090B] hover:bg-[#F4F4F5] rounded-lg -ml-1 shrink-0" aria-label="Toggle navigation">
      <i class="ti ti-menu-2 text-xl"></i>
    </button>
    <button id="sidebar-collapse-btn" class="hidden lg:grid place-items-center w-8 h-8 text-[#52525B] hover:text-[#09090B] hover:bg-[#F4F4F5] rounded-lg shrink-0" aria-label="Collapse sidebar">
      <i class="ti ti-layout-sidebar-left-collapse text-lg"></i>
    </button>
    <h1 class="text-sm font-medium text-[#09090B] shrink-0">${title}</h1>
    ${termSwitcher()}
    <div class="flex-1 min-w-0"></div>
    <div class="flex items-center gap-3 shrink-0 relative">
      <div class="relative">
        <i class="ti ti-search absolute left-2.5 top-1/2 -translate-y-1/2 text-[#A1A1AA] text-sm"></i>
        <input id="global-search" type="text" placeholder="${search.placeholder}"
          class="w-40 sm:w-56 bg-[#F4F4F5] border border-[#E4E4E7] rounded-md pl-8 pr-3 py-1.5 text-sm text-[#09090B] placeholder-[#A1A1AA] focus:outline-none focus:border-[#10B981] focus:ring-1 focus:ring-[#10B981]" />
      </div>
      <span class="inline-flex items-center px-2 py-0.5 rounded-full bg-[#F4F4F5] border border-[#E4E4E7] text-[11px] font-semibold text-[#18181B]">${role.toUpperCase()}</span>
      <button id="notif-btn" class="relative w-8 h-8 grid place-items-center rounded-full hover:bg-[#F4F4F5] text-[#52525B]">
        <i class="ti ti-bell text-lg"></i>
        <span id="notif-dot" class="hidden absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-red-500 text-[9px] font-bold text-white grid place-items-center"></span>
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

  const semSel = el.querySelector('#term-semester');
  const exSel = el.querySelector('#term-exam');
  if (semSel && exSel) {
    function persistTerm() {
      localStorage.setItem('sh_semester', semSel.value);
      localStorage.setItem('sh_exam_type', exSel.value);
      window.dispatchEvent(new CustomEvent('slothive:term-change', {
        detail: { semester: semSel.value, examType: exSel.value },
      }));
    }
    semSel.addEventListener('change', persistTerm);
    exSel.addEventListener('change', persistTerm);
  }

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

  loadNotifications();
  // Header bell polls every 15 s
  setInterval(loadNotifications, 15000);
}

export function updateTopbarAvatar(url) {
  const box = document.getElementById('topbar-avatar');
  if (box) box.innerHTML = `<img src="${url}" alt="" class="w-full h-full object-cover" />`;
}
