const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireRole } = require('../middleware/requireRole');
const { destroyAllSessionsForUser } = require('../middleware/session');
const { logActivity } = require('../lib/activityLog');

const USER_SELECT = `
  SELECT u.user_id, u.full_name, u.email, u.status`;

function mapUser(row, role) {
  if (role === 'student') {
    return { id: row.USER_ID, name: row.FULL_NAME, email: row.EMAIL, status: row.STATUS, code: row.STUDENT_CODE, batch: row.BATCH, department: row.DEPARTMENT };
  }
  return { id: row.USER_ID, name: row.FULL_NAME, email: row.EMAIL, status: row.STATUS, code: row.TEACHER_CODE, department: row.DEPARTMENT, designation: row.DESIGNATION };
}

router.get('/api/admin/users', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { role, search, department, batch } = req.query;
  const targetRole = role === 'teacher' ? 'teacher' : 'student';

  const rows = await withConnection((conn) => {
    const binds = { search: search || null, dept: department || null };
    if (targetRole === 'student') {
      binds.batch = batch || null;
      return conn.execute(
        `${USER_SELECT}, s.student_code, s.batch, s.department
           FROM users u JOIN students s ON s.student_id = u.user_id
          WHERE (:search IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:search)||'%' OR LOWER(s.student_code) LIKE '%'||LOWER(:search)||'%')
            AND (:dept IS NULL OR s.department = :dept)
            AND (:batch IS NULL OR s.batch = :batch)
          ORDER BY u.full_name`,
        binds
      );
    }
    return conn.execute(
      `${USER_SELECT}, t.teacher_code, t.department, t.designation
         FROM users u JOIN teachers t ON t.teacher_id = u.user_id
        WHERE (:search IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:search)||'%' OR LOWER(t.teacher_code) LIKE '%'||LOWER(:search)||'%')
          AND (:dept IS NULL OR t.department = :dept)
        ORDER BY u.full_name`,
      binds
    );
  });

  sendJson(res, 200, { role: targetRole, users: rows.rows.map((r) => mapUser(r, targetRole)) });
}, 'Failed to load users.'));

router.get('/api/admin/facets', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT department, NULL AS batch FROM (SELECT DISTINCT department FROM students WHERE department IS NOT NULL)
       UNION SELECT department, NULL FROM (SELECT DISTINCT department FROM teachers WHERE department IS NOT NULL)
       UNION SELECT NULL, batch FROM (SELECT DISTINCT batch FROM students WHERE batch IS NOT NULL)`
    )
  );
  const departments = [];
  const batches = [];
  for (const r of rows.rows) {
    if (r.DEPARTMENT && !departments.includes(r.DEPARTMENT)) departments.push(r.DEPARTMENT);
    if (r.BATCH && !batches.includes(r.BATCH)) batches.push(r.BATCH);
  }
  sendJson(res, 200, { departments: departments.sort(), batches: batches.sort() });
}, 'Failed to load facets.'));

router.patch('/api/admin/users/:id/status', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { status } = await readJsonBody(req);
  if (!['active', 'deactivated'].includes(status)) return sendError(res, 400, 'status must be active or deactivated.');

  await withConnection(async (conn) => {
    await conn.execute(`UPDATE users SET status = :status WHERE user_id = :id`, { status, id: req.params.id });
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Profile Updated',
      action: `Set user #${req.params.id} status to ${status}`,
      entityType: 'user', entityId: Number(req.params.id),
    });
    await conn.commit();
  });

  if (status === 'deactivated') await destroyAllSessionsForUser(req.params.id);
  sendJson(res, 200, { message: `User ${status}.` });
}, 'Failed to update user status.'));

router.patch('/api/admin/users/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { fullName, email, studentCode, batch, department, teacherCode, designation } = await readJsonBody(req);

  await withConnection(async (conn) => {
    if (fullName || email) {
      await conn.execute(
        `UPDATE users SET full_name = COALESCE(:fn, full_name), email = COALESCE(:em, email) WHERE user_id = :id`,
        { fn: fullName || null, em: email || null, id: req.params.id }
      );
    }
    if (studentCode || batch || department) {
      await conn.execute(
        `UPDATE students SET student_code = COALESCE(:code, student_code), batch = COALESCE(:batch, batch),
                department = COALESCE(:dept, department) WHERE student_id = :id`,
        { code: studentCode || null, batch: batch || null, dept: department || null, id: req.params.id }
      );
    }
    if (teacherCode || department || designation) {
      await conn.execute(
        `UPDATE teachers SET teacher_code = COALESCE(:code, teacher_code), department = COALESCE(:dept, department),
                designation = COALESCE(:desig, designation) WHERE teacher_id = :id`,
        { code: teacherCode || null, dept: department || null, desig: designation || null, id: req.params.id }
      );
    }
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Profile Updated',
      action: `Edited user #${req.params.id}`, entityType: 'user', entityId: Number(req.params.id),
    });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'User updated.' });
}, 'Failed to update user.'));

router.get('/api/admin/teachers/:id/courses', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT c.course_id, c.course_code, c.course_name, c.department,
              CASE WHEN tc.teacher_id IS NULL THEN 0 ELSE 1 END AS assigned
         FROM courses c
         LEFT JOIN teacher_courses tc ON tc.course_id = c.course_id AND tc.teacher_id = :id
        WHERE c.is_deleted = 0
        ORDER BY c.course_name`,
      { id: req.params.id }
    )
  );
  sendJson(res, 200, { courses: rows.rows.map((r) => ({
    id: r.COURSE_ID, code: r.COURSE_CODE, name: r.COURSE_NAME, department: r.DEPARTMENT, assigned: !!r.ASSIGNED,
  })) });
}, 'Failed to load teacher courses.'));

router.post('/api/admin/teachers/:id/courses', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { courseId } = await readJsonBody(req);
  if (!courseId) return sendError(res, 400, 'courseId is required.');

  await withConnection(async (conn) => {
    const dupe = await conn.execute(
      `SELECT 1 FROM teacher_courses WHERE teacher_id = :tid AND course_id = :cid`,
      { tid: req.params.id, cid: courseId }
    );
    if (dupe.rows.length === 0) {
      await conn.execute(
        `INSERT INTO teacher_courses (teacher_id, course_id) VALUES (:tid, :cid)`,
        { tid: req.params.id, cid: courseId }
      );
      await logActivity(conn, {
        actorUserId: req.user.id, activityType: 'Course Assigned',
        action: `Assigned course #${courseId} to teacher #${req.params.id}`,
        entityType: 'course', entityId: Number(courseId),
      });
    }
    await conn.commit();
  });

  sendJson(res, 201, { message: 'Course assigned.' });
}, 'Failed to assign course.'));

router.del('/api/admin/teachers/:id/courses/:courseId', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  await withConnection(async (conn) => {
    await conn.execute(
      `DELETE FROM teacher_courses WHERE teacher_id = :tid AND course_id = :cid`,
      { tid: req.params.id, cid: req.params.courseId }
    );
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Course Unassigned',
      action: `Unassigned course #${req.params.courseId} from teacher #${req.params.id}`,
      entityType: 'course', entityId: Number(req.params.courseId),
    });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Course unassigned.' });
}, 'Failed to unassign course.'));

router.get('/api/admin/bookings', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { status, teacher, course, date } = req.query;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT b.booking_id, b.token, b.status, b.booking_type,
              su.full_name AS student_name, tu.full_name AS teacher_name,
              r.room_number, c.course_name, s.start_time, s.end_time, r.session_date
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN users su ON su.user_id = b.student_id
         JOIN teachers t ON t.teacher_id = r.teacher_id
         JOIN users tu ON tu.user_id = t.teacher_id
        WHERE (:status IS NULL OR b.status = :status)
          AND (:teacher IS NULL OR t.teacher_id = :teacher)
          AND (:course IS NULL OR c.course_id = :course)
          AND (:dt IS NULL OR r.session_date = TO_DATE(:dt, 'YYYY-MM-DD'))
        ORDER BY r.session_date DESC, s.start_time DESC`,
      { status: status || null, teacher: teacher || null, course: course || null, dt: date || null }
    )
  );
  sendJson(res, 200, { bookings: rows.rows.map((r) => ({
    id: r.BOOKING_ID, token: r.TOKEN, status: r.STATUS, type: r.BOOKING_TYPE,
    studentName: r.STUDENT_NAME, teacherName: r.TEACHER_NAME, roomNumber: r.ROOM_NUMBER,
    courseName: r.COURSE_NAME, date: fmtDate(r.SESSION_DATE), startTime: fmtTime(r.START_TIME), endTime: fmtTime(r.END_TIME),
  })) });
}, 'Failed to load bookings.'));

router.get('/api/admin/analytics/summary', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const summary = await withConnection(async (conn) => {
    const totals = await conn.execute(`
      SELECT
        (SELECT COUNT(*) FROM students) AS students,
        (SELECT COUNT(*) FROM teachers) AS teachers,
        (SELECT COUNT(*) FROM rooms WHERE status='active') AS activeRooms,
        (SELECT COUNT(*) FROM courses WHERE is_deleted=0) AS courses,
        (SELECT COUNT(*) FROM bookings) AS bookings,
        (SELECT COUNT(*) FROM bookings WHERE status='confirmed') AS confirmedBookings
      FROM dual`);
    const byStatus = await conn.execute(`SELECT status, COUNT(*) AS cnt FROM bookings GROUP BY status`);
    const topRooms = await conn.execute(`
      SELECT r.room_number, COUNT(b.booking_id) AS cnt FROM rooms r
        LEFT JOIN slots s ON s.room_id = r.room_id
        LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
       GROUP BY r.room_number ORDER BY cnt DESC`);
    return {
      totals: totals.rows[0],
      byStatus: byStatus.rows.map((r) => ({ status: r.STATUS, count: r.CNT })),
      topRooms: topRooms.rows.slice(0, 10).map((r) => ({ room: r.ROOM_NUMBER, bookings: r.CNT })),
    };
  });
  sendJson(res, 200, summary);
}, 'Failed to load analytics.'));

router.get('/api/admin/analytics/teacher-ratings', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const result = await withConnection(async (conn) => {
    const rows = await conn.execute(
      `SELECT t.teacher_id, u.full_name AS teacher, t.department, COUNT(f.feedback_id) AS ratings,
              ROUND(AVG(f.rating), 2) AS avg_rating
         FROM teachers t JOIN users u ON u.user_id = t.teacher_id
         LEFT JOIN feedback f ON f.teacher_id = t.teacher_id
        GROUP BY t.teacher_id, u.full_name, t.department
        ORDER BY avg_rating DESC NULLS LAST, u.full_name`
    );
    const feedback = await conn.execute(
      `SELECT f.teacher_id, f.rating, f.feedback_comment, f.created_at,
              u.full_name AS student_name
         FROM feedback f
         JOIN students st ON st.student_id = f.student_id
         JOIN users u ON u.user_id = st.student_id
        ORDER BY f.created_at DESC`
    );
    const comments = new Map();
    for (const r of feedback.rows) {
      if (!comments.has(r.TEACHER_ID)) comments.set(r.TEACHER_ID, []);
      comments.get(r.TEACHER_ID).push({
        rating: r.RATING, comment: r.FEEDBACK_COMMENT,
        studentName: r.STUDENT_NAME, createdAt: r.CREATED_AT,
      });
    }
    return {
      teachers: rows.rows.map((r) => ({
        id: r.TEACHER_ID, name: r.TEACHER, department: r.DEPARTMENT,
        ratings: r.RATINGS, average: r.AVG_RATING,
      })),
      comments: Object.fromEntries(comments),
    };
  });
  sendJson(res, 200, result);
}, 'Failed to load teacher ratings.'));

router.get('/api/admin/feedback', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT f.feedback_id, st.student_code, su.full_name AS student_name,
              tu.full_name AS teacher_name, f.rating, f.feedback_comment, f.created_at, su.status
         FROM feedback f
         JOIN students st ON st.student_id = f.student_id
         JOIN users su ON su.user_id = st.student_id
         JOIN teachers t ON t.teacher_id = f.teacher_id
         JOIN users tu ON tu.user_id = t.teacher_id
        ORDER BY f.created_at DESC`
    )
  );
  sendJson(res, 200, { feedback: rows.rows.map((r) => ({
    id: r.FEEDBACK_ID, studentId: r.STUDENT_CODE, studentName: r.STUDENT_NAME, teacherName: r.TEACHER_NAME,
    rating: r.RATING, comment: r.FEEDBACK_COMMENT, createdAt: r.CREATED_AT, status: r.STATUS,
  })) });
}, 'Failed to load feedback.'));

router.del('/api/admin/feedback/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT feedback_id FROM feedback WHERE feedback_id = :id`,
      { id: req.params.id }
    );
    if (result.rows.length === 0) throw httpError(404, 'Feedback not found.');
    await conn.execute(`DELETE FROM feedback WHERE feedback_id = :id`, { id: req.params.id });
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Feedback Deleted',
      action: `Deleted feedback #${req.params.id}`, entityType: 'feedback', entityId: Number(req.params.id),
    });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Feedback deleted.' });
}, 'Failed to delete feedback.'));

router.get('/api/admin/activity-log', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT * FROM (
         SELECT al.log_id, al.activity_type, al.action, al.entity_type, al.created_at,
                u.user_id AS actor_id, u.full_name AS actor_name, u.role AS actor_role
           FROM activity_log al LEFT JOIN users u ON u.user_id = al.actor_user_id
          ORDER BY al.created_at DESC
       ) WHERE ROWNUM <= 200`
    )
  );
  sendJson(res, 200, { entries: rows.rows.map((r) => ({
    id: r.LOG_ID,
    activityType: r.ACTIVITY_TYPE || r.ENTITY_TYPE || 'Activity',
    description: r.ACTION,
    entityType: r.ENTITY_TYPE,
    createdAt: r.CREATED_AT,
    userId: r.ACTOR_ID,
    userName: r.ACTOR_NAME || 'System',
    role: r.ACTOR_ROLE,
  })) });
}, 'Failed to load activity log.'));

const REPORT_QUERIES = {
  'room-usage': `SELECT r.room_number, c.course_name, r.session_date, COUNT(b.booking_id) AS bookings
                   FROM rooms r JOIN courses c ON c.course_id = r.course_id
                   LEFT JOIN slots s ON s.room_id = r.room_id
                   LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
                  GROUP BY r.room_number, c.course_name, r.session_date ORDER BY r.session_date`,
  'teacher-activity': `SELECT u.full_name AS teacher, COUNT(DISTINCT r.room_id) AS rooms, COUNT(b.booking_id) AS bookings
                          FROM teachers t JOIN users u ON u.user_id = t.teacher_id
                          LEFT JOIN rooms r ON r.teacher_id = t.teacher_id
                          LEFT JOIN slots s ON s.room_id = r.room_id
                          LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
                         GROUP BY u.full_name`,
  'student-history': `SELECT u.full_name AS student, b.token, b.status, b.topic, r.session_date
                         FROM bookings b JOIN users u ON u.user_id = b.student_id
                         JOIN slots s ON s.slot_id = b.slot_id JOIN rooms r ON r.room_id = s.room_id
                        ORDER BY r.session_date DESC`,
  'course-wise': `SELECT c.course_name, COUNT(b.booking_id) AS bookings
                     FROM courses c LEFT JOIN rooms r ON r.course_id = c.course_id
                     LEFT JOIN slots s ON s.room_id = r.room_id
                     LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
                    GROUP BY c.course_name`,
  'daily': `SELECT r.session_date, COUNT(b.booking_id) AS bookings
              FROM rooms r LEFT JOIN slots s ON s.room_id = r.room_id
              LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
             GROUP BY r.session_date ORDER BY r.session_date`,
  'monthly': `SELECT TO_CHAR(r.session_date, 'YYYY-MM') AS month, COUNT(b.booking_id) AS bookings
                FROM rooms r LEFT JOIN slots s ON s.room_id = r.room_id
                LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
               GROUP BY TO_CHAR(r.session_date, 'YYYY-MM') ORDER BY month`,
};

function csvEscape(value) {
  const str = value === null || value === undefined ? '' : String(value);
  return `"${str.replace(/"/g, '""')}"`;
}

router.get('/api/admin/reports/:type/export', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const sql = REPORT_QUERIES[req.params.type];
  if (!sql) return sendError(res, 400, 'Unknown report type.');

  const result = await withConnection((conn) => conn.execute(sql));
  const columns = result.metaData.map((c) => c.name);
  const lines = [columns.join(',')];
  for (const row of result.rows) {
    lines.push(columns.map((col) => csvEscape(row[col])).join(','));
  }

  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${req.params.type}-report.csv"`,
  });
  res.end(lines.join('\n'));
}, 'Failed to export report.'));
