const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle } = require('../lib/http');
const { requireAuth, requireRole } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');

router.get('/api/courses', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const search = (req.query.search || '').toLowerCase();
  const result = await withConnection((conn) =>
    conn.execute(
      `SELECT c.course_id, c.course_code, c.course_name, c.department,
              (SELECT COUNT(*) FROM rooms r WHERE r.course_id = c.course_id AND r.status = 'active') AS active_rooms,
              (SELECT COUNT(*) FROM bookings b
                 JOIN slots s ON s.slot_id = b.slot_id JOIN rooms r2 ON r2.room_id = s.room_id
                WHERE r2.course_id = c.course_id AND b.status != 'cancelled') AS total_bookings
         FROM courses c
        WHERE c.is_deleted = 0 AND (:s IS NULL OR LOWER(c.course_name) LIKE '%' || :s || '%' OR LOWER(c.course_code) LIKE '%' || :s || '%')
        ORDER BY c.course_name`,
      { s: search || null }
    )
  );
  sendJson(res, 200, { courses: result.rows.map((r) => ({
    id: r.COURSE_ID, code: r.COURSE_CODE, name: r.COURSE_NAME, department: r.DEPARTMENT,
    activeRooms: r.ACTIVE_ROOMS, totalBookings: r.TOTAL_BOOKINGS,
  })) });
}, 'Failed to load courses.'));

// Courses assigned to the logged-in teacher by an admin (see teacher_courses).
// Used to populate the course dropdown when creating a room.
router.get('/api/teacher/courses', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const search = (req.query.search || req.query.q || '').toLowerCase();
  const result = await withConnection((conn) =>
    conn.execute(
      `SELECT c.course_id, c.course_code, c.course_name, c.department
         FROM teacher_courses tc JOIN courses c ON c.course_id = tc.course_id
        WHERE tc.teacher_id = :tid AND c.is_deleted = 0
          AND (:s IS NULL OR LOWER(c.course_name) LIKE '%' || :s || '%' OR LOWER(c.course_code) LIKE '%' || :s || '%')
        ORDER BY c.course_name`,
      { tid: req.user.id, s: search || null }
    )
  );
  sendJson(res, 200, { courses: result.rows.map((r) => ({
    id: r.COURSE_ID, code: r.COURSE_CODE, name: r.COURSE_NAME, department: r.DEPARTMENT,
  })) });
}, 'Failed to load teacher courses.'));

router.post('/api/courses', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin', 'teacher'])) return;
  const { code, name, department } = await readJsonBody(req);
  if (!code || !name || !department) return sendError(res, 400, 'code, name and department are required.');

  await withConnection(async (conn) => {
    const dupe = await conn.execute(`SELECT course_id FROM courses WHERE LOWER(course_name) = LOWER(:n) AND is_deleted = 0`, { n: name });
    if (dupe.rows.length > 0) throw httpError(409, 'A course with this name already exists.');

    await conn.execute(
      `INSERT INTO courses (course_code, course_name, department) VALUES (:code, :name, :dept)`,
      { code, name, dept: department }
    );
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Course Created', action: `Created course ${code} — ${name}`, entityType: 'course' });
    await conn.commit();
  });

  sendJson(res, 201, { message: 'Course created.' });
}, 'Failed to create course.'));

router.put('/api/courses/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { name, department } = await readJsonBody(req);

  await withConnection(async (conn) => {
    if (name) {
      const dupe = await conn.execute(
        `SELECT course_id FROM courses WHERE LOWER(course_name) = LOWER(:n) AND is_deleted = 0 AND course_id != :id`,
        { n: name, id: req.params.id }
      );
      if (dupe.rows.length > 0) throw httpError(409, 'A course with this name already exists.');
    }
    await conn.execute(
      `UPDATE courses SET course_name = COALESCE(:name, course_name), department = COALESCE(:dept, department) WHERE course_id = :id`,
      { name: name || null, dept: department || null, id: req.params.id }
    );
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Course Updated', action: `Updated course #${req.params.id}`, entityType: 'course', entityId: Number(req.params.id) });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Course updated.' });
}, 'Failed to update course.'));

router.del('/api/courses/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  await withConnection(async (conn) => {
    const active = await conn.execute(
      `SELECT COUNT(*) AS cnt FROM rooms WHERE course_id = :id AND status = 'active'`, { id: req.params.id }
    );
    if (active.rows[0].CNT > 0) {
      throw httpError(409, 'Cannot delete a course with active rooms. Archive its rooms first.');
    }

    await conn.execute(`UPDATE courses SET is_deleted = 1 WHERE course_id = :id`, { id: req.params.id });
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Course Deleted', action: `Archived course #${req.params.id}`, entityType: 'course', entityId: Number(req.params.id) });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Course archived.' });
}, 'Failed to delete course.'));
