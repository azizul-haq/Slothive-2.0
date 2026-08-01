// Lightweight directory lookups for the searchable dropdowns used across the
// app (rating a teacher, selecting a student, etc.). Any authenticated user
// can use them; they only return the fields needed to render a picker.
const router = require('../router');
const { withConnection } = require('../db/pool');
const { sendJson, handle } = require('../lib/http');
const { requireAuth } = require('../middleware/requireRole');

router.get('/api/teachers', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const q = (req.query.q || '').trim();

  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT u.user_id, u.full_name, t.teacher_code, t.department
         FROM teachers t JOIN users u ON u.user_id = t.teacher_id
        WHERE u.status = 'active'
          AND (:q IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:q)||'%'
                          OR LOWER(t.teacher_code) LIKE '%'||LOWER(:q)||'%'
                          OR LOWER(t.department) LIKE '%'||LOWER(:q)||'%')
        ORDER BY u.full_name`,
      { q: q || null }
    )
  );

  sendJson(res, 200, {
    teachers: rows.rows.map((r) => ({
      id: r.USER_ID, name: r.FULL_NAME, teacherCode: r.TEACHER_CODE, department: r.DEPARTMENT,
    })),
  });
}, 'Failed to load teachers.'));

router.get('/api/students', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const q = (req.query.q || '').trim();

  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT u.user_id, u.full_name, s.student_code, s.department, s.batch
         FROM students s JOIN users u ON u.user_id = s.student_id
        WHERE u.status = 'active'
          AND (:q IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:q)||'%'
                          OR LOWER(s.student_code) LIKE '%'||LOWER(:q)||'%')
        ORDER BY u.full_name`,
      { q: q || null }
    )
  );

  sendJson(res, 200, {
    students: rows.rows.map((r) => ({
      id: r.USER_ID, name: r.FULL_NAME, studentCode: r.STUDENT_CODE, department: r.DEPARTMENT, batch: r.BATCH,
    })),
  });
}, 'Failed to load students.'));
