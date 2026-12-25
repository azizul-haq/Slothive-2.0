// Booking + token modals shared by the student pages.

import { api, escapeHtml } from './api.js';
import { showToast } from './toast.js';
import { drawQr } from './qr.js';

const PASS_STYLES_ID = 'slothive-pass-styles';
const PRINT_ROOT_ID = 'pass-print-root';

function ensurePassStyles() {
  if (document.getElementById(PASS_STYLES_ID)) return;
  const style = document.createElement('style');
  style.id = PASS_STYLES_ID;
  style.textContent = `
    @keyframes sh-pass-backdrop-in { from { opacity: 0; } to { opacity: 1; } }
    @keyframes sh-pass-card-in {
      from { opacity: 0; transform: translateY(10px) scale(0.97); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .sh-pass-backdrop { animation: sh-pass-backdrop-in 180ms ease-out both; }
    .sh-pass-card { animation: sh-pass-card-in 240ms cubic-bezier(0.16, 1, 0.3, 1) both; }
    @media print {
      body.sh-pass-printing > *:not(#pass-print-root) { display: none !important; }
      body.sh-pass-printing #pass-print-root { display: block !important; }
      @page { margin: 10mm; }
    }
  `;
  document.head.appendChild(style);
}

function overlay(contentHtml, cardClasses = 'max-w-[520px] rounded-xl') {
  ensurePassStyles();

  const el = document.createElement('div');
  el.className = 'sh-pass-backdrop fixed inset-0 z-50 grid place-items-center bg-[#09090B]/55 p-3 sm:p-4 print:hidden';
  el.innerHTML = `<div class="sh-pass-card flex max-h-[calc(100vh-1.5rem)] w-full ${cardClasses} overflow-x-hidden flex-col overflow-y-auto overscroll-contain bg-white border border-[#E4E4E7] shadow-2xl sm:max-h-[calc(100vh-2rem)]">${contentHtml}</div>`;

  const close = () => {
    document.removeEventListener('keydown', onKeydown);
    el.remove();
  };
  const onKeydown = (e) => {
    if (e.key === 'Escape') close();
  };

  el.addEventListener('click', (e) => { if (e.target === el) close(); });
  document.addEventListener('keydown', onKeydown);
  document.body.appendChild(el);
  el.close = close;
  return el;
}

function displayStatus(booking) {
  const raw = String(booking.status || 'confirmed').toLowerCase();
  if (['confirmed', 'attended', 'completed'].includes(raw)) return 'Confirmed';
  if (raw === 'no_show') return 'No-Show';
  if (raw === 'cancelled') return 'Cancelled';
  if (raw === 'expired') return 'Expired';
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : 'Confirmed';
}

function statusIsAuthorized(booking) {
  return ['confirmed', 'attended', 'completed'].includes(String(booking.status || 'confirmed').toLowerCase());
}

function formatPassDate(val) {
  if (!val) return '-';
  const s = String(val).trim();
  const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const d = ymd ? new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3])) : new Date(s);
  if (isNaN(d.getTime())) return s;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function statusPillMeta(booking) {
  const label = displayStatus(booking);
  const raw = String(booking.status || 'confirmed').toLowerCase();
  if (['confirmed', 'attended', 'completed'].includes(raw)) {
    return { label, dot: '#10B981', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' };
  }
  if (raw === 'pending') {
    return { label, dot: '#F59E0B', cls: 'bg-amber-50 text-amber-800 border border-amber-200' };
  }
  if (raw === 'cancelled' || raw === 'no_show') {
    return { label, dot: '#EF4444', cls: 'bg-red-50 text-red-700 border border-red-200' };
  }
  return { label, dot: '#71717A', cls: 'bg-[#F4F4F5] text-[#3F3F46] border border-[#E4E4E7]' };
}

export function buildPassPayload(booking, student = {}) {
  const rawStatus = String(booking.status || 'confirmed').toLowerCase();
  const status = statusIsAuthorized(booking) ? 'AUTHORIZED' : String(booking.status || 'CONFIRMED').toUpperCase();
  const ref = String(booking.token || '-');
  const room = String(booking.roomNumber || '-');
  const slot = booking.startTime && booking.endTime
    ? `${booking.startTime} – ${booking.endTime}`
    : (booking.startTime || booking.endTime || '-');
  const studentId = student.studentCode || booking.studentCode || '-';
  const studentName = student.fullName || booking.studentName || 'Student';
  const course = booking.courseName || 'Course';
  const courseCode = booking.courseCode ? ` (${booking.courseCode})` : '';
  const teacher = booking.teacherName || 'Authorized Faculty';

  return [
    'SLOTHIVE OFFICIAL ROOM PASS',
    `Status: ${status}`,
    `Ref: ${ref}`,
    `Room: ${room}`,
    `Date: ${booking.date || '-'} | ${slot}`,
    `Student: ${studentName} (ID: ${studentId})`,
    `Course: ${course}${courseCode}`,
    `Authorized By: ${teacher}`,
  ].join('\n');
}

function makeQrCanvas(text, size = 360) {
  const canvas = document.createElement('canvas');
  return drawQr(canvas, text, { size, margin: 2, dark: '#09090B', light: '#ffffff', ecc: 'M' });
}

function canvasHasMarkings(canvas) {
  if (!canvas || canvas.width === 0 || canvas.height === 0) return false;
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 128 && data[i + 1] < 128 && data[i + 2] < 128) dark += 1;
    }
    return dark > 100;
  } catch {
    return false;
  }
}

function resolveQrCanvas(existing, payload) {
  return canvasHasMarkings(existing) ? existing : makeQrCanvas(payload, 420);
}

function roundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function fitText(ctx, text, maxWidth) {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let end = text.length;
  while (end > 0 && ctx.measureText(`${text.slice(0, end)}…`).width > maxWidth) end -= 1;
  return `${text.slice(0, end)}…`;
}

function drawPassPrintCard(booking, student, qrDataUrl) {
  const rawStatus = String(booking.status || 'confirmed').toLowerCase();
  const authorized = statusIsAuthorized(booking);
  const statusLabel = displayStatus(booking);
  const studentId = student.studentCode || booking.studentCode || '-';
  const studentName = student.fullName || booking.studentName || 'Student';
  const course = booking.courseName || 'Course';
  const courseCode = booking.courseCode ? ` (${booking.courseCode})` : '';
  const room = booking.roomNumber ? `Room ${booking.roomNumber}` : 'Room -';
  const slot = booking.startTime && booking.endTime ? `${booking.startTime} – ${booking.endTime}` : '-';
  const teacher = booking.teacherName || 'Authorized Faculty';
  const token = String(booking.token || '-');
  const type = String(booking.type || 'individual');

  return `
    <style>
      .pp-pass {
        width: 460px;
        max-width: 100%;
        margin: 0 auto;
        background: #ffffff;
        border: 1px solid #e4e4e7;
        border-radius: 12px;
        color: #09090b;
        font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      .pp-head { padding: 16px 20px; border-bottom: 1px solid #e4e4e7; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .pp-head-left { display: flex; align-items: center; gap: 2px; }
      .pp-title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
      .pp-ref { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #71717a; white-space: nowrap; }
      .pp-close { width: 24px; height: 24px; border-radius: 50%; border: 1px solid #e4e4e7; background: #ffffff; color: #71717a; font-size: 16px; line-height: 1; cursor: pointer; }
      .pp-close:hover { background: #f3f4f6; }
      .pp-schedule { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; padding: 10px 20px; background: #fafafa; border-bottom: 1px solid #e4e4e7; }
      .pp-schedule > div { min-width: 0; }
      .pp-label { display: block; font-size: 11px; font-weight: 500; color: #71717a; }
      .pp-value { font-size: 13px; font-weight: 600; color: #09090b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pp-body { display: grid; grid-template-columns: 148px 1fr; gap: 16px; padding: 16px 20px; }
      .pp-qr { display: flex; flex-direction: column; align-items: center; gap: 2px; }
      .pp-qr-frame { width: 148px; height: 148px; border: 1px solid #e4e4e7; border-radius: 6px; background: #ffffff; padding: 8px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; }
      .pp-qr-frame img { width: 132px; height: 132px; display: block; }
      .pp-qr-caption { font-size: 11px; color: #71717a; text-align: center; }
      .pp-details { min-width: 0; display: flex; flex-direction: column; justify-content: center; gap: 10px; text-align: left; }
      .pp-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 14px; }
      .pp-field { min-width: 0; }
      .pp-field dt { font-size: 10.5px; font-weight: 500; color: #52525b; text-transform: uppercase; letter-spacing: 0.04em; margin: 0 0 2px; }
      .pp-field dd { margin: 0; font-size: 13px; font-weight: 600; color: #09090b; overflow-wrap: break-word; }
      .pp-field.student dd { font-size: 15px; }
      .pp-field dd.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      .pp-status { display: inline-flex; align-items: center; gap: 6px; }
      .pp-dot { width: 6px; height: 6px; border-radius: 50%; background: #10b981; flex: none; }
      .pp-auth { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 20px; background: #fafafa; border-top: 1px dashed #d4d4d8; font-size: 11px; }
      .pp-auth-left { display: flex; align-items: center; gap: 6px; }
      .pp-auth-muted { color: #71717a; font-weight: 500; }
      .pp-auth-teacher { color: #09090b; font-weight: 600; }
      .pp-auth-right { color: #71717a; font-weight: 500; }
      @media print {
        body { background: #ffffff !important; }
        .pp-pass { width: 100% !important; max-width: none !important; border: 0 !important; border-radius: 0 !important; box-shadow: none !important; }
        .pp-close { display: none !important; }
      }
    </style>
    <div class="pp-pass">
      <div class="pp-head">
        <div class="pp-head-left">
          <div class="pp-title">Room Entry Pass</div>
          <div class="pp-ref">#${token}</div>
        </div>
        <button class="pp-close" title="Close">×</button>
      </div>
      <div class="pp-schedule">
        <div><span class="pp-label">Room</span><span class="pp-value">${room}</span></div>
        <div><span class="pp-label">Date</span><span class="pp-value">${formatPassDate(booking.date)}</span></div>
        <div><span class="pp-label">Time</span><span class="pp-value">${slot}</span></div>
      </div>
      <div class="pp-body">
        <div class="pp-qr">
          <div class="pp-qr-frame"><img src="${qrDataUrl}" alt="Verification QR code for ${token}" /></div>
          <p class="pp-qr-caption">Scan to verify</p>
        </div>
        <dl class="pp-details">
          <div class="pp-field student"><dt>Student</dt><dd>${studentName}</dd></div>
          <div class="pp-grid">
            <div class="pp-field"><dt>Student ID</dt><dd class="mono">${studentId}</dd></div>
            <div class="pp-field"><dt>Course</dt><dd>${course}${courseCode}</dd></div>
            <div class="pp-field"><dt>Type</dt><dd style="text-transform:capitalize">${type}</dd></div>
            <div class="pp-field"><dt>Status</dt><dd><span class="pp-status"><span class="pp-dot"></span><span>${statusLabel}</span></span></dd></div>
          </div>
        </dl>
      </div>
      <div class="pp-auth">
        <div class="pp-auth-left"><span class="pp-auth-muted">Authorized by</span><span class="pp-auth-teacher">${teacher}</span></div>
        <span class="pp-auth-right">Valid for direct room entry</span>
      </div>
    </div>`;
}

function printBookingPass(booking, student) {
  ensurePassStyles();
  const payload = buildPassPayload(booking, student);
  const printQr = document.createElement('canvas');
  drawQr(printQr, payload, { size: 700, margin: 2, dark: '#09090B', light: '#ffffff', ecc: 'M' });
  const qrDataUrl = printQr.toDataURL('image/png');

  let root = document.getElementById(PRINT_ROOT_ID);
  if (!root) {
    root = document.createElement('div');
    root.id = PRINT_ROOT_ID;
    root.style.display = 'none';
    document.body.appendChild(root);
  }
  root.innerHTML = drawPassPrintCard(booking, student, qrDataUrl);

  document.body.classList.add('sh-pass-printing');
  const cleanup = () => {
    document.body.classList.remove('sh-pass-printing');
    root.remove();
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  const fallback = setTimeout(cleanup, 120000);
  window.print();
}

export function openBookingModal(slot, room, onBooked) {
  const el = overlay(`
    <div class="flex items-start justify-between gap-4 border-b border-neutral-200 px-4 pb-3.5 pt-4">
      <div>
        <p class="text-[10px] font-semibold uppercase tracking-wider text-neutral-500 mb-1">Book a slot</p>
        <h2 class="text-lg font-semibold text-neutral-900 leading-tight">${escapeHtml(slot.start)}-${escapeHtml(slot.end)}</h2>
      </div>
      <button data-close class="shrink-0 w-9 h-9 grid place-items-center rounded-lg text-neutral-500 hover:text-neutral-900 hover:bg-neutral-100 transition-colors" aria-label="Close"><i class="ti ti-x"></i></button>
    </div>

    <div class="mx-4 mt-4 rounded-xl bg-neutral-50 border border-neutral-200 p-4 space-y-2.5">
      <div class="flex items-center gap-2.5 text-sm text-neutral-900 min-w-0">
        <i class="ti ti-book text-neutral-400 shrink-0"></i>
        <span class="truncate">${escapeHtml(room.course.name)}</span>
        <span class="text-neutral-500 whitespace-nowrap">${escapeHtml(room.course.code)}</span>
      </div>
      <div class="flex items-center gap-2.5 text-sm text-neutral-600">
        <i class="ti ti-door text-neutral-400 shrink-0"></i>
        <span>Room ${escapeHtml(room.roomNumber)}</span>
      </div>
      <div class="flex items-center gap-2.5 text-sm text-neutral-600">
        <i class="ti ti-calendar text-neutral-400 shrink-0"></i>
        <span>${escapeHtml(room.date)} · ${escapeHtml(slot.start)}-${escapeHtml(slot.end)}</span>
      </div>
    </div>

    <div class="px-4 py-4 space-y-5">
      <div>
        <label class="label">Booking type</label>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" data-type="individual" class="type-btn active"><i class="ti ti-user"></i><span>Individual</span></button>
          <button type="button" data-type="group" class="type-btn"><i class="ti ti-users"></i><span>Group</span></button>
        </div>
        <p id="type-hint" class="text-xs text-neutral-500 mt-2"></p>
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

      <button id="submit-booking" class="btn btn-success w-full"><i class="ti ti-calendar-check"></i> Confirm booking</button>
    </div>
  `);

  let type = 'individual';
  const typeHint = el.querySelector('#type-hint');
  const TYPE_HINTS = {
    individual : 'N/A',
    group: 'Add the members who will present together.',
  };

  function renderType() {
    el.querySelectorAll('.type-btn').forEach((x) => x.classList.toggle('active', x.dataset.type === type));
    el.querySelector('#members-wrap').classList.toggle('hidden', type !== 'group');
    if (typeHint) typeHint.textContent = TYPE_HINTS[type];
  }

  el.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => el.close()));
  el.querySelectorAll('.type-btn').forEach((b) => b.addEventListener('click', () => { type = b.dataset.type; renderType(); }));
  renderType();

  function addMemberRow() {
    const row = document.createElement('div');
    row.className = 'flex gap-2';
    row.innerHTML = `<input class="input member-code" placeholder="Student ID" />
                      <input class="input member-name" placeholder="Full name" />
                      <button type="button" class="remove-row shrink-0 w-10 h-10 grid place-items-center rounded-lg border border-neutral-200 text-neutral-500 hover:text-danger hover:border-danger/40 hover:bg-danger/10 transition-colors" title="Remove member"><i class="ti ti-trash"></i></button>`;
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
      el.close();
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

export async function generateBookingPassPng(booking, student = {}, existingQrCanvas = null) {
  const payload = buildPassPayload(booking, student);
  const authorized = statusIsAuthorized(booking);
  const qrCanvas = resolveQrCanvas(existingQrCanvas, payload);

  const W = 800;
  const H = 480;
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = W * scale;
  canvas.height = H * scale;
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);

  const mono = 'ui-monospace, SFMono-Regular, Menlo, monospace';
  const statusLabel = displayStatus(booking);
  const studentId = student.studentCode || booking.studentCode || '-';
  const studentName = student.fullName || booking.studentName || 'Student';
  const course = booking.courseName || 'Course';
  const courseCode = booking.courseCode ? ` (${booking.courseCode})` : '';
  const room = booking.roomNumber ? `Room ${booking.roomNumber}` : 'Room -';
  const slot = booking.startTime && booking.endTime ? `${booking.startTime} – ${booking.endTime}` : '-';
  const teacher = booking.teacherName || 'Authorized Faculty';
  const token = String(booking.token || '-');
  const type = String(booking.type || 'individual');

  // Card
  roundedRect(ctx, 0, 0, W, H, 16);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#e4e4e7';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Header
  ctx.fillStyle = '#09090b';
  ctx.font = '600 15px system-ui, sans-serif';
  ctx.fillText('Room Entry Pass', 36, 42);
  ctx.fillStyle = '#71717a';
  ctx.font = '400 12px ' + mono;
  ctx.textAlign = 'right';
  ctx.fillText('#' + token, 764, 42);
  ctx.textAlign = 'left';
  ctx.strokeStyle = '#e4e4e7';
  ctx.beginPath();
  ctx.moveTo(36, 62);
  ctx.lineTo(764, 62);
  ctx.stroke();

  // Schedule strip
  const stripTop = 74;
  const stripH = 56;
  ctx.fillStyle = '#fafafa';
  ctx.fillRect(36, stripTop, 728, stripH);
  ctx.strokeStyle = '#e4e4e7';
  ctx.beginPath();
  ctx.moveTo(36, stripTop + stripH);
  ctx.lineTo(764, stripTop + stripH);
  ctx.stroke();

  ctx.fillStyle = '#71717a';
  ctx.font = '500 11px system-ui, sans-serif';
  ctx.fillText('Room', 36, stripTop + 20);
  ctx.fillText('Date', 300, stripTop + 20);
  ctx.fillText('Time', 564, stripTop + 20);

  ctx.fillStyle = '#09090b';
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.fillText(fitText(ctx, room, 220), 36, stripTop + 40);
  ctx.fillText(fitText(ctx, formatPassDate(booking.date), 220), 300, stripTop + 40);
  ctx.fillText(fitText(ctx, slot, 200), 564, stripTop + 40);

  // Dashed slip divider
  const dividerY = 146;
  ctx.setLineDash([5, 5]);
  ctx.strokeStyle = '#e4e4e7';
  ctx.beginPath();
  ctx.moveTo(36, dividerY);
  ctx.lineTo(764, dividerY);
  ctx.stroke();
  ctx.setLineDash([]);

  // Body: QR + details
  const qrFrameX = 36;
  const qrFrameY = 166;
  const qrFrame = 148;
  const qrSize = 132;
  roundedRect(ctx, qrFrameX, qrFrameY, qrFrame, qrFrame, 6);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.strokeStyle = '#e4e4e7';
  ctx.lineWidth = 1;
  ctx.stroke();
  if (qrCanvas && qrCanvas.width > 0) {
    ctx.drawImage(qrCanvas, qrFrameX + 8, qrFrameY + 8, qrSize, qrSize);
  }
  ctx.fillStyle = '#71717a';
  ctx.font = '400 11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Scan to verify', qrFrameX + qrFrame / 2, qrFrameY + qrFrame + 16);
  ctx.textAlign = 'left';

  const colX = 210;
  const label = (x, y, text) => {
    ctx.fillStyle = '#71717a';
    ctx.font = '500 11px system-ui, sans-serif';
    ctx.fillText(text, x, y);
  };
  const value = (x, y, text, maxWidth, mono_) => {
    ctx.fillStyle = '#09090b';
    ctx.font = '600 13px ' + (mono_ ? mono : 'system-ui, sans-serif');
    ctx.fillText(fitText(ctx, text, maxWidth), x, y);
  };
  label(colX, 170, 'Student');
  value(colX, 184, studentName, 540);
  label(colX, 204, 'Student ID');
  value(colX, 218, studentId, 340, true);
  label(colX, 238, 'Course');
  value(colX, 252, course + courseCode, 540);
  label(colX, 272, 'Type');
  value(colX, 286, type, 300);
  label(colX, 306, 'Status');
  ctx.fillStyle = '#10b981';
  ctx.beginPath();
  ctx.arc(colX + 3, 320, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#09090b';
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.fillText(statusLabel, colX + 12, 320);

  // Approval strip
  const authY = 372;
  ctx.fillStyle = '#fafafa';
  ctx.fillRect(36, authY, 728, 56);
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = '#d4d4d8';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(36, authY);
  ctx.lineTo(764, authY);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = '#71717a';
  ctx.font = '500 11px system-ui, sans-serif';
  ctx.fillText('Authorized by', 52, authY + 26);
  const teacherX = 58 + ctx.measureText('Authorized by').width;
  ctx.fillStyle = '#09090b';
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.fillText(teacher, teacherX, authY + 26);
  ctx.textAlign = 'right';
  ctx.fillText('Valid for direct room entry', 764, authY + 26);
  ctx.textAlign = 'left';

  // Trigger Download
  const dataUrl = canvas.toDataURL('image/png');
  const a = document.createElement('a');
  a.download = `SlotHive-Room-Pass-${booking.token || 'booking'}.png`;
  a.href = dataUrl;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function openTokenModal(booking, student = {}) {
  const pillMeta = statusPillMeta(booking);
  const studentId = student.studentCode || booking.studentCode || '-';
  const studentName = student.fullName || booking.studentName || 'Student';
  const course = booking.courseName || '-';
  const courseCode = booking.courseCode ? ` (${escapeHtml(booking.courseCode)})` : '';
  const room = booking.roomNumber ? `Room ${escapeHtml(booking.roomNumber)}` : 'Room -';
  const slot = booking.startTime && booking.endTime
    ? `${escapeHtml(booking.startTime)} – ${escapeHtml(booking.endTime)}`
    : '-';
  const date = escapeHtml(formatPassDate(booking.date));
  const teacher = escapeHtml(booking.teacherName || 'Authorized Faculty');
  const token = escapeHtml(booking.token || '-');
  const type = escapeHtml(booking.type || 'individual');
  const payload = buildPassPayload(booking, student);

  const el = overlay(`
    <div class="px-5 py-3.5 border-b border-[#E4E4E7] flex items-center justify-between gap-3">
      <div class="flex items-center gap-2.5 min-w-0">
        <span class="w-8 h-8 rounded-lg bg-emerald-50 text-[#059669] border border-emerald-200 inline-flex items-center justify-center shrink-0">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3z"/><path d="M20 14v7"/><path d="M14 20h3"/></svg>
        </span>
        <h2 class="text-[16px] font-semibold text-[#09090B]">Room Entry Pass</h2>
        <span class="bg-[#F4F4F5] border border-[#E4E4E7] text-[#18181B] font-mono text-[12px] font-semibold px-2 py-0.5 rounded-md">#${token}</span>
      </div>
      <button data-close class="shrink-0 w-8 h-8 rounded-lg text-[#52525B] hover:text-[#09090B] hover:bg-[#F4F4F5] inline-flex items-center justify-center transition-colors" aria-label="Close pass"><i class="ti ti-x text-lg"></i></button>
    </div>

    <div class="grid grid-cols-3 gap-3 bg-[#F8FAFC] border-b border-[#E4E4E7] px-5 py-3 text-left">
      <div class="min-w-0"><p class="text-[11px] font-medium text-[#52525B]">Room</p><p class="text-[13.5px] font-semibold text-[#09090B] truncate mt-0.5" title="${room}">${room}</p></div>
      <div class="min-w-0"><p class="text-[11px] font-medium text-[#52525B]">Date</p><p class="text-[13.5px] font-semibold text-[#09090B] whitespace-nowrap truncate mt-0.5" title="${date}">${date}</p></div>
      <div class="min-w-0"><p class="text-[11px] font-medium text-[#52525B]">Time</p><p class="text-[13.5px] font-semibold text-[#09090B] whitespace-nowrap truncate mt-0.5 tabular-nums" title="${slot}">${slot}</p></div>
    </div>

    <div class="px-5 py-4 flex items-start gap-5">
      <div class="flex flex-col items-center gap-1.5 shrink-0">
        <div class="border border-[#E4E4E7] rounded-xl p-2.5 bg-white shrink-0">
          <canvas id="modal-qr-canvas" class="h-[132px] w-[132px] block"></canvas>
        </div>
        <p class="text-[12px] text-[#52525B] text-center">Scan to verify</p>
      </div>
      <div class="flex-1 min-w-0 flex flex-col justify-center gap-3 text-left">
        <div class="min-w-0">
          <p class="text-[11.5px] font-medium text-[#52525B] uppercase tracking-wide">Student</p>
          <p class="text-[16px] font-semibold text-[#09090B] leading-snug mt-0.5 break-words" title="${escapeHtml(studentName)}">${escapeHtml(studentName)}</p>
        </div>
        <div class="grid grid-cols-2 gap-x-4 gap-y-3 text-left">
          <div class="min-w-0">
            <p class="text-[11.5px] font-medium text-[#52525B] uppercase tracking-wide">Student ID</p>
            <p class="font-mono text-[14px] font-semibold text-[#09090B] mt-0.5 break-words" title="${escapeHtml(studentId)}">${escapeHtml(studentId)}</p>
          </div>
          <div class="min-w-0">
            <p class="text-[11.5px] font-medium text-[#52525B] uppercase tracking-wide">Course</p>
            <p class="text-[14px] font-semibold text-[#09090B] mt-0.5 break-words" title="${escapeHtml(course)}${courseCode}">${escapeHtml(course)}${courseCode}</p>
          </div>
          <div class="min-w-0">
            <p class="text-[11.5px] font-medium text-[#52525B] uppercase tracking-wide">Type</p>
            <p class="text-[13.5px] font-medium text-[#18181B] capitalize mt-0.5">${type}</p>
          </div>
          <div class="min-w-0">
            <p class="text-[11.5px] font-medium text-[#52525B] uppercase tracking-wide">Status</p>
            <div class="mt-1">
              <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[12px] font-semibold ${pillMeta.cls}">
                <span class="w-1.5 h-1.5 rounded-full shrink-0" style="background:${pillMeta.dot}"></span>
                <span>${escapeHtml(pillMeta.label)}</span>
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="px-5 py-2.5 bg-[#FAFAFA] border-t border-dashed border-[#D4D4D8] flex items-center justify-between gap-3 text-xs">
      <div class="flex items-center gap-1.5"><span class="text-[#52525B]">Authorized by</span> <span class="font-semibold text-[#09090B]">${teacher}</span></div>
      <span class="text-[#52525B]">Valid for direct room entry</span>
    </div>

    <div class="px-5 py-3 bg-[#F8FAFC] border-t border-[#E4E4E7] flex items-center justify-between gap-2">
      <button data-close class="btn btn-sm btn-secondary">Close</button>
      <div class="flex items-center gap-2">
        <button id="btn-modal-print-pass" class="btn btn-sm btn-secondary" title="Print Pass">
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
          Print
        </button>
        <button id="btn-modal-download-pass" class="btn btn-sm btn-primary">
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          Download PNG
        </button>
      </div>
    </div>
  `, 'max-w-[560px] rounded-2xl');

  const qrCanvas = el.querySelector('#modal-qr-canvas');
  if (qrCanvas) drawQr(qrCanvas, payload, { size: 360, margin: 2, dark: '#09090B', light: '#ffffff', ecc: 'M' });

  const downloadBtn = el.querySelector('#btn-modal-download-pass');
  if (downloadBtn) {
    downloadBtn.addEventListener('click', async () => {
      downloadBtn.disabled = true;
      try {
        await generateBookingPassPng(booking, student, qrCanvas);
        showToast('Booking pass downloaded successfully!', 'ok');
      } catch (err) {
        showToast(err.message || 'Failed to generate pass image.', 'danger');
      } finally {
        downloadBtn.disabled = false;
      }
    });
  }

  const printBtn = el.querySelector('#btn-modal-print-pass');
  if (printBtn) {
    printBtn.addEventListener('click', () => printBookingPass(booking, student));
  }

  el.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => el.close()));
}