const oracledb = require('oracledb');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireAuth, requireRole } = require('../middleware/requireRole');
const { bookingToken } = require('../lib/token');
const { logActivity } = require('../lib/activityLog');
const { notifyUser, notifyAdmins } = require('../lib/notify');

const MAX_GROUP_SIZE = 5;

router.post('/api/bookings', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const { slotId, type, topic, members } = await readJsonBody(req);

  if (!slotId || !type || !topic) return sendError(res, 400, 'slotId, type and topic are required.');
  if (!['individual', 'group'].includes(type)) return sendError(res, 400, 'type must be individual or group.');
  const memberList = Array.isArray(members) ? members : [];
  if (type === 'group' && memberList.length + 1 > MAX_GROUP_SIZE) {
    return sendError(res, 400, `Group bookings are capped at ${MAX_GROUP_SIZE} students including the leader.`);
  }

  const booking = await withConnection(async (conn) => {
    // Lock the slot row so two students can't book it simultaneously.
    const slotResult = await conn.execute(
      `SELECT s.slot_id, s.status, r.course_id, r.teacher_id, c.course_name
         FROM slots s JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE s.slot_id = :slotId FOR UPDATE`,
      { slotId }
    );
    if (slotResult.rows.length === 0) throw httpError(404, 'Slot not found.');
    const slot = slotResult.rows[0];
    if (slot.STATUS !== 'open') throw httpError(409, 'This slot is no longer available.');

    const dupe = await conn.execute(
      `SELECT b.booking_id FROM bookings b
         JOIN slots s2 ON s2.slot_id = b.slot_id JOIN rooms r2 ON r2.room_id = s2.room_id
        WHERE b.student_id = :studentId AND r2.course_id = :courseId AND b.status = 'confirmed'`,
      { studentId: req.user.id, courseId: slot.COURSE_ID }
    );
    if (dupe.rows.length > 0) throw httpError(409, 'You already have an active booking for this course.');

    // Retry on the rare token collision (unique constraint).
    let token = bookingToken();
    let bookingId;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const insert = await conn.execute(
          `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token)
           VALUES (:slotId, :studentId, :type, :topic, :token)
           RETURNING booking_id INTO :outId`,
          {
            slotId, studentId: req.user.id, type, topic, token,
            outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          }
        );
        bookingId = insert.outBinds.outId[0];
        break;
      } catch (err) {
        if (err.errorNum === 1 && attempt < 4) { token = bookingToken(); continue; }
        throw err;
      }
    }

    await conn.execute(`UPDATE slots SET status = 'booked' WHERE slot_id = :slotId`, { slotId });

    for (const m of memberList) {
      if (!m.code || !m.name) continue;
      await conn.execute(
        `INSERT INTO booking_members (booking_id, student_code, student_name) VALUES (:bid, :code, :name)`,
        { bid: bookingId, code: m.code, name: m.name }
      );
    }

    await conn.execute(
      `INSERT INTO notifications (user_id, type, message) VALUES (:userId, 'booking_confirmed', :msg)`,
      { userId: req.user.id, msg: `Your booking (${token}) is confirmed.` }
    );

    const student = await conn.execute(`SELECT full_name FROM users WHERE user_id = :id`, { id: req.user.id });
    const studentName = student.rows[0].FULL_NAME;
    await notifyUser(conn, slot.TEACHER_ID, 'new_booking', `New booking (${token}) — ${slot.COURSE_NAME}.`);
    await notifyAdmins(conn, 'new_booking', `New booking (${token}) by ${studentName} — ${slot.COURSE_NAME}.`);

    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Slot Booked',
      action: `Booked slot #${slotId} — token ${token}`, entityType: 'booking', entityId: bookingId,
    });
    await conn.commit();
    return { id: bookingId, token };
  });

  sendJson(res, 201, booking);
}, 'Booking failed.'));

router.get('/api/bookings/mine', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT b.booking_id, b.booking_type, b.topic, b.token, b.status, b.created_at,
              s.start_time, s.end_time, r.session_date, r.room_number,
              c.course_name, c.course_code, r.teacher_id, u.full_name AS teacher_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN teachers t ON t.teacher_id = r.teacher_id
         JOIN users u ON u.user_id = t.teacher_id
        WHERE b.student_id = :id
        ORDER BY r.session_date DESC, s.start_time DESC`,
      { id: req.user.id }
    )
  );
  sendJson(res, 200, { bookings: rows.rows.map((r) => ({
    id: r.BOOKING_ID, type: r.BOOKING_TYPE, topic: r.TOPIC, token: r.TOKEN, status: r.STATUS,
    date: fmtDate(r.SESSION_DATE), startTime: fmtTime(r.START_TIME), endTime: fmtTime(r.END_TIME), roomNumber: r.ROOM_NUMBER,
    courseName: r.COURSE_NAME, courseCode: r.COURSE_CODE, teacherId: r.TEACHER_ID, teacherName: r.TEACHER_NAME,
  })) });
}, 'Failed to load bookings.'));

router.get('/api/bookings/token/:token', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const result = await withConnection((conn) =>
    conn.execute(
      `SELECT b.booking_id, b.student_id, b.booking_type, b.topic, b.token, b.status,
              s.start_time, s.end_time, r.session_date, r.room_number, r.teacher_id,
              c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.token = :token`,
      { token: req.params.token }
    )
  );
  if (result.rows.length === 0) return sendError(res, 404, 'Booking not found.');

  const b = result.rows[0];
  const isOwner = req.user.role === 'student' && req.user.id === b.STUDENT_ID;
  const isOwningTeacher = req.user.role === 'teacher' && req.user.id === b.TEACHER_ID;
  if (!isOwner && !isOwningTeacher && req.user.role !== 'admin') return sendError(res, 403, 'Forbidden.');

  sendJson(res, 200, {
    booking: {
      id: b.BOOKING_ID, type: b.BOOKING_TYPE, topic: b.TOPIC, token: b.TOKEN, status: b.STATUS,
      date: fmtDate(b.SESSION_DATE), startTime: fmtTime(b.START_TIME), endTime: fmtTime(b.END_TIME), roomNumber: b.ROOM_NUMBER,
      courseName: b.COURSE_NAME,
    },
  });
}, 'Failed to load booking.'));

router.patch('/api/bookings/:id/cancel', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT b.student_id, b.slot_id, b.status, b.token,
              r.teacher_id, c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.booking_id = :id`,
      { id: req.params.id }
    );
    if (result.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = result.rows[0];

    const isOwner = req.user.role === 'student' && b.STUDENT_ID === req.user.id;
    const isAdmin = req.user.role === 'admin';
    if (!isOwner && !isAdmin) throw httpError(403, 'Forbidden.');
    if (b.STATUS !== 'confirmed') throw httpError(409, 'Only confirmed bookings can be cancelled.');

    const slot = await conn.execute(
      `SELECT s.start_time, r.session_date FROM slots s JOIN rooms r ON r.room_id = s.room_id WHERE s.slot_id = :slotId`,
      { slotId: b.SLOT_ID }
    );
    if (slot.rows.length > 0) {
      const s = slot.rows[0];
      const sessionDateTime = new Date(fmtDate(s.SESSION_DATE) + 'T' + s.START_TIME + ':00');
      if (new Date() >= sessionDateTime) throw httpError(409, 'Cannot cancel a booking after its start time.');
    }

    await conn.execute(`UPDATE bookings SET status = 'cancelled' WHERE booking_id = :id`, { id: req.params.id });
    await conn.execute(`UPDATE slots SET status = 'open' WHERE slot_id = :slotId`, { slotId: b.SLOT_ID });
    await notifyUser(conn, b.TEACHER_ID, 'booking_cancelled', `Booking (${b.TOKEN}) — ${b.COURSE_NAME} was cancelled.`);
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Booking Cancelled',
      action: `Cancelled booking #${req.params.id}`, entityType: 'booking', entityId: Number(req.params.id),
    });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Booking cancelled.' });
}, 'Failed to cancel booking.'));

router.patch('/api/bookings/:id/complete', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT r.teacher_id, b.status FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id JOIN rooms r ON r.room_id = s.room_id
        WHERE b.booking_id = :id`,
      { id: req.params.id }
    );
    if (result.rows.length === 0) throw httpError(404, 'Booking not found.');
    if (result.rows[0].TEACHER_ID !== req.user.id) throw httpError(403, 'Forbidden.');

    await conn.execute(`UPDATE bookings SET status = 'completed' WHERE booking_id = :id`, { id: req.params.id });
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Presentation Completed',
      action: `Marked booking #${req.params.id} complete`, entityType: 'booking', entityId: Number(req.params.id),
    });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Booking marked complete.' });
}, 'Failed to complete booking.'));

router.get('/api/teacher/bookings', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const status = req.query.status;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT b.booking_id, b.booking_type, b.topic, b.token, b.status,
              s.start_time, s.end_time, r.session_date, r.room_number, r.room_id, c.course_name, u.full_name AS student_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN users u ON u.user_id = b.student_id
        WHERE r.teacher_id = :id AND (:status IS NULL OR b.status = :status)
        ORDER BY r.session_date DESC, s.start_time DESC`,
      { id: req.user.id, status: status || null }
    )
  );
  sendJson(res, 200, { bookings: rows.rows.map((r) => ({
    id: r.BOOKING_ID, type: r.BOOKING_TYPE, topic: r.TOPIC, token: r.TOKEN, status: r.STATUS,
    date: fmtDate(r.SESSION_DATE), startTime: fmtTime(r.START_TIME), endTime: fmtTime(r.END_TIME), roomId: r.ROOM_ID, roomNumber: r.ROOM_NUMBER,
    courseName: r.COURSE_NAME, studentName: r.STUDENT_NAME,
  })) });
}, 'Failed to load bookings.'));
