// Booking + token modals shared by the student pages.

import { api } from './api.js';
import { showToast } from './toast.js';

function overlay(contentHtml) {
  const el = document.createElement('div');
  el.className = 'fixed inset-0 bg-black/60 z-40 grid place-items-center p-4';
  el.innerHTML = `<div class="card w-full max-w-lg shadow-hive">${contentHtml}</div>`;
  el.addEventListener('click', (e) => { if (e.target === el) el.remove(); });
  document.body.appendChild(el);
  return el;
}

export function openBookingModal(slot, room, onBooked) {
  const el = overlay(`
    <div class="flex items-start justify-between gap-4 mb-5">
      <div>
        <p class="text-xs font-semibold uppercase tracking-wider text-tx3 mb-1">Book a slot</p>
        <h2 class="text-lg font-semibold text-tx leading-tight">${slot.start}–${slot.end}</h2>
      </div>
      <button data-close class="shrink-0 w-9 h-9 grid place-items-center rounded-lg text-tx3 hover:text-tx hover:bg-s2 transition-colors" aria-label="Close"><i class="ti ti-x"></i></button>
    </div>

    <div class="rounded-xl bg-s2 border border-bord p-4 mb-5 space-y-2.5">
      <div class="flex items-center gap-2.5 text-sm text-tx min-w-0">
        <i class="ti ti-book text-tx3 shrink-0"></i>
        <span class="truncate">${room.course.name}</span>
        <span class="text-tx3 whitespace-nowrap">${room.course.code}</span>
      </div>
      <div class="flex items-center gap-2.5 text-sm text-tx2">
        <i class="ti ti-door text-tx3 shrink-0"></i>
        <span>Room ${room.roomNumber}</span>
      </div>
      <div class="flex items-center gap-2.5 text-sm text-tx2">
        <i class="ti ti-calendar text-tx3 shrink-0"></i>
        <span>${room.date} · ${slot.start}–${slot.end}</span>
      </div>
    </div>

    <div class="space-y-5">
      <div>
        <label class="label">Booking type</label>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" data-type="individual" class="type-btn active"><i class="ti ti-user"></i><span>Individual</span></button>
          <button type="button" data-type="group" class="type-btn"><i class="ti ti-users"></i><span>Group</span></button>
        </div>
        <p id="type-hint" class="text-xs text-tx3 mt-2"></p>
      </div>

      <div>
        <label class="label">Topic</label>
        <input id="topic-input" class="input" placeholder="e.g. Software design patterns" maxlength="200" />
      </div>

      <div id="members-wrap" class="hidden space-y-3">
        <div>
          <label class="label">Group members</label>
          <div id="members-list" class="space-y-2"></div>
        </div>
        <button type="button" id="add-member" class="btn btn-ghost text-xs w-full"><i class="ti ti-plus"></i> Add member</button>
      </div>

      <button id="submit-booking" class="btn btn-primary w-full"><i class="ti ti-calendar-check"></i> Confirm booking</button>
    </div>`);

  let type = 'individual';
  const typeHint = el.querySelector('#type-hint');
  const TYPE_HINTS = {
    individual: 'You will present this slot on your own.',
    group: 'Add the members who will present together.',
  };

  function renderType() {
    el.querySelectorAll('.type-btn').forEach((x) => x.classList.toggle('active', x.dataset.type === type));
    el.querySelector('#members-wrap').classList.toggle('hidden', type !== 'group');
    if (typeHint) typeHint.textContent = TYPE_HINTS[type];
  }

  el.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => el.remove()));
  el.querySelectorAll('.type-btn').forEach((b) => b.addEventListener('click', () => { type = b.dataset.type; renderType(); }));
  renderType();

  function addMemberRow() {
    const row = document.createElement('div');
    row.className = 'flex gap-2';
    row.innerHTML = `<input class="input member-code" placeholder="Student ID" />
                      <input class="input member-name" placeholder="Full name" />
                      <button type="button" class="remove-row shrink-0 w-10 h-10 grid place-items-center rounded-lg border border-bord text-tx3 hover:text-danger hover:border-danger/40 hover:bg-danger/10 transition-colors" title="Remove member"><i class="ti ti-trash"></i></button>`;
    row.querySelector('.remove-row').addEventListener('click', () => row.remove());
    el.querySelector('#members-list').appendChild(row);
  }
  el.querySelector('#add-member').addEventListener('click', addMemberRow);

  el.querySelector('#submit-booking').addEventListener('click', async () => {
    const topic = el.querySelector('#topic-input').value.trim();
    if (!topic) return showToast('Enter a topic.', 'warn');

    const memberRows = [...el.querySelectorAll('#members-list > div')].map((row) => ({
      code: row.querySelector('.member-code').value.trim(),
      name: row.querySelector('.member-name').value.trim(),
    })).filter((m) => m.code && m.name);

    try {
      const result = await api.post('/bookings', { slotId: slot.id, type, topic, members: memberRows });
      showToast('Booking confirmed!', 'ok');
      el.remove();
      if (onBooked) onBooked(result);
      const { profile } = await api.get('/profile/me').catch(() => ({ profile: {} }));
      openTokenModal({
        token: result.token, status: 'confirmed', date: room.date,
        startTime: slot.start, endTime: slot.end, courseName: room.course.name,
        courseCode: room.course.code, roomNumber: room.roomNumber, teacherName: room.teacher.name,
      }, { fullName: profile.fullName, studentCode: profile.studentCode });
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });
}

// QR library is loaded lazily from CDN so pages that never open the token
// modal don't pay for it.
let qrLibPromise = null;
function loadQrLib() {
  if (window.QRCode) return Promise.resolve();
  if (!qrLibPromise) {
    qrLibPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/qrcode@1.5.3/build/qrcode.min.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('Could not load QR library.'));
      document.head.appendChild(script);
    });
  }
  return qrLibPromise;
}

export function openTokenModal(booking, student = {}) {
  const STATUS_BADGE = { confirmed: 'badge-ok', completed: 'badge-neutral', cancelled: 'badge-danger', expired: 'badge-warn' };
  const statusClass = STATUS_BADGE[booking.status] || 'badge-neutral';

  const el = overlay(`
    <div class="flex items-center justify-between mb-4">
      <h2 class="text-base font-semibold text-tx">Presentation token</h2>
      <button data-close class="text-tx3 hover:text-tx"><i class="ti ti-x"></i></button>
    </div>
    <div class="text-center mb-4">
      <div id="qr-canvas-wrap" class="w-40 h-40 mx-auto rounded-lg bg-white p-2 grid place-items-center"></div>
      <div class="font-mono text-xl tracking-widest text-accent2 bg-s2 border border-bord rounded-lg py-2 mt-3">${booking.token}</div>
    </div>
    <dl class="space-y-2 text-sm mb-4">
      <div class="flex justify-between"><dt class="text-tx2">Student</dt><dd class="text-tx">${student.fullName || '—'}${student.studentCode ? ` (${student.studentCode})` : ''}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Teacher</dt><dd class="text-tx">${booking.teacherName || '—'}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Course</dt><dd class="text-tx">${booking.courseName || '—'}${booking.courseCode ? ` (${booking.courseCode})` : ''}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Room</dt><dd class="text-tx">${booking.roomNumber || '—'}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Slot time</dt><dd class="text-tx">${booking.startTime && booking.endTime ? `${booking.startTime}–${booking.endTime}` : '—'}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Booking date</dt><dd class="text-tx">${booking.date || '—'}</dd></div>
      <div class="flex justify-between items-center"><dt class="text-tx2">Status</dt><dd><span class="badge ${statusClass} capitalize">${booking.status || '—'}</span></dd></div>
    </dl>
    <p class="text-xs text-tx3 text-center mb-4">Show this QR code or token at your session.</p>
    <button data-close class="btn btn-secondary w-full">Close</button>`);

  el.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => el.remove()));

  loadQrLib()
    .then(() => {
      const wrap = el.querySelector('#qr-canvas-wrap');
      const canvas = document.createElement('canvas');
      wrap.appendChild(canvas);
      window.QRCode.toCanvas(canvas, booking.token, { width: 144, margin: 1 }, (err) => {
        if (err) wrap.innerHTML = `<i class="ti ti-qrcode text-4xl text-s3"></i>`;
      });
    })
    .catch(() => {
      const wrap = el.querySelector('#qr-canvas-wrap');
      if (wrap) wrap.innerHTML = `<i class="ti ti-qrcode text-4xl text-s3"></i>`;
    });
}
