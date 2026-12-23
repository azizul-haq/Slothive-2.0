import { api, escapeHtml } from './api.js';

const TICK_MS = 1000;
const REFRESH_MS = 30000;
const RING_R = 52;
const RING_C = 2 * Math.PI * RING_R;

const pad = (n) => String(n).padStart(2, '0');

const fmtHMS = (sec) => {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};

const parseSlotTime = (sessionDate, value) => {
  if (!sessionDate || value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw.includes('T') || raw.includes('Z') || /\d{4}-\d{2}-\d{2}/.test(raw)) {
    const t = new Date(raw).getTime();
    return Number.isNaN(t) ? null : t;
  }
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (!m) return null;
  const t = new Date(`${sessionDate}T${pad(m[1])}:${pad(m[2])}:${pad(m[3] || 0)}`).getTime();
  return Number.isNaN(t) ? null : t;
};

const clamp = (n, min, max) => Math.min(Math.max(n, min), max);

export function mountLiveTracker(containerSelector, options = {}) {
  const root = typeof containerSelector === 'string' ? document.querySelector(containerSelector) : containerSelector;
  if (!root) return () => {};

  const { pinnedRoomId } = options;
  let running = true;
  let offset = 0;
  let sessions = [];
  let roomIndex = 0;
  let lastKey = null;
  let minePosition = 0;
  let tickId = null;
  let refreshId = null;

  const now = () => Date.now() + offset;

  const syncClock = async () => {
    if (!running) return;
    try {
      const data = await api.get('/api/rooms/live');
      if (!running) return;
      const serverNow = data && data.serverNow ? new Date(data.serverNow).getTime() : Date.now();
      if (!Number.isNaN(serverNow)) offset = serverNow - Date.now();
      sessions = Array.isArray(data.sessions) ? data.sessions : [];
      if (pinnedRoomId) {
        const pinned = sessions.findIndex((s) => String(s.roomId) === String(pinnedRoomId));
        if (pinned !== -1) roomIndex = pinned;
      }
    } catch {
      // Silent refresh failures: keep last known data and clock offset.
    }
  };

  const selectSlot = (room, n) => {
    const slots = (room.slots || [])
      .map((s) => ({
        ...s,
        start: parseSlotTime(room.sessionDate, s.startTime),
        end: parseSlotTime(room.sessionDate, s.endTime),
      }))
      .filter((s) => s.start != null && s.end != null);

    const live = slots.find((s) => n >= s.start && n < s.end);
    if (live) return { mode: 'live', slot: live };

    const upcoming = slots.find((s) => n < s.start);
    if (upcoming) return { mode: 'upcoming', slot: upcoming };

    const last = slots[slots.length - 1];
    return last ? { mode: 'completed', slot: last } : null;
  };

  const statusOf = (slot, n) => {
    if (n >= slot.end) return 'done';
    if (n >= slot.start && n < slot.end) return 'live';
    return 'upcoming';
  };

  const statusLabel = (status) => {
    if (status === 'done') return 'Done';
    if (status === 'live') return 'Live';
    return 'Up Next';
  };

  const statusChipClass = (status) => `sh-qchip ${status}`;

  const roomPillsHtml = () => {
    if (sessions.length < 2) return '';
    return `
      <div class="sh-rooms" data-sh="rooms">
        ${sessions
          .map(
            (r, i) =>
              `<button type="button" class="sh-room-pill${i === roomIndex ? ' sh-active' : ''}" data-sh="room-pill" data-idx="${i}">${escapeHtml(r.courseName)} &middot; Room ${escapeHtml(r.roomNumber)}</button>`,
          )
          .join('')}
      </div>
    `;
  };

  const queueStripHtml = (n) => {
    const queue = [];
    sessions.forEach((room) => {
      (room.slots || []).forEach((slot) => {
        queue.push({ room, slot, status: statusOf(slot, n) });
      });
    });
    queue.sort((a, b) => a.slot.startTime.localeCompare(b.slot.startTime) || a.slot.slotIndex - b.slot.slotIndex);

    const mineIdx = queue.findIndex((q) => q.slot.isMine === true);
    minePosition = mineIdx;
    return `
      <div class="sh-queue">
        <div class="sh-queue-label">Queue</div>
        <div class="sh-queue-strip" data-sh="queue">
          ${queue
            .map(
              (q, i) => {
                const started = q.slot.start != null ? parseSlotTime(q.room.sessionDate, q.slot.startTime) : null;
                const ended = q.slot.end != null ? parseSlotTime(q.room.sessionDate, q.slot.endTime) : null;
                const remaining = q.status === 'upcoming' && started != null ? Math.max(0, (started - n) / 1000) : 0;
                const endedRemaining = q.status === 'live' && ended != null ? Math.max(0, (ended - n) / 1000) : 0;
                let mineBadge = '';
                if (q.slot.isMine === true) {
                  if (q.status === 'live') {
                    mineBadge = 'You &middot; Live Now!';
                  } else if (q.status === 'upcoming') {
                    mineBadge = `Your Turn (#${i + 1} in queue &middot; in ${fmtHMS(remaining)})`;
                  } else {
                    mineBadge = 'You &middot; Done';
                  }
                }
                return `
                  <div class="sh-qitem ${q.status}" data-sh="qitem" data-idx="${i}">
                    <span class="${statusChipClass(q.status)}">${escapeHtml(statusLabel(q.status))}</span>
                    <span class="sh-qroom">${escapeHtml(q.room.courseName)}</span>
                    <span class="sh-qtime">${escapeHtml(q.slot.startTime)} &ndash; ${escapeHtml(q.slot.endTime)}</span>
                    ${q.slot.isMine === true ? `<span class="sh-qmine" data-sh="qmine" data-idx="${i}">${escapeHtml(mineBadge)}</span>` : ''}
                  </div>
                `;
              },
            )
            .join('')}
        </div>
      </div>
    `;
  };

  const renderStructure = () => {
    if (!running) return;
    if (!sessions || sessions.length === 0) {
      root.innerHTML = '';
      root.classList.add('hidden');
      return;
    }
    root.classList.remove('hidden');

    const room = sessions[roomIndex];
    const n = now();
    const picked = selectSlot(room, n);
    const shifting = lastKey !== null && lastKey !== `${room.roomId}:${picked.slot.slotId}`;
    lastKey = `${room.roomId}:${picked.slot.slotId}`;

    const isLive = picked.mode === 'live';
    const isUpcoming = picked.mode === 'upcoming';
    const isCompleted = picked.mode === 'completed';

    let pillHtml = '';
    let pillClass = 'sh-pill sh-pill-done';
    if (isLive) {
      pillClass = 'sh-pill sh-pill-live';
      pillHtml = `<span class="sh-live-dot" aria-hidden="true"></span> Live Now`;
    } else if (isUpcoming) {
      pillClass = 'sh-pill sh-pill-up';
      pillHtml = 'Up Next';
    } else {
      pillHtml = 'Session Completed';
    }

    const start = picked.slot.start;
    const end = picked.slot.end;
    const left = isLive ? Math.max(0, end - n) : isUpcoming ? Math.max(0, start - n) : 0;
    const pct = isLive ? clamp(((n - start) / (end - start)) * 100, 0, 100) : isCompleted ? 100 : 0;

    const cdLabel = isLive ? fmtHMS(left / 1000) : isUpcoming ? `Starts in ${fmtHMS(left / 1000)}` : 'Completed';

    const eqHtml = isLive ? '<div class="sh-eq-bars" data-sh="eq"><b></b><b></b><b></b></div>' : '';

    root.innerHTML = `
      ${roomPillsHtml()}
      <div class="sh-card sh-stage${shifting ? ' sh-slot-enter' : ''}" data-sh="stage">
        <div class="sh-stage-head">
          <div class="${pillClass}" data-sh="badge">${escapeHtml(pillHtml)}</div>
          <div class="sh-room">
            ${escapeHtml(room.courseName)}
            <span class="sh-room-sub">Room ${escapeHtml(room.roomNumber)} &middot; ${escapeHtml(room.sessionDate)}</span>
          </div>
        </div>
        <div class="sh-body">
          <div class="sh-presenter">
            <span class="sh-name" data-sh="name">${escapeHtml(picked.slot.studentName || 'Presenter')}</span>
            <span class="sh-time" data-sh="slot-time">${escapeHtml(picked.slot.startTime)} &ndash; ${escapeHtml(picked.slot.endTime)}</span>
          </div>
          <div class="sh-meter">
            <svg class="sh-ring-svg" viewBox="0 0 120 120" aria-label="Countdown">
              <circle class="sh-ring-track" cx="60" cy="60" r="${RING_R}"></circle>
              <circle id="sh-ring" class="sh-ring" cx="60" cy="60" r="${RING_R}" stroke-dasharray="${RING_C}" stroke-dashoffset="${RING_C * (1 - pct / 100)}"></circle>
            </svg>
            <div class="sh-timebig" data-sh="countdown">${escapeHtml(cdLabel)}</div>
          </div>
          <div class="sh-progress">
            <div class="sh-progress-track">
              <div class="sh-progress-fill" data-sh="progress" style="width:${pct}%"></div>
            </div>
          </div>
          ${eqHtml}
        </div>
      </div>
      ${queueStripHtml(n)}
    `;
  };

  const tick = () => {
    if (!running) return;
    const n = now();
    const room = sessions[roomIndex];
    if (!room) return;

    const picked = selectSlot(room, n);
    const key = `${room.roomId}:${picked.slot.slotId}`;
    if (key !== lastKey) {
      renderStructure();
      return;
    }

    const isLive = picked.mode === 'live';
    const isUpcoming = picked.mode === 'upcoming';
    const isCompleted = picked.mode === 'completed';

    const start = picked.slot.start;
    const end = picked.slot.end;
    const left = isLive ? Math.max(0, end - n) : isUpcoming ? Math.max(0, start - n) : 0;
    const pct = isLive ? clamp(((n - start) / (end - start)) * 100, 0, 100) : isCompleted ? 100 : 0;

    const cd = root.querySelector('[data-sh="countdown"]');
    if (cd) cd.textContent = isLive ? fmtHMS(left / 1000) : isUpcoming ? `Starts in ${fmtHMS(left / 1000)}` : 'Completed';

    const ring = root.querySelector('#sh-ring');
    if (ring) ring.style.strokeDashoffset = `${RING_C * (1 - pct / 100)}`;

    const fill = root.querySelector('[data-sh="progress"]');
    if (fill) fill.style.width = `${pct}%`;

    const mine = root.querySelector(`[data-sh="qmine"][data-idx="${minePosition}"]`);
    if (mine && picked.slot.isMine === true && picked.mode === 'upcoming' && start != null) {
      const remaining = Math.max(0, (start - n) / 1000);
      mine.textContent = escapeHtml(`Your Turn (#${minePosition + 1} in queue &middot; in ${fmtHMS(remaining)})`);
    }
  };

  root.addEventListener('click', (ev) => {
    const pill = ev.target.closest('[data-sh="room-pill"]');
    if (!pill) return;
    const idx = Number(pill.dataset.idx);
    if (!Number.isNaN(idx)) {
      roomIndex = idx;
      lastKey = null;
      renderStructure();
    }
  });

  const startLoop = () => {
    syncClock();
    renderStructure();
    tick();
    tickId = setInterval(tick, TICK_MS);
    refreshId = setInterval(() => {
      syncClock().then(renderStructure);
    }, REFRESH_MS);
  };

  startLoop();

  return function destroy() {
    running = false;
    if (tickId) clearInterval(tickId);
    if (refreshId) clearInterval(refreshId);
  };
}
