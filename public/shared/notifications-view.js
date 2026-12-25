import { api } from './api.js';
import { toast } from './toast.js';

const esc = (s) => (s == null ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));

function formatNotificationMessage(msg) {
  return String(msg || '').replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (full, y, m, d) => {
    const dt = new Date(Number(y), Number(m) - 1, Number(d));
    if (isNaN(dt.getTime())) return full;
    return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  });
}

function getTypeIcon(type) {
  const t = String(type || '').toLowerCase();
  if (t.includes('presentation') || t.includes('booking')) return 'ti-calendar-event text-accent';
  if (t.includes('deadline') || t.includes('submission')) return 'ti-file-alert text-warning';
  if (t.includes('counseling')) return 'ti-messages text-info';
  if (t.includes('waitlist')) return 'ti-clock text-accent2';
  if (t.includes('overdue') || t.includes('due')) return 'ti-alert-triangle text-danger';
  return 'ti-bell text-tx3';
}

export async function mountNotificationCenter(container, role) {
  let activeTab = 'all'; // 'all' or 'unread'
  let notifications = [];
  let unreadCount = 0;

  // Render initial skeleton loader so page is never pitch black
  container.innerHTML = `
    <div class="space-y-4 max-w-4xl mx-auto animate-pulse">
      <div class="h-8 bg-s2 rounded w-48 mb-2"></div>
      <div class="h-4 bg-s2 rounded w-72 mb-6"></div>
      <div class="h-10 bg-s2 rounded w-64 mb-4"></div>
      <div class="card p-8 bg-s1 border border-bord rounded-xl h-48"></div>
    </div>
  `;

  async function loadData() {
    try {
      const data = await api.get(`/notifications?filter=${activeTab}`);
      notifications = data.notifications || [];
      if (role === 'teacher') {
        notifications = notifications.filter((n) => {
          const msg = (n.message || '').toLowerCase();
          return !msg.includes('submit presentation') && n.type !== 'deadline_warning_24h';
        });
      }
      unreadCount = data.unreadCount != null ? data.unreadCount : notifications.filter((n) => !n.isRead).length;
      render();
    } catch (err) {
      container.innerHTML = `
        <div class="space-y-4 max-w-4xl mx-auto">
          <div class="card p-8 text-center border border-bord bg-s1 rounded-xl">
            <div class="w-12 h-12 rounded-full bg-danger/10 text-danger grid place-items-center mx-auto mb-3">
              <i class="ti ti-alert-triangle text-2xl"></i>
            </div>
            <h3 class="text-base font-semibold text-tx">Failed to load notifications</h3>
            <p class="text-xs text-tx3 mt-1 max-w-sm mx-auto">${esc(err.message)}</p>
            <button id="btn-retry-notif" class="btn btn-sm btn-primary mt-4">
              <i class="ti ti-refresh mr-1"></i> Retry
            </button>
          </div>
        </div>
      `;
      container.querySelector('#btn-retry-notif')?.addEventListener('click', () => loadData());
      toast.error('Failed to load notifications: ' + err.message);
    }
  }

  async function markAllRead() {
    try {
      await api.patch('/notifications/read-all');
      toast.success('All notifications marked as read.');
      await loadData();
    } catch (err) {
      toast.error('Failed to mark all as read: ' + err.message);
    }
  }

  async function clearRead() {
    try {
      await api.del('/notifications');
      toast.success('Read notifications cleared.');
      await loadData();
    } catch (err) {
      toast.error('Failed to clear read notifications: ' + err.message);
    }
  }

  async function markOneRead(id, e) {
    if (e) e.stopPropagation();
    try {
      await api.patch(`/notifications/${id}/read`);
      toast.success('Notification marked as read.');
      await loadData();
    } catch (err) {
      toast.error('Failed to update notification: ' + err.message);
    }
  }

  async function deleteOne(id, e) {
    if (e) e.stopPropagation();
    try {
      await api.del(`/notifications/${id}`);
      toast.success('Notification deleted.');
      await loadData();
    } catch (err) {
      toast.error('Failed to delete notification: ' + err.message);
    }
  }

  function render() {
    container.innerHTML = `
      <div class="space-y-4 max-w-4xl mx-auto">
        <!-- Header & Top Actions -->
        <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div class="flex items-center gap-2.5">
            ${unreadCount > 0 ? `<span class="px-2 py-0.5 rounded-full bg-accent text-white text-xs font-semibold">${unreadCount} Unread</span>` : ''}
            <p class="text-xs text-tx3">Manage presentation reminders, counseling updates, deadline warnings, and alerts.</p>
          </div>
          <div class="flex items-center gap-2">
            <button id="btn-mark-all-read" class="btn btn-sm btn-secondary flex items-center gap-1.5" ${unreadCount === 0 ? 'disabled' : ''}>
              <i class="ti ti-checks text-sm"></i> Mark All as Read
            </button>
            <button id="btn-clear-read" class="btn btn-sm btn-secondary flex items-center gap-1.5">
              <i class="ti ti-trash text-sm"></i> Clear Read
            </button>
          </div>
        </div>

        <!-- Filter Tabs -->
        <div class="flex border-b border-bord gap-2">
          <button id="tab-all" class="px-4 py-2.5 text-sm font-medium border-b-2 transition-colors flex items-center gap-2 ${activeTab === 'all' ? 'border-accent text-accent font-semibold' : 'border-transparent text-tx2 hover:text-tx'}">
            <i class="ti ti-inbox"></i> All Notifications
          </button>
          <button id="tab-unread" class="px-4 py-2.5 text-sm font-medium border-b-2 transition-colors flex items-center gap-2 ${activeTab === 'unread' ? 'border-accent text-accent font-semibold' : 'border-transparent text-tx2 hover:text-tx'}">
            <i class="ti ti-mail-unread"></i> Unread Only
            ${unreadCount > 0 ? `<span class="px-1.5 py-0.2 rounded-full bg-accent/20 text-accent text-[10px] font-bold">${unreadCount}</span>` : ''}
          </button>
        </div>

        <!-- Notification List -->
        <div class="card p-0 overflow-hidden">
          ${notifications.length === 0 ? `
            <div class="p-12 text-center">
              <div class="w-12 h-12 rounded-full bg-s2 grid place-items-center text-tx3 mx-auto mb-3">
                <i class="ti ti-bell-off text-2xl"></i>
              </div>
              <h3 class="text-base font-medium text-tx">No ${activeTab === 'unread' ? 'unread' : ''} notifications</h3>
              <p class="text-xs text-tx3 mt-1 max-w-sm mx-auto">
                ${activeTab === 'unread' ? 'You are all caught up! Switch to All Notifications to view past history.' : 'You have zero notifications on your account.'}
              </p>
            </div>
          ` : `
            <div class="divide-y divide-bord">
              ${notifications.map((n) => `
                <div class="p-4 sm:p-5 flex items-start gap-3.5 transition-colors ${n.isRead ? 'hover:bg-s2/40' : 'bg-accent/5 hover:bg-accent/10'}" data-id="${n.id}">
                  <!-- Type Icon -->
                  <div class="w-9 h-9 rounded-lg bg-s2 flex-shrink-0 grid place-items-center text-lg mt-0.5">
                    <i class="ti ${getTypeIcon(n.type)}"></i>
                  </div>

                  <!-- Content Body -->
                  <div class="flex-1 min-w-0">
                    <div class="flex items-center gap-2 flex-wrap mb-1">
                      <span class="text-xs font-semibold uppercase tracking-wider text-tx3">${esc(String(n.type || 'alert').replace(/_/g, ' '))}</span>
                      ${!n.isRead ? `<span class="px-2 py-0.2 rounded-full bg-accent/15 text-accent text-[10px] font-bold">New</span>` : ''}
                    </div>
                    <p class="text-sm text-tx leading-relaxed ${n.isRead ? '' : 'font-medium'}">${esc(formatNotificationMessage(n.message))}</p>
                    <div class="flex items-center gap-4 mt-2.5 text-xs text-tx3">
                      <span class="flex items-center gap-1">
                        <i class="ti ti-clock text-xs"></i> ${n.createdAt ? new Date(n.createdAt).toLocaleString(undefined, { hour12: true }) : ''}
                      </span>
                      ${n.linkUrl ? `
                        <a href="${esc(n.linkUrl)}" class="text-accent hover:underline flex items-center gap-1 font-medium">
                          <span>View Details</span> <i class="ti ti-arrow-right text-xs"></i>
                        </a>
                      ` : ''}
                    </div>
                  </div>

                  <!-- Row Actions -->
                  <div class="flex items-center gap-1 flex-shrink-0 ml-2">
                    ${!n.isRead ? `
                      <button class="btn-read-one p-1.5 rounded-md text-[#52525B] hover:text-[#09090B] hover:bg-[#F4F4F5] transition-colors" title="Mark as Read" aria-label="Mark as Read" data-id="${n.id}">
                        <i class="ti ti-check text-base"></i>
                      </button>
                    ` : ''}
                    <button class="btn-del-one p-1.5 rounded-md text-[#52525B] hover:text-[#DC2626] hover:bg-[#FEF2F2] transition-colors" title="Delete Notification" aria-label="Delete Notification" data-id="${n.id}">
                      <i class="ti ti-trash text-base"></i>
                    </button>
                  </div>
                </div>
              `).join('')}
            </div>
          `}
        </div>
      </div>
    `;

    // Bind event handlers
    container.querySelector('#tab-all')?.addEventListener('click', () => {
      if (activeTab !== 'all') { activeTab = 'all'; loadData(); }
    });
    container.querySelector('#tab-unread')?.addEventListener('click', () => {
      if (activeTab !== 'unread') { activeTab = 'unread'; loadData(); }
    });
    container.querySelector('#btn-mark-all-read')?.addEventListener('click', markAllRead);
    container.querySelector('#btn-clear-read')?.addEventListener('click', clearRead);

    container.querySelectorAll('.btn-read-one').forEach((b) => {
      b.addEventListener('click', (e) => markOneRead(Number(b.dataset.id), e));
    });

    container.querySelectorAll('.btn-del-one').forEach((b) => {
      b.addEventListener('click', (e) => deleteOne(Number(b.dataset.id), e));
    });
  }

  await loadData();
}

