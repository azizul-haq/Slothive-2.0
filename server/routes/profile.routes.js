const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, handle } = require('../lib/http');
const { requireAuth } = require('../middleware/requireRole');
const { saveDataUrl } = require('../lib/uploads');
const { logActivity } = require('../lib/activityLog');

function initials(fullName) {
  return String(fullName || '?').split(' ').filter(Boolean).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
}

const EMPTY_STATS = { bookings: 0, active: 0, feedback: 0, activity: 'Today' };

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
      const feedback = await conn.execute(`SELECT COUNT(*) AS cnt FROM feedback WHERE student_id = :id`, { id: req.user.id });
      return {
        ...base,
        studentCode: row.STUDENT_CODE, batch: row.BATCH, department: row.DEPARTMENT, idCardUrl: row.ID_CARD_PATH || null,
        stats: {
          bookings: bookings.rows.length,
          active: bookings.rows.filter((b) => b.STATUS === 'confirmed').length,
          feedback: feedback.rows[0].CNT,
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
      const rating = await conn.execute(`SELECT AVG(rating) AS avg, COUNT(*) AS cnt FROM feedback WHERE teacher_id = :id`, { id: req.user.id });
      return {
        ...base,
        teacherCode: row.TEACHER_CODE, department: row.DEPARTMENT, designation: row.DESIGNATION,
        qualification: row.QUALIFICATION, specialization: row.SPECIALIZATION, officeRoom: row.OFFICE_ROOM,
        stats: {
          bookings: bookings.rows[0].CNT, active: rooms.rows[0].CNT,
          feedback: rating.rows[0].CNT, activity: 'Today',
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
    await conn.execute(`UPDATE students SET id_card_path = :path WHERE student_id = :id`, { path: idCardUrl, id: req.user.id });
    await conn.commit();
  });
  sendJson(res, 200, { idCardUrl });
}, 'Failed to upload ID card.'));

router.patch('/api/profile/me', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { phone, qualification, specialization, officeRoom } = await readJsonBody(req);

  await withConnection(async (conn) => {
    if (phone !== undefined) {
      await conn.execute(`UPDATE users SET phone = :phone WHERE user_id = :id`, { phone: phone || null, id: req.user.id });
    }
    if (req.user.role === 'teacher' && (qualification !== undefined || specialization !== undefined || officeRoom !== undefined)) {
      await conn.execute(
        `UPDATE teachers SET qualification = COALESCE(:q, qualification), specialization = COALESCE(:s, specialization),
                office_room = COALESCE(:o, office_room) WHERE teacher_id = :id`,
        { q: qualification || null, s: specialization || null, o: officeRoom || null, id: req.user.id }
      );
    }
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Profile Updated', action: 'Updated profile details', entityType: 'user', entityId: req.user.id });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Profile updated.' });
}, 'Failed to update profile.'));
