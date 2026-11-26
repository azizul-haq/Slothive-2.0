const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle } = require('../lib/http');
const { requireAuth, requireRole } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');

router.get('/api/courses', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const search = (req.query.search || '').toLowerCase();
  const { getDhakaDateAndTime } = require('../lib/deadline');
  const { today, nowTime } = getDhakaDateAndTime();

  const result = await withConnection((conn) =>
    conn.execute(
      `SELECT c.course_id, c.course_code, c.course_name, c.department,
              (SELECT COUNT(*) FROM rooms r WHERE r.course_id = c.course_id AND r.status = 'active'
                 AND (r.session_date > TO_DATE(:today, 'YYYY-MM-DD') OR (r.session_date = TO_DATE(:today, 'YYYY-MM-DD') AND r.end_time > :nowTime))) AS active_rooms,
              (SELECT COUNT(*) FROM bookings b
                 JOIN slots s ON s.slot_id = b.slot_id JOIN rooms r2 ON r2.room_id = s.room_id
                WHERE r2.course_id = c.course_id AND b.status != 'cancelled') AS total_bookings,
              (SELECT MAX(r3.submission_deadline) FROM rooms r3 WHERE r3.course_id = c.course_id AND r3.status = 'active') AS current_deadline,
              (SELECT COUNT(*) FROM teacher_courses tc WHERE tc.course_id = c.course_id) AS assigned_teachers_count
         FROM courses c
        WHERE c.is_deleted = 0 AND (:s IS NULL OR LOWER(c.course_name) LIKE '%' || :s || '%' OR LOWER(c.course_code) LIKE '%' || :s || '%')
        ORDER BY c.course_name`,
      { s: search || null, today, nowTime }
    )
  );
  sendJson(res, 200, { courses: result.rows.map((r) => ({
    id: r.COURSE_ID,
    code: r.COURSE_CODE,
    name: r.COURSE_NAME,
    department: r.DEPARTMENT,
    activeRooms: r.ACTIVE_ROOMS,
    totalBookings: r.TOTAL_BOOKINGS,
    deadline: r.CURRENT_DEADLINE ? new Date(r.CURRENT_DEADLINE).toISOString() : null,
    currentDeadline: r.CURRENT_DEADLINE ? new Date(r.CURRENT_DEADLINE).toISOString() : null,
    assignedTeachersCount: Number(r.ASSIGNED_TEACHERS_COUNT || 0),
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

  const courseId = Number(req.params.id);
  if (isNaN(courseId)) return sendError(res, 400, 'Invalid course ID.');

  if (name !== undefined) {
    if (!name || !name.trim()) return sendError(res, 400, 'Course name is required and cannot be empty.');
    if (name.trim().length > 150) return sendError(res, 400, 'Course name cannot exceed 150 characters.');
  }

  if (department !== undefined) {
    if (!department || !department.trim()) return sendError(res, 400, 'Department is required.');
    if (department.trim().length > 10) return sendError(res, 400, 'Department code cannot exceed 10 characters.');
  }

  await withConnection(async (conn) => {
    const existing = await conn.execute(
      `SELECT course_id, course_name, course_code, department FROM courses WHERE course_id = :id AND is_deleted = 0`,
      { id: courseId }
    );
    if (existing.rows.length === 0) throw httpError(404, 'Course not found.');

    const trimmedName = name ? name.trim() : null;
    const trimmedDept = department ? department.trim() : null;

    if (trimmedName) {
      const dupe = await conn.execute(
        `SELECT course_id FROM courses WHERE LOWER(course_name) = LOWER(:n) AND is_deleted = 0 AND course_id != :id`,
        { n: trimmedName, id: courseId }
      );
      if (dupe.rows.length > 0) throw httpError(409, 'A course with this name already exists.');
    }

    await conn.execute(
      `UPDATE courses
          SET course_name = COALESCE(:name, course_name),
              department = COALESCE(:dept, department)
        WHERE course_id = :id`,
      { name: trimmedName, dept: trimmedDept, id: courseId }
    );

    const updatedCourseName = trimmedName || existing.rows[0].COURSE_NAME;
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Course Updated',
      action: `Updated course #${courseId} (${updatedCourseName})`,
      entityType: 'course',
      entityId: courseId,
    });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Course updated.' });
}, 'Failed to update course.'));

// Reverse mapping: teachers assigned to a given course
router.get('/api/admin/courses/:id/teachers', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const courseId = Number(req.params.id);
  if (isNaN(courseId)) return sendError(res, 400, 'Invalid course ID.');

  const result = await withConnection(async (conn) => {
    const courseRes = await conn.execute(
      `SELECT course_id, course_code, course_name, department FROM courses WHERE course_id = :id AND is_deleted = 0`,
      { id: courseId }
    );
    if (courseRes.rows.length === 0) throw httpError(404, 'Course not found.');

    const teacherRows = await conn.execute(
      `SELECT t.teacher_id, u.full_name, u.email, t.teacher_code, t.department, t.designation, tc.assigned_at
         FROM teacher_courses tc
         JOIN teachers t ON t.teacher_id = tc.teacher_id
         JOIN users u ON u.user_id = t.teacher_id
        WHERE tc.course_id = :id
        ORDER BY u.full_name ASC`,
      { id: courseId }
    );

    return {
      course: {
        id: courseRes.rows[0].COURSE_ID,
        code: courseRes.rows[0].COURSE_CODE,
        name: courseRes.rows[0].COURSE_NAME,
        department: courseRes.rows[0].DEPARTMENT,
      },
      teachers: teacherRows.rows.map((r) => ({
        id: r.TEACHER_ID,
        name: r.FULL_NAME,
        email: r.EMAIL,
        teacherCode: r.TEACHER_CODE,
        department: r.DEPARTMENT,
        designation: r.DESIGNATION,
        assignedAt: r.ASSIGNED_AT ? new Date(r.ASSIGNED_AT).toISOString() : null,
      })),
    };
  });

  sendJson(res, 200, result);
}, 'Failed to load assigned teachers.'));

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

router.patch('/api/courses/:id/deadline', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;
  const { deadline } = await readJsonBody(req);
  if (!deadline) return sendError(res, 400, 'Deadline is required.');

  const targetDate = new Date(deadline);
  if (isNaN(targetDate.getTime())) return sendError(res, 400, 'Invalid deadline date format.');

  const courseId = Number(req.params.id);
  if (isNaN(courseId)) return sendError(res, 400, 'Invalid course ID.');

  await withConnection(async (conn) => {
    const courseCheck = await conn.execute(
      `SELECT course_id, course_code, course_name FROM courses WHERE course_id = :id AND is_deleted = 0`,
      { id: courseId }
    );
    if (courseCheck.rows.length === 0) throw httpError(404, 'Course not found.');

    let updateSql = `UPDATE rooms SET submission_deadline = :deadline WHERE course_id = :courseId AND status = 'active'`;
    const binds = { deadline: targetDate, courseId };
    if (req.user.role === 'teacher') {
      updateSql += ` AND teacher_id = :teacherId`;
      binds.teacherId = req.user.id;
    }
    const updateRes = await conn.execute(updateSql, binds);
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Course Deadline Updated',
      action: `Updated deadline for course #${courseId} (${courseCheck.rows[0].COURSE_CODE}) to ${targetDate.toISOString()} (${updateRes.rowsAffected} rooms affected)`,
      entityType: 'course',
      entityId: courseId,
    });
    await conn.commit();
  });

  sendJson(res, 200, { success: true, deadline: targetDate.toISOString() });
}, 'Failed to update course deadline.'));
