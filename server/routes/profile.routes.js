const fs = require('fs');
const path = require('path');
const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, handle } = require('../lib/http');
const { requireAuth } = require('../middleware/requireRole');
const { saveDataUrl } = require('../lib/uploads');
const { logActivity } = require('../lib/activityLog');
const { validateMagicBytes } = require('../lib/fileValidation');

const UPLOAD_ROOT = path.resolve(path.join(__dirname, '..', '..', 'public', 'uploads'));

function initials(fullName) {
  return String(fullName || '?').split(' ').filter(Boolean).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
}

const EMPTY_STATS = { bookings: 0, active: 0, activity: 'Today' };

router.get('/api/profile/me', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;

  const profile = await withConnection(async (conn) => {
    const userResult = await conn.execute(
      `SELECT user_id, role, email, full_name, phone, status, avatar_path, created_at FROM users WHERE user_id = :id`,
      { id: req.user.id }
    );
    const u = userResult.rows[0];
    const base = {
      id: u.USER_ID, role: u.ROLE, email: u.EMAIL, fullName: u.FULL_NAME, phone: u.PHONE,
      status: u.STATUS, initials: initials(u.FULL_NAME), avatarUrl: u.AVATAR_PATH || null, memberSince: u.CREATED_AT,
    };

    if (u.ROLE === 'student') {
      const s = await conn.execute(`SELECT student_code, batch, department, id_card_path FROM students WHERE student_id = :id`, { id: req.user.id });
      const row = s.rows[0];
      const bookings = await conn.execute(`SELECT status FROM bookings WHERE student_id = :id`, { id: req.user.id });
      return {
        ...base,
        studentCode: row.STUDENT_CODE, batch: row.BATCH, department: row.DEPARTMENT,
        idCardUrl: row.ID_CARD_PATH ? '/api/profile/id-card' : null,
        idCardExt: row.ID_CARD_PATH ? path.extname(row.ID_CARD_PATH).toLowerCase() : null,
        stats: {
          bookings: bookings.rows.length,
          active: bookings.rows.filter((b) => b.STATUS === 'confirmed').length,
          activity: 'Today',
        },
      };
    }

    if (u.ROLE === 'teacher') {
      const t = await conn.execute(`SELECT teacher_code, department, designation, qualification, specialization, office_room FROM teachers WHERE teacher_id = :id`, { id: req.user.id });
      const row = t.rows[0];
      const rooms = await conn.execute(`SELECT COUNT(*) AS cnt FROM rooms WHERE teacher_id = :id AND status = 'active'`, { id: req.user.id });
      const bookings = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM bookings b JOIN slots s ON s.slot_id = b.slot_id JOIN rooms r ON r.room_id = s.room_id WHERE r.teacher_id = :id`,
        { id: req.user.id }
      );
      return {
        ...base,
        teacherCode: row.TEACHER_CODE, department: row.DEPARTMENT, designation: row.DESIGNATION,
        qualification: row.QUALIFICATION, specialization: row.SPECIALIZATION, officeRoom: row.OFFICE_ROOM,
        stats: {
          bookings: bookings.rows[0].CNT, active: rooms.rows[0].CNT,
          activity: 'Today',
        },
      };
    }

    return { ...base, stats: EMPTY_STATS };
  });

  sendJson(res, 200, { profile });
}, 'Failed to load profile.'));

router.post('/api/profile/photo', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { dataUrl } = await readJsonBody(req);
  if (!dataUrl) return sendError(res, 400, 'dataUrl is required.');

  const avatarUrl = saveDataUrl(dataUrl, 'avatars', `user-${req.user.id}`);
  await withConnection(async (conn) => {
    await conn.execute(`UPDATE users SET avatar_path = :path WHERE user_id = :id`, { path: avatarUrl, id: req.user.id });
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Profile Updated', action: 'Updated profile photo', entityType: 'user', entityId: req.user.id });
    await conn.commit();
  });
  sendJson(res, 200, { avatarUrl });
}, 'Failed to upload photo.'));

router.post('/api/profile/id-card', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (req.user.role !== 'student') return sendError(res, 403, 'Only students can upload an ID card.');
  const { dataUrl } = await readJsonBody(req);
  if (!dataUrl) return sendError(res, 400, 'dataUrl is required.');

  const idCardUrl = saveDataUrl(dataUrl, 'idcards', `student-${req.user.id}`);
  await withConnection(async (conn) => {
    await conn.execute(
      `UPDATE students
          SET id_card_path = :path,
              verification_status = 'pending',
              verification_note = NULL,
              verified_by = NULL,
              verified_at = NULL
        WHERE student_id = :id`,
      { path: idCardUrl, id: req.user.id }
    );
    await conn.execute(`UPDATE users SET is_verified = 0 WHERE user_id = :id`, { id: req.user.id });
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'ID Card Uploaded',
      action: 'Uploaded new student ID card for verification',
      entityType: 'user',
      entityId: req.user.id,
    });
    await conn.commit();
  });
  sendJson(res, 200, { idCardUrl: '/api/profile/id-card' });
}, 'Failed to upload ID card.'));

router.get('/api/profile/id-card', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  if (req.user.role !== 'student') return sendError(res, 403, 'Only students have an ID card.');

  const student = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT id_card_path FROM students WHERE student_id = :id`,
      { id: req.user.id }
    );
    return q.rows[0];
  });

  if (!student || !student.ID_CARD_PATH) return sendError(res, 404, 'No ID card uploaded.');

  const rawPath = String(student.ID_CARD_PATH).trim();
  if (rawPath.includes('..') || rawPath.includes('\0')) {
    return sendError(res, 400, 'Invalid file path: path traversal detected.');
  }

  const relPath = rawPath.replace(/^\/?(uploads\/)?/, '');
  const resolvedPath = path.resolve(UPLOAD_ROOT, relPath);

  if (!resolvedPath.startsWith(UPLOAD_ROOT + path.sep) && resolvedPath !== UPLOAD_ROOT) {
    return sendError(res, 400, 'Invalid file path: path traversal detected.');
  }

  if (!fs.existsSync(resolvedPath) || fs.statSync(resolvedPath).isDirectory()) {
    return sendError(res, 404, 'ID card file not found on disk.');
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const buffer = fs.readFileSync(resolvedPath);

  if (!validateMagicBytes(buffer, ext)) {
    return sendError(res, 400, 'Invalid file format or corrupted file content.');
  }

  const mimeTypes = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
  };
  const contentType = mimeTypes[ext] || 'application/octet-stream';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Cache-Control': 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buffer);
}, 'Failed to stream ID card.'));

router.patch('/api/profile/me', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { phone, qualification, specialization, officeRoom } = await readJsonBody(req);

  await withConnection(async (conn) => {
    if (phone !== undefined) {
      await conn.execute(`UPDATE users SET phone = :phone WHERE user_id = :id`, { phone: phone || null, id: req.user.id });
    }
    if (req.user.role === 'teacher') {
      const sets = [];
      const binds = { id: req.user.id };
      if (qualification !== undefined) {
        sets.push('qualification = :q');
        binds.q = qualification ? String(qualification).trim() : null;
      }
      if (specialization !== undefined) {
        sets.push('specialization = :s');
        binds.s = specialization ? String(specialization).trim() : null;
      }
      if (officeRoom !== undefined) {
        sets.push('office_room = :o');
        binds.o = officeRoom ? String(officeRoom).trim() : null;
      }
      if (sets.length > 0) {
        await conn.execute(`UPDATE teachers SET ${sets.join(', ')} WHERE teacher_id = :id`, binds);
      }
    }
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Profile Updated', action: 'Updated profile details', entityType: 'user', entityId: req.user.id });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Profile updated.' });
}, 'Failed to update profile.'));
