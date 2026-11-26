// Booking + token modals shared by the student pages.

import { api, escapeHtml } from './api.js';
import { showToast } from './toast.js';

function overlay(contentHtml) {
  const el = document.createElement('div');
  el.className = 'fixed inset-0 bg-black/60 z-40 grid place-items-center p-4 print:p-0 print:bg-white';
  el.innerHTML = `<div class="card w-full max-w-lg shadow-hive print:shadow-none print:border-none">${contentHtml}</div>`;
  el.addEventListener('click', (e) => { if (e.target === el) el.remove(); });
  document.body.appendChild(el);
  return el;
}

export function openBookingModal(slot, room, onBooked) {
  const el = overlay(`
    <div class="flex items-start justify-between gap-4 mb-5">
      <div>
        <p class="text-xs font-semibold uppercase tracking-wider text-tx3 mb-1">Book a slot</p>
        <h2 class="text-lg font-semibold text-tx leading-tight">${escapeHtml(slot.start)}–${escapeHtml(slot.end)}</h2>
      </div>
      <button data-close class="shrink-0 w-9 h-9 grid place-items-center rounded-lg text-tx3 hover:text-tx hover:bg-s2 transition-colors" aria-label="Close"><i class="ti ti-x"></i></button>
    </div>

    <div class="rounded-xl bg-s2 border border-bord p-4 mb-5 space-y-2.5">
      <div class="flex items-center gap-2.5 text-sm text-tx min-w-0">
        <i class="ti ti-book text-tx3 shrink-0"></i>
        <span class="truncate">${escapeHtml(room.course.name)}</span>
        <span class="text-tx3 whitespace-nowrap">${escapeHtml(room.course.code)}</span>
      </div>
      <div class="flex items-center gap-2.5 text-sm text-tx2">
        <i class="ti ti-door text-tx3 shrink-0"></i>
        <span>Room ${escapeHtml(room.roomNumber)}</span>
      </div>
      <div class="flex items-center gap-2.5 text-sm text-tx2">
        <i class="ti ti-calendar text-tx3 shrink-0"></i>
        <span>${escapeHtml(room.date)} · ${escapeHtml(slot.start)}–${escapeHtml(slot.end)}</span>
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
export function loadQrLib() {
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

export async function generateBookingPassPng(booking, student = {}, existingQrCanvas = null) {
  let qrCanvas = existingQrCanvas;
  if (!qrCanvas || qrCanvas.width === 0) {
    qrCanvas = document.createElement('canvas');
    try {
      await loadQrLib();
      if (window.QRCode) {
        await window.QRCode.toCanvas(qrCanvas, String(booking.token || ''), {
          width: 150,
          margin: 1,
          color: { dark: '#0f172a', light: '#ffffff' },
        });
      }
    } catch (_) {
      qrCanvas = null;
    }
  }

  const canvas = document.createElement('canvas');
  // High-DPI setup (logical 800 x 460, scaled 2x)
  canvas.width = 1600;
  canvas.height = 920;
  const ctx = canvas.getContext('2d');
  ctx.scale(2, 2);

  // Background
  const grad = ctx.createLinearGradient(0, 0, 800, 460);
  grad.addColorStop(0, '#0f172a');
  grad.addColorStop(0.5, '#1e293b');
  grad.addColorStop(1, '#0f172a');
  ctx.fillStyle = grad;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(0, 0, 800, 460, 20); else ctx.rect(0, 0, 800, 460);
  ctx.fill();

  // Outer Border
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Top Accent Stripe
  ctx.fillStyle = '#6366f1';
  ctx.beginPath();
  if (ctx.roundRect) {
    ctx.roundRect(0, 0, 800, 8, [20, 20, 0, 0]);
  } else {
    ctx.rect(0, 0, 800, 8);
  }
  ctx.fill();

  // Header Brand
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 22px system-ui, -apple-system, sans-serif';
  ctx.fillText('🐝  SlotHive', 36, 48);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 11px system-ui, -apple-system, monospace';
  ctx.fillText('PRESENTATION BOOKING PASS', 36, 68);

  // Status Badge
  const statusStr = (booking.status || 'CONFIRMED').toUpperCase();
  const isOk = ['CONFIRMED', 'ATTENDED', 'COMPLETED'].includes(statusStr);
  const badgeBg = isOk ? 'rgba(16, 185, 129, 0.2)' : 'rgba(239, 68, 68, 0.2)';
  const badgeBorder = isOk ? '#10b981' : '#ef4444';
  const badgeText = isOk ? '#34d399' : '#f87171';

  ctx.fillStyle = badgeBg;
  ctx.strokeStyle = badgeBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(640, 32, 124, 28, 14); else ctx.rect(640, 32, 124, 28);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = badgeText;
  ctx.font = 'bold 11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(statusStr, 702, 50);
  ctx.textAlign = 'left';

  // Divider
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
  ctx.beginPath();
  ctx.moveTo(36, 88);
  ctx.lineTo(764, 88);
  ctx.stroke();

  // Left Column Details
  const studentName = student.fullName || booking.studentName || 'N/A';
  const studentCode = student.studentCode || booking.studentCode || 'N/A';
  const courseStr = `${booking.courseName || 'N/A'}${booking.courseCode ? ' (' + booking.courseCode + ')' : ''}`;
  const roomStr = booking.roomNumber ? `Room ${booking.roomNumber}` : 'N/A';
  const slotTime = booking.startTime && booking.endTime ? `${booking.startTime} – ${booking.endTime}` : 'N/A';
  const dateStr = booking.date || 'N/A';
  const typeStr = (booking.type || 'Individual').toUpperCase();
  const teacherStr = booking.teacherName || 'N/A';

  // Token Box
  ctx.fillStyle = 'rgba(56, 189, 248, 0.08)';
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.3)';
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(36, 108, 480, 56, 10); else ctx.rect(36, 108, 480, 56);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#94a3b8';
  ctx.font = 'bold 10px monospace';
  ctx.fillText('BOOKING REFERENCE / TOKEN', 52, 126);

  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 20px monospace';
  ctx.fillText(`#${booking.token || 'N/A'}`, 52, 150);

  // Field details grid
  const drawField = (label, value, x, y, isBold = false) => {
    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 10px system-ui, sans-serif';
    ctx.fillText(label.toUpperCase(), x, y);

    ctx.fillStyle = '#f8fafc';
    ctx.font = `${isBold ? '600' : 'normal'} 13px system-ui, sans-serif`;
    ctx.fillText(value, x, y + 18);
  };

  drawField('Student Name', studentName, 36, 190, true);
  drawField('Student ID', studentCode, 280, 190, true);

  drawField('Course', courseStr, 36, 244);
  drawField('Presentation Room', roomStr, 280, 244, true);

  drawField('Date', dateStr, 36, 298);
  drawField('Slot Time', slotTime, 280, 298, true);

  drawField('Booking Type', typeStr, 36, 352);
  drawField('Instructor / Advisor', teacherStr, 280, 352);

  // Right Column: QR Code Container Card
  const qrBoxX = 544;
  const qrBoxY = 108;
  const qrBoxW = 220;
  const qrBoxH = 290;

  ctx.fillStyle = 'rgba(30, 41, 59, 0.7)';
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(qrBoxX, qrBoxY, qrBoxW, qrBoxH, 12); else ctx.rect(qrBoxX, qrBoxY, qrBoxW, qrBoxH);
  ctx.fill();
  ctx.stroke();

  // QR canvas inner white frame
  const whiteFrameX = qrBoxX + 25;
  const whiteFrameY = qrBoxY + 20;
  const whiteFrameSize = 170;

  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(whiteFrameX, whiteFrameY, whiteFrameSize, whiteFrameSize, 8); else ctx.rect(whiteFrameX, whiteFrameY, whiteFrameSize, whiteFrameSize);
  ctx.fill();

  if (qrCanvas && qrCanvas.width > 0) {
    ctx.drawImage(qrCanvas, whiteFrameX + 10, whiteFrameY + 10, 150, 150);
  } else {
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 12px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('VALIDATION', whiteFrameX + 85, whiteFrameY + 80);
    ctx.font = '10px monospace';
    ctx.fillText(studentCode, whiteFrameX + 85, whiteFrameY + 100);
    ctx.textAlign = 'left';
  }

  // Verification instructions below QR
  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('DIGITAL CHECK-IN', qrBoxX + qrBoxW / 2, qrBoxY + 215);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '10px system-ui, sans-serif';
  ctx.fillText('Present this pass or your ID', qrBoxX + qrBoxW / 2, qrBoxY + 235);
  ctx.fillText('to your instructor at session start.', qrBoxX + qrBoxW / 2, qrBoxY + 250);
  ctx.textAlign = 'left';

  // Bottom Footer
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.15)';
  ctx.beginPath();
  ctx.moveTo(36, 420);
  ctx.lineTo(764, 420);
  ctx.stroke();

  ctx.fillStyle = '#64748b';
  ctx.font = '10px system-ui, sans-serif';
  ctx.fillText('SlotHive 2.0  •  Automated Presentation Scheduling & Validation System  •  Keep this pass for your records', 36, 438);

  // Trigger Download
  const dataUrl = canvas.toDataURL('image/png');
  const a = document.createElement('a');
  a.download = `SlotHive-Pass-${booking.token || 'booking'}.png`;
  a.href = dataUrl;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function openTokenModal(booking, student = {}) {
  const STATUS_BADGE = { confirmed: 'badge-ok', attended: 'badge-ok', completed: 'badge-neutral', cancelled: 'badge-danger', expired: 'badge-warn', no_show: 'badge-danger' };
  const ATT_BADGE = { present: 'badge-ok', late: 'badge-warn', absent: 'badge-danger', excused: 'badge-neutral' };
  const statusClass = STATUS_BADGE[booking.status] || 'badge-neutral';
  const studentId = student.studentCode || booking.studentCode || '—';
  const studentName = student.fullName || booking.studentName || '—';

  const el = overlay(`
    <div class="flex items-center justify-between mb-3 border-b border-bord pb-2.5 print:hidden">
      <h2 class="text-base font-semibold text-tx flex items-center gap-2">
        <i class="ti ti-id text-accent2"></i> Presentation Booking Pass
      </h2>
      <button data-close class="text-tx3 hover:text-tx"><i class="ti ti-x"></i></button>
    </div>
    
    <div class="rounded-xl bg-gradient-to-br from-s2/80 to-s3/40 border border-bord/80 p-4 mb-4 text-center">
      <div class="flex justify-center mb-3">
        <canvas id="modal-qr-canvas" width="140" height="140" class="rounded-xl bg-white p-2 border border-bord shadow-sm"></canvas>
      </div>
      <div class="text-[11px] uppercase tracking-wider text-tx3 font-semibold mb-1">Student ID Validation</div>
      <div class="font-mono text-2xl font-bold text-accent2 tracking-wider">${escapeHtml(studentId)}</div>
      <div class="mt-2 inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-accent2/10 text-accent2 text-xs font-mono">
        Ref: #${escapeHtml(booking.token || '—')}
      </div>
    </div>

    <dl class="space-y-2 text-sm mb-4">
      <div class="flex justify-between"><dt class="text-tx2">Student</dt><dd class="text-tx font-medium">${escapeHtml(studentName)}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Teacher</dt><dd class="text-tx">${escapeHtml(booking.teacherName || '—')}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Course</dt><dd class="text-tx">${escapeHtml(booking.courseName || '—')}${booking.courseCode ? ` (${escapeHtml(booking.courseCode)})` : ''}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Room</dt><dd class="text-tx font-semibold">Room ${escapeHtml(booking.roomNumber || '—')}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Slot time</dt><dd class="text-tx font-mono">${booking.startTime && booking.endTime ? `${escapeHtml(booking.startTime)}–${escapeHtml(booking.endTime)}` : '—'}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Booking date</dt><dd class="text-tx">${escapeHtml(booking.date || '—')}</dd></div>
      <div class="flex justify-between"><dt class="text-tx2">Booking type</dt><dd class="text-tx capitalize">${escapeHtml(booking.type || 'individual')}</dd></div>
      <div class="flex justify-between items-center"><dt class="text-tx2">Status</dt><dd><span class="badge ${statusClass} capitalize">${booking.status === 'no_show' ? 'No-Show' : escapeHtml(booking.status || '—')}</span></dd></div>
      ${booking.attendanceStatus ? `
        <div class="flex justify-between items-center"><dt class="text-tx2">Attendance</dt><dd><span class="badge ${ATT_BADGE[booking.attendanceStatus] || 'badge-neutral'} uppercase font-bold text-[10px]">${escapeHtml(booking.attendanceStatus)}</span></dd></div>
      ` : ''}
    </dl>
    <p class="text-xs text-tx3 text-center mb-4">Your registered Student ID validates your booking attendance.</p>
    
    <div class="flex items-center gap-2 print:hidden">
      <button id="btn-modal-download-pass" class="btn btn-primary flex-1 text-xs py-2 flex items-center justify-center gap-1.5">
        <i class="ti ti-download"></i> Download Pass (PNG)
      </button>
      <button id="btn-modal-print-pass" class="btn btn-secondary text-xs py-2 px-3 flex items-center justify-center gap-1.5" title="Print Pass">
        <i class="ti ti-printer"></i> Print
      </button>
      <button data-close class="btn btn-secondary text-xs py-2 px-3">Close</button>
    </div>`);

  const qrCanvas = el.querySelector('#modal-qr-canvas');
  if (qrCanvas) {
    loadQrLib().then(() => {
      if (window.QRCode) {
        window.QRCode.toCanvas(qrCanvas, String(booking.token || studentId || ''), {
          width: 140,
          margin: 1,
          color: { dark: '#0f172a', light: '#ffffff' },
        });
      }
    }).catch(() => {});
  }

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
    printBtn.addEventListener('click', () => {
      window.print();
    });
  }

  el.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => el.remove()));
}
