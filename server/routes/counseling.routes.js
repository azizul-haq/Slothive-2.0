const oracledb = require('oracledb');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireRole, requireAuth } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');

// The note column is a CLOB; node-oracledb needs this converter to read it.
const fetchNote = (meta) => (meta.dbType === oracledb.DB_TYPE_CLOB ? { converter: (v) => v.getData() } : undefined);

router.get('/api/students/search', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;
  const q = (req.query.q || '').trim();
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT * FROM (
         SELECT u.user_id, u.full_name, s.student_code FROM users u JOIN students s ON s.student_id = u.user_id
          WHERE u.status = 'active'
            AND (:q IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:q)||'%' OR LOWER(s.student_code) LIKE '%'||LOWER(:q)||'%')
          ORDER BY u.full_name
       ) WHERE ROWNUM <= 20`,
      { q: q || null }
    )
  );
  sendJson(res, 200, { students: rows.rows.map((r) => ({ id: r.USER_ID, name: r.FULL_NAME, code: r.STUDENT_CODE })) });
}, 'Failed to search students.'));

router.post('/api/counseling/threads', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { studentId, title } = await readJsonBody(req);
  if (!studentId || !title) return sendError(res, 400, 'studentId and title are required.');

  const threadId = await withConnection(async (conn) => {
    const insert = await conn.execute(
      `INSERT INTO counseling_threads (student_id, teacher_id, title) VALUES (:sid, :tid, :title)
       RETURNING thread_id INTO :outId`,
      { sid: studentId, tid: req.user.id, title, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
    );
    await conn.commit();
    return insert.outBinds.outId[0];
  });
  sendJson(res, 201, { threadId });
}, 'Failed to create thread.'));

router.get('/api/counseling/threads', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { studentId } = req.query;
  const rows = await withConnection((conn) => {
    if (req.user.role === 'teacher') {
      return conn.execute(
        `SELECT th.thread_id, th.title, th.created_at, u.full_name AS student_name, th.student_id
           FROM counseling_threads th JOIN users u ON u.user_id = th.student_id
          WHERE th.teacher_id = :tid AND (:sid IS NULL OR th.student_id = :sid)
          ORDER BY th.created_at DESC`,
        { tid: req.user.id, sid: studentId || null }
      );
    }
    const targetId = req.user.role === 'student' ? req.user.id : studentId;
    return conn.execute(
      `SELECT th.thread_id, th.title, th.created_at, u.full_name AS teacher_name, th.teacher_id
         FROM counseling_threads th JOIN users u ON u.user_id = th.teacher_id
        WHERE th.student_id = :sid ORDER BY th.created_at DESC`,
      { sid: targetId }
    );
  });
  sendJson(res, 200, { threads: rows.rows.map((r) => ({
    id: r.THREAD_ID, title: r.TITLE, createdAt: r.CREATED_AT,
    studentName: r.STUDENT_NAME, teacherName: r.TEACHER_NAME,
  })) });
}, 'Failed to load threads.'));

// A thread is auto-created per teacher+student pair so teachers never manage
// threads directly; every session they log for a student just accumulates.
router.post('/api/counseling/sessions', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { studentId, title, topicCategory, note, date, time, followUpNeeded } = await readJsonBody(req);
  if (!studentId || !topicCategory || !date || !time) {
    return sendError(res, 400, 'studentId, topicCategory, date and time are required.');
  }

  const sessionId = await withConnection(async (conn) => {
    const thread = await conn.execute(
      `SELECT thread_id FROM (
         SELECT thread_id FROM counseling_threads WHERE teacher_id = :tid AND student_id = :sid
          ORDER BY created_at ASC
       ) WHERE ROWNUM <= 1`,
      { tid: req.user.id, sid: studentId }
    );

    let threadId = thread.rows[0]?.THREAD_ID;
    if (!threadId) {
      const threadInsert = await conn.execute(
        `INSERT INTO counseling_threads (student_id, teacher_id, title) VALUES (:sid, :tid, :title)
         RETURNING thread_id INTO :outId`,
        {
          sid: studentId, tid: req.user.id, title: title || 'Counseling',
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      threadId = threadInsert.outBinds.outId[0];
    }

    const insert = await conn.execute(
      `INSERT INTO counseling_sessions (thread_id, title, topic_category, note, session_date, session_time, follow_up_needed)
       VALUES (:tid, :title, :cat, :note, TO_DATE(:dt,'YYYY-MM-DD'), :tm, :follow)
       RETURNING session_id INTO :outId`,
      {
        tid: threadId, title: title || topicCategory, cat: topicCategory, note: note || null, dt: date, tm: time,
        follow: followUpNeeded ? 1 : 0, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const newSessionId = insert.outBinds.outId[0];

    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Counselling Session Created',
      action: `Logged a counseling session with student #${studentId}`,
      entityType: 'counseling_session', entityId: newSessionId,
    });
    await conn.commit();
    return newSessionId;
  });

  sendJson(res, 201, { sessionId });
}, 'Failed to log session.'));

// Teachers pass ?studentId= to see every session they've logged with that
// student (across all their threads). threadId is supported for any viewer.
router.get('/api/counseling/sessions', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { threadId, studentId } = req.query;
  if (!threadId && !studentId) return sendError(res, 400, 'threadId or studentId query param is required.');

  const SELECT = `
    SELECT cs.session_id, cs.title, cs.topic_category, cs.note, cs.session_date, cs.session_time,
           cs.status, cs.follow_up_needed, th.student_id, u.full_name AS student_name, s.student_code
      FROM counseling_sessions cs
      JOIN counseling_threads th ON th.thread_id = cs.thread_id
      JOIN users u ON u.user_id = th.student_id
      JOIN students s ON s.student_id = th.student_id`;

  const rows = await withConnection((conn) => {
    if (studentId) {
      return conn.execute(
        `${SELECT} WHERE th.student_id = :sid AND th.teacher_id = :tid ORDER BY cs.session_date DESC, cs.session_time DESC`,
        { sid: studentId, tid: req.user.id },
        { fetchTypeHandler: fetchNote }
      );
    }
    return conn.execute(
      `${SELECT} WHERE cs.thread_id = :id ORDER BY cs.session_date DESC, cs.session_time DESC`,
      { id: threadId },
      { fetchTypeHandler: fetchNote }
    );
  });

  sendJson(res, 200, { sessions: rows.rows.map((r) => ({
    id: r.SESSION_ID, title: r.TITLE, topicCategory: r.TOPIC_CATEGORY, note: r.NOTE,
    date: fmtDate(r.SESSION_DATE), time: fmtTime(r.SESSION_TIME), status: r.STATUS, followUpNeeded: !!r.FOLLOW_UP_NEEDED,
    studentId: r.STUDENT_ID, studentName: r.STUDENT_NAME, studentCode: r.STUDENT_CODE,
  })) });
}, 'Failed to load sessions.'));
