const oracledb = require('oracledb');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireAuth, requireRole } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');

// Slot generation must match the client-side preview in create-room.html.
function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function toHHMM(mins) {
  const h = String(Math.floor(mins / 60)).padStart(2, '0');
  const m = String(mins % 60).padStart(2, '0');
  return `${h}:${m}`;
}

function generateSlots(startTime, endTime, durationMin) {
  const start = toMinutes(startTime);
  const end = toMinutes(endTime);
  const slots = [];
  let t = start;
  while (t + durationMin <= end) {
    slots.push({ start: toHHMM(t), end: toHHMM(t + durationMin) });
    t += durationMin;
  }
  return slots;
}

router.get('/api/rooms', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { course, teacher, department, room } = req.query;

  const rooms = await withConnection(async (conn) => {
    let sql = `
      SELECT r.room_id, r.room_number, r.session_date, r.start_time, r.end_time, r.slot_duration_min, r.status,
             c.course_id, c.course_name, c.course_code, c.department,
             t.teacher_id, u.full_name AS teacher_name
        FROM rooms r
        JOIN courses c ON c.course_id = r.course_id
        JOIN teachers t ON t.teacher_id = r.teacher_id
        JOIN users u ON u.user_id = t.teacher_id
       WHERE r.status = 'active'`;
    const binds = {};
    if (req.user.role === 'teacher') { sql += ` AND r.teacher_id = :myId`; binds.myId = req.user.id; }
    if (course) { sql += ` AND c.course_id = :course`; binds.course = course; }
    if (teacher) { sql += ` AND t.teacher_id = :teacher`; binds.teacher = teacher; }
    if (department) { sql += ` AND c.department = :dept`; binds.dept = department; }
    if (room) { sql += ` AND LOWER(r.room_number) LIKE '%' || LOWER(:room) || '%'`; binds.room = room; }
    sql += ` ORDER BY r.session_date, r.start_time`;

    const result = await conn.execute(sql, binds);

    const roomIds = result.rows.map((r) => r.ROOM_ID);
    const slotsByRoom = {};
    if (roomIds.length > 0) {
      const placeholders = roomIds.map((_, i) => `:id${i}`).join(',');
      const slotBinds = {};
      roomIds.forEach((id, i) => { slotBinds[`id${i}`] = id; });
      const slotResult = await conn.execute(
        `SELECT slot_id, room_id, start_time, end_time, status FROM slots WHERE room_id IN (${placeholders}) ORDER BY start_time`,
        slotBinds
      );
      for (const s of slotResult.rows) {
        (slotsByRoom[s.ROOM_ID] ||= []).push({ id: s.SLOT_ID, start: fmtTime(s.START_TIME), end: fmtTime(s.END_TIME), status: s.STATUS });
      }
    }

    return result.rows.map((r) => ({
      id: r.ROOM_ID, roomNumber: r.ROOM_NUMBER, date: fmtDate(r.SESSION_DATE), startTime: fmtTime(r.START_TIME), endTime: fmtTime(r.END_TIME),
      slotDurationMin: r.SLOT_DURATION_MIN, status: r.STATUS,
      course: { id: r.COURSE_ID, name: r.COURSE_NAME, code: r.COURSE_CODE, department: r.DEPARTMENT },
      teacher: { id: r.TEACHER_ID, name: r.TEACHER_NAME },
      slots: slotsByRoom[r.ROOM_ID] || [],
    }));
  });

  sendJson(res, 200, { rooms });
}, 'Failed to load rooms.'));

router.get('/api/rooms/:id/conflict-check', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { date, start, end, room } = req.query;
  if (!date || !start || !end) return sendError(res, 400, 'date, start and end query params are required.');
  const excludeId = req.params.id === 'new' ? -1 : Number(req.params.id);

  const details = await withConnection(async (conn) => {
    const myOverlap = await conn.execute(
      `SELECT room_id, room_number, start_time, end_time FROM rooms
        WHERE teacher_id = :teacherId AND status = 'active' AND session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND room_id != :excludeId
          AND start_time < :en AND end_time > :st`,
      { teacherId: req.user.id, dt: date, st: start, en: end, excludeId }
    );
    const out = myOverlap.rows.map((c) => `Room ${c.ROOM_NUMBER} (${fmtTime(c.START_TIME)}–${fmtTime(c.END_TIME)}) overlaps your schedule.`);

    if (room) {
      const sameRoom = await conn.execute(
        `SELECT room_id, teacher_id, start_time, end_time FROM rooms
          WHERE LOWER(room_number) = LOWER(:rn) AND status = 'active'
            AND session_date = TO_DATE(:dt, 'YYYY-MM-DD')
            AND room_id != :excludeId
            AND start_time < :en AND end_time > :st`,
        { rn: room, dt: date, st: start, en: end, excludeId }
      );
      for (const c of sameRoom.rows) {
        out.push(c.TEACHER_ID === req.user.id
          ? `Room ${room} (${fmtTime(c.START_TIME)}–${fmtTime(c.END_TIME)}) overlaps your schedule.`
          : `Room ${room} is already scheduled for ${fmtTime(c.START_TIME)}–${fmtTime(c.END_TIME)} on this date.`);
      }
    }
    return out;
  });

  sendJson(res, 200, { conflict: details.length > 0, details });
}, 'Failed to check conflicts.'));

router.post('/api/rooms', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { roomNumber, courseId, date, slotDurationMin, startTime, endTime } = await readJsonBody(req);

  if (!roomNumber || !courseId || !date || !slotDurationMin || !startTime || !endTime) {
    return sendError(res, 400, 'roomNumber, courseId, date, slotDurationMin, startTime and endTime are required.');
  }
  if (Number(slotDurationMin) < 10) return sendError(res, 400, 'Slot duration must be at least 10 minutes.');

  const slots = generateSlots(startTime, endTime, Number(slotDurationMin));
  if (slots.length === 0) return sendError(res, 400, 'Time window is too short to fit even one slot at this duration.');

  const roomId = await withConnection(async (conn) => {
    const conflict = await conn.execute(
      `SELECT room_id FROM rooms
        WHERE teacher_id = :teacherId AND status = 'active' AND session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND start_time < :en AND end_time > :st`,
      { teacherId: req.user.id, dt: date, st: startTime, en: endTime }
    );
    if (conflict.rows.length > 0) {
      throw httpError(409, 'You already have a room scheduled in an overlapping time window on this date.');
    }

    const sameRoomConflict = await conn.execute(
      `SELECT room_id FROM rooms
        WHERE LOWER(room_number) = LOWER(:rn) AND status = 'active'
          AND session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND start_time < :en AND end_time > :st`,
      { rn: roomNumber, dt: date, st: startTime, en: endTime }
    );
    if (sameRoomConflict.rows.length > 0) {
      throw httpError(409, `Room ${roomNumber} is already scheduled for an overlapping time on this date.`);
    }

    const roomInsert = await conn.execute(
      `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min)
       VALUES (:teacherId, :courseId, :roomNumber, TO_DATE(:dt, 'YYYY-MM-DD'), :startTime, :endTime, :duration)
       RETURNING room_id INTO :outId`,
      {
        teacherId: req.user.id, courseId, roomNumber, dt: date, startTime, endTime, duration: slotDurationMin,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const newRoomId = roomInsert.outBinds.outId[0];

    for (const s of slots) {
      await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time) VALUES (:roomId, :st, :en)`,
        { roomId: newRoomId, st: s.start, en: s.end }
      );
    }

    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Room Created', action: `Created room ${roomNumber}`, entityType: 'room', entityId: newRoomId });
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Slot Created', action: `Generated ${slots.length} slots for room ${roomNumber}`, entityType: 'room', entityId: newRoomId });
    await conn.commit();
    return newRoomId;
  });

  sendJson(res, 201, { roomId, slotCount: slots.length, slots: slots.map((s) => ({ start: fmtTime(s.start), end: fmtTime(s.end) })) });
}, 'Failed to create room.'));

router.put('/api/rooms/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { roomNumber } = await readJsonBody(req);
  await withConnection(async (conn) => {
    const owner = await conn.execute(`SELECT teacher_id FROM rooms WHERE room_id = :id`, { id: req.params.id });
    if (owner.rows.length === 0 || owner.rows[0].TEACHER_ID !== req.user.id) throw httpError(404, 'Room not found.');

    const activeBooking = await conn.execute(
      `SELECT COUNT(*) AS cnt FROM bookings b JOIN slots s ON s.slot_id = b.slot_id
        WHERE s.room_id = :id AND b.status = 'confirmed'`, { id: req.params.id }
    );
    if (activeBooking.rows[0].CNT > 0) {
      throw httpError(409, 'This room has active bookings and cannot be edited. Archive it instead.');
    }

    await conn.execute(`UPDATE rooms SET room_number = COALESCE(:rn, room_number) WHERE room_id = :id`, { rn: roomNumber || null, id: req.params.id });
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Room Updated', action: `Updated room #${req.params.id}`, entityType: 'room', entityId: Number(req.params.id) });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Room updated.' });
}, 'Failed to update room.'));

router.del('/api/rooms/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  await withConnection(async (conn) => {
    const owner = await conn.execute(`SELECT teacher_id FROM rooms WHERE room_id = :id`, { id: req.params.id });
    if (owner.rows.length === 0 || owner.rows[0].TEACHER_ID !== req.user.id) throw httpError(404, 'Room not found.');

    await conn.execute(`UPDATE rooms SET status = 'archived' WHERE room_id = :id`, { id: req.params.id });
    await logActivity(conn, { actorUserId: req.user.id, activityType: 'Room Deleted', action: `Archived room #${req.params.id}`, entityType: 'room', entityId: Number(req.params.id) });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Room archived.' });
}, 'Failed to archive room.'));

router.post('/api/rooms/:id/waitlist', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  await withConnection(async (conn) => {
    await conn.execute(
      `INSERT INTO waitlist (room_id, student_id) VALUES (:roomId, :studentId)`,
      { roomId: req.params.id, studentId: req.user.id }
    );
    await conn.commit();
  }).catch((err) => {
    if (err.errorNum === 1) throw httpError(409, "You are already on this room's waitlist.");
    throw err;
  });
  sendJson(res, 201, { message: 'Added to waitlist.' });
}, 'Failed to join waitlist.'));
