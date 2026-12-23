// Today's Room Availability — read-only card strip using existing API endpoints only.
// Works for /rooms (teacher/student) and /admin/rooms (admin) response shapes.
import { api, escapeHtml } from './api.js';
import { todayStr } from './dates.js';

function toMin(t) {
  const [h, m] = String(t || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

function nowMin() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

function resolveEndpoint(endpoint, today) {
  return endpoint
    .replace(/([?&]from=)today(&|$)/, `$1${today}$2`)
    .replace(/([?&]to=)today(&|$)/, `$1${today}$2`);
}

function badgeCls(kind) {
  switch (kind) {
    case 'free': return 'bg-[#F0FDF4] text-[#166534] border-[#BBF7D0]';
    case 'in-use': return 'bg-[#FDF2F8] text-[#9D174D] border-[#F5C6E5]';
    case 'scheduled': return 'bg-[#FFFBEB] text-[#92400E] border-[#FDE68A]';
    case 'maintenance': return 'bg-[#F4F4F5] text-[#52525B] border-[#E4E4E7]';
    default: return 'bg-[#F4F4F5] text-[#52525B] border-[#E4E4E7]';
  }
}

function badgeLabel(kind) {
  switch (kind) {
    case 'free': return 'Free Now';
    case 'in-use': return 'In Use';
    case 'scheduled': return 'Scheduled Today';
    case 'maintenance': return 'Maintenance';
    default: return 'Maintenance';
  }
}

function slotLabel(s) {
  return `${escapeHtml(s.start)} – ${escapeHtml(s.end)}`;
}

export async function renderTodayAvailability(opts = {}) {
  const {
    containerId = 'today-availability',
    endpoint = '/rooms',
    title = "Today's Room Availability",
  } = opts;

  let gridClass = opts.gridClass;
  if (!gridClass) {
    if (opts.compact) gridClass = 'grid-cols-1 gap-3';
    else gridClass = 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3';
  }

  const container = document.getElementById(containerId);
  if (!container) return;

  const today = todayStr();
  const now = nowMin();
  const roomsEndpoint = resolveEndpoint(endpoint, today);

  // Capacity lookup from existing catalog endpoint (physical rooms).
  let catalog = [];
  try {
    const { catalog: cat } = await api.get('/rooms/catalog');
    catalog = cat || [];
  } catch (_) {
    catalog = [];
  }
  const byName = new Map();
  for (const c of catalog) {
    if (c.roomName) byName.set(String(c.roomName).toLowerCase(), c.capacity);
  }

  let rooms = [];
  try {
    const data = await api.get(roomsEndpoint);
    rooms = Array.isArray(data.rooms) ? data.rooms : Array.isArray(data) ? data : [];
  } catch (err) {
    container.innerHTML = `
      <div class="card p-4 text-center text-tx3">
        <p>Could not load today's room availability.</p>
      </div>`;
    return;
  }

  const todays = rooms.filter((r) => String(r.date || '') === today);

  const list = document.createElement('div');
  list.className = `grid ${gridClass}`;
  list.id = 'today-availability-list';

  const header = document.createElement('div');
  header.className = 'flex items-center justify-between mb-3';
  header.innerHTML = `
    <div>
      <p class="text-sm font-semibold text-tx">${escapeHtml(title)}</p>
      <p class="text-xs text-tx3">${todays.length} room${todays.length === 1 ? '' : 's'} scheduled today</p>
    </div>
  `;

  if (todays.length === 0) {
    list.innerHTML = `
      <div class="col-span-full card text-center text-tx3 py-4">
        <p>No rooms scheduled for today.</p>
      </div>`;
  } else {
    for (const r of todays) {
      const capacity = byName.get(String(r.roomNumber || '').toLowerCase()) ?? null;
      const isMaint = Boolean(r.isMaintenance);
      const slots = Array.isArray(r.slots) ? r.slots : [];
      const totalSlots = Number(r.totalSlots ?? 0);
      const bookedSlots = Number(r.bookedSlots ?? 0);

      const openSlot = slots.find((s) => s.status === 'open' && !s.isEnded);
      const nextSlot = slots.find((s) => {
        const st = toMin(s.start), en = toMin(s.end);
        return st !== null && en !== null && !s.isEnded && st > now;
      }) || slots[0];

      let kind;
      if (isMaint) kind = 'maintenance';
      else if (slots.length) {
        const activeSlot = slots.find((s) => {
          const st = toMin(s.start), en = toMin(s.end);
          return st !== null && en !== null && !s.isEnded && now >= st && now <= en;
        });
        const openSlot = slots.find((s) => s.status === 'open' && !s.isEnded);
        if (activeSlot && activeSlot.status !== 'open') kind = 'in-use';
        else if (openSlot) kind = 'free';
        else kind = 'scheduled';
      } else if (totalSlots > 0) kind = bookedSlots > 0 ? 'in-use' : 'free';
      else kind = 'scheduled';

      const course = r.course && (r.course.code || r.course.name)
        ? `${escapeHtml(r.course.code)} · ${escapeHtml(r.course.name)}`
        : '';
      const capText = capacity != null ? `Capacity ${capacity}` : '';
      const meta = [course, capText].filter(Boolean).join(' · ');
      const slotText = nextSlot ? slotLabel(nextSlot) : (r.startTime && r.endTime ? `${escapeHtml(r.startTime)} – ${escapeHtml(r.endTime)}` : '—');

      const card = document.createElement('article');
      card.className = 'bg-white border border-[#E4E4E7] rounded-lg p-3';
      card.innerHTML = `
        <div class="flex items-center justify-between mb-1">
          <p class="text-sm font-semibold text-tx">Room ${escapeHtml(r.roomNumber)}</p>
          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium border ${badgeCls(kind)}">
            ${badgeLabel(kind)}
          </span>
        </div>
        ${meta ? `<p class="text-xs text-tx3 leading-snug">${meta}</p>` : ''}
        <div class="mt-2.5 pt-2 border-t border-[#E4E4E7]">
          <p class="text-xs text-tx2 flex items-center gap-1">
            <span class="text-tx3">Next slot</span>
            <span class="font-medium">${escapeHtml(slotText)}</span>
          </p>
        </div>
      `;
      list.appendChild(card);
    }
  }

  container.innerHTML = '';
  container.appendChild(header);
  container.appendChild(list);
}
