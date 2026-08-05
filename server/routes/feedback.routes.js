const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle } = require('../lib/http');
const { requireRole, requireAuth } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');
const { notifyUser } = require('../lib/notify');

router.post('/api/feedback', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const { teacherId, rating, comment } = await readJsonBody(req);
  if (!teacherId || !rating) return sendError(res, 400, 'teacherId and rating are required.');
  if (rating < 1 || rating > 5) return sendError(res, 400, 'rating must be between 1 and 5.');

  await withConnection(async (conn) => {
    // Only allow rating a teacher the student actually booked a session with.
    const related = await conn.execute(
      `SELECT COUNT(*) AS cnt FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id JOIN rooms r ON r.room_id = s.room_id
        WHERE b.student_id = :sid AND r.teacher_id = :tid AND b.status IN ('confirmed', 'completed')`,
      { sid: req.user.id, tid: teacherId }
    );
    if (related.rows[0].CNT === 0) {
      throw httpError(403, 'You can only rate a teacher you have booked a session with.');
    }

    await conn.execute(
      `INSERT INTO feedback (student_id, teacher_id, rating, feedback_comment) VALUES (:sid, :tid, :rating, :feedback_comment)`,
      { sid: req.user.id, tid: teacherId, rating, feedback_comment: comment || null }
    );
    const student = await conn.execute(`SELECT full_name FROM users WHERE user_id = :id`, { id: req.user.id });
    await notifyUser(conn, teacherId, 'new_feedback', `You received ${rating}★ feedback from ${student.rows[0].FULL_NAME}.`);
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Feedback Submitted',
      action: `Submitted feedback for teacher #${teacherId}`, entityType: 'feedback', entityId: Number(teacherId),
    });
    await conn.commit();
  });

  sendJson(res, 201, { message: 'Feedback submitted.' });
}, 'Failed to submit feedback.'));

router.get('/api/feedback/teacher/:teacherId', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT rating, feedback_comment, created_at FROM feedback WHERE teacher_id = :id ORDER BY created_at DESC`,
      { id: req.params.teacherId }
    )
  );

  const ratings = rows.rows.map((r) => r.RATING);
  const avg = ratings.length ? (ratings.reduce((a, b) => a + b, 0) / ratings.length) : null;
  sendJson(res, 200, {
    average: avg,
    count: ratings.length,
    feedback: rows.rows.map((r) => ({ rating: r.RATING, comment: r.FEEDBACK_COMMENT, createdAt: r.CREATED_AT })),
  });
}, 'Failed to load feedback.'));
