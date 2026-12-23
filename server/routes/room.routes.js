const oracledb = require('oracledb');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireAuth, requireRole } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');
const { getSetting } = require('../lib/settings');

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
  const { course, teacher, department, room, scope, history, semester, exam_type } = req.query;
  const { getDhakaDateAndTime, deriveStatus, isDeadlinePassed } = require('../lib/deadline');
  const { today, nowTime } = getDhakaDateAndTime();

  const isHistoryRequest = scope === 'history' || history === 'true' || history === '1';
  const isAllRequest = scope === 'all';

  const rooms = await withConnection(async (conn) => {
    let sql = `
      SELECT r.room_id, r.room_number, r.session_date, r.start_time, r.end_time, r.slot_duration_min, r.status,
             r.submission_deadline, r.semester, r.exam_type, r.presentation_mode, r.created_at, r.is_maintenance, r.maintenance_note,
             c.course_id, c.course_name, c.course_code, c.department,
             t.teacher_id, u.full_name AS teacher_name
        FROM rooms r
        JOIN courses c ON c.course_id = r.course_id
        JOIN teachers t ON t.teacher_id = r.teacher_id
        JOIN users u ON u.user_id = t.teacher_id
       WHERE r.status = 'active'`;
    const binds = {};

    if (isHistoryRequest) {
      sql += ` AND (r.session_date < TO_DATE(:today, 'YYYY-MM-DD') OR (r.session_date = TO_DATE(:today, 'YYYY-MM-DD') AND r.end_time <= :nowTime))`;
      binds.today = today;
      binds.nowTime = nowTime;
    } else if (!isAllRequest) {
      // Active rooms only (at least one slot not yet ended)
      sql += ` AND (r.session_date > TO_DATE(:today, 'YYYY-MM-DD') OR (r.session_date = TO_DATE(:today, 'YYYY-MM-DD') AND r.end_time > :nowTime))`;
      binds.today = today;
      binds.nowTime = nowTime;
    }

    if (req.user.role === 'teacher') { sql += ` AND r.teacher_id = :myId`; binds.myId = req.user.id; }
    if (course) { sql += ` AND c.course_id = :course`; binds.course = course; }
    if (teacher) { sql += ` AND t.teacher_id = :teacher`; binds.teacher = teacher; }
    if (department) { sql += ` AND c.department = :dept`; binds.dept = department; }
    if (room) { sql += ` AND LOWER(r.room_number) LIKE '%' || LOWER(:room) || '%'`; binds.room = room; }
    if (semester) { sql += ` AND r.semester = :semester`; binds.semester = semester; }
    if (exam_type) { sql += ` AND r.exam_type = :examType`; binds.examType = exam_type; }

    // Change 1: Newest room first (created_at DESC, with room_id DESC as tie-breaker)
    sql += ` ORDER BY r.created_at DESC, r.room_id DESC`;

    const result = await conn.execute(sql, binds);
    const roomIds = result.rows.map((r) => r.ROOM_ID);

    const slotsByRoom = {};
    const statsByRoom = {};

    if (roomIds.length > 0) {
      const placeholders = roomIds.map((_, i) => `:id${i}`).join(',');
      const slotBinds = {};
      roomIds.forEach((id, i) => { slotBinds[`id${i}`] = id; });

      const slotResult = await conn.execute(
        `SELECT slot_id, room_id, start_time, end_time, status FROM slots WHERE room_id IN (${placeholders}) ORDER BY start_time`,
        slotBinds
      );

      for (const s of slotResult.rows) {
        (slotsByRoom[s.ROOM_ID] ||= []).push({
          id: s.SLOT_ID,
          start: fmtTime(s.START_TIME),
          end: fmtTime(s.END_TIME),
          rawStart: s.START_TIME,
          rawEnd: s.END_TIME,
          status: s.STATUS,
        });
      }

      // Fetch bookings & submissions for room summary stats (needed for History & course overviews)
      const bRes = await conn.execute(
        `SELECT b.booking_id, b.status AS booking_status, s.room_id, r.submission_deadline,
                ps.submission_id, ps.is_draft
           FROM bookings b
           JOIN slots s ON s.slot_id = b.slot_id
           JOIN rooms r ON r.room_id = s.room_id
      LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
          WHERE s.room_id IN (${placeholders})
            AND b.status IN ('confirmed', 'completed')`,
        slotBinds
      );

      for (const b of bRes.rows) {
        const stats = (statsByRoom[b.ROOM_ID] ||= { total: 0, submitted: 0, notSubmitted: 0, missed: 0 });
        stats.total++;
        const subStatus = deriveStatus(b, b.SUBMISSION_DEADLINE);
        if (subStatus === 'Submitted') stats.submitted++;
        else if (subStatus === 'Missed') stats.missed++;
        else stats.notSubmitted++;
      }

      // Waitlist counts & current student's waitlist position
      var wlCountsByRoom = {};
      var myWlByRoom = {};
      const wlRes = await conn.execute(
        `SELECT room_id, COUNT(*) AS cnt FROM waitlist WHERE room_id IN (${placeholders}) AND status = 'waiting' GROUP BY room_id`,
        slotBinds
      );
      for (const w of wlRes.rows) {
        wlCountsByRoom[w.ROOM_ID] = w.CNT;
      }

      if (req.user.role === 'student') {
        const myWlBinds = { ...slotBinds, sid: req.user.id };
        const myWlRes = await conn.execute(
          `SELECT waitlist_id, room_id, status, created_at, offer_expires_at
             FROM waitlist
            WHERE room_id IN (${placeholders}) AND student_id = :sid AND status IN ('waiting', 'offered')`,
          myWlBinds
        );
        for (const w of myWlRes.rows) {
          let pos = null;
          if (w.STATUS === 'waiting') {
            const pRes = await conn.execute(
              `SELECT COUNT(*) + 1 AS pos FROM waitlist WHERE room_id = :rid AND status = 'waiting' AND created_at < :myCreatedAt`,
              { rid: w.ROOM_ID, myCreatedAt: w.CREATED_AT }
            );
            pos = pRes.rows[0].POS;
          }
          myWlByRoom[w.ROOM_ID] = {
            id: w.WAITLIST_ID,
            status: w.STATUS,
            position: pos,
            offerExpiresAt: w.OFFER_EXPIRES_AT ? new Date(w.OFFER_EXPIRES_AT).toISOString() : null,
          };
        }
      }
    }

    // Fetch blackout dates to flag rooms
    const blackoutsResult = await conn.execute(
      `SELECT blackout_id, start_date, end_date, reason, room_id FROM blackout_dates`
    );
    const blackouts = blackoutsResult.rows;

    let mappedRooms = result.rows.map((r) => {
      const rDate = fmtDate(r.SESSION_DATE);
      const isRoomEnded = (rDate < today || (rDate === today && r.END_TIME <= nowTime));
      const isMaint = Number(r.IS_MAINTENANCE) === 1;

      // Check if room falls within any active blackout date
      const roomBlackout = blackouts.find((b) => {
        const bStart = fmtDate(b.START_DATE);
        const bEnd = fmtDate(b.END_DATE);
        const roomMatches = b.ROOM_ID === null || Number(b.ROOM_ID) === Number(r.ROOM_ID);
        return roomMatches && rDate >= bStart && rDate <= bEnd;
      });

      const slots = (slotsByRoom[r.ROOM_ID] || []).map((s) => {
        const isSlotEnded = (rDate < today || (rDate === today && s.rawEnd <= nowTime));
        let displayStatus = isSlotEnded ? 'ended' : s.status;
        if (!isSlotEnded && s.status === 'open') {
          if (isMaint) displayStatus = 'maintenance';
          else if (roomBlackout) displayStatus = 'blackout';
        }
        return {
          id: s.id,
          start: s.start,
          end: s.end,
          status: displayStatus,
          rawStatus: s.status,
          isEnded: isSlotEnded,
          isBlocked: isMaint || !!roomBlackout,
        };
      });

      const stats = statsByRoom[r.ROOM_ID] || { total: 0, submitted: 0, notSubmitted: 0, missed: 0 };
      const progress = stats.total > 0 ? Math.round((stats.submitted / stats.total) * 100) : 0;

      return {
        id: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        date: rDate,
        startTime: fmtTime(r.START_TIME),
        endTime: fmtTime(r.END_TIME),
        rawStartTime: r.START_TIME,
        rawEndTime: r.END_TIME,
        slotDurationMin: r.SLOT_DURATION_MIN,
        status: r.STATUS,
        createdAt: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString() : null,
        submissionDeadline: r.SUBMISSION_DEADLINE ? new Date(r.SUBMISSION_DEADLINE).toISOString() : null,
        semester: r.SEMESTER || null,
        examType: r.EXAM_TYPE || null,
        presentationMode: r.PRESENTATION_MODE || null,
        isMaintenance: isMaint,
        maintenanceNote: r.MAINTENANCE_NOTE || null,
        isBlackout: !!roomBlackout,
        blackoutReason: roomBlackout ? roomBlackout.REASON : null,
        course: { id: r.COURSE_ID, name: r.COURSE_NAME, code: r.COURSE_CODE, department: r.DEPARTMENT },
        teacher: { id: r.TEACHER_ID, name: r.TEACHER_NAME },
        slots,
        isEnded: isRoomEnded,
        waitlistCount: (typeof wlCountsByRoom !== 'undefined' && wlCountsByRoom[r.ROOM_ID]) || 0,
        myWaitlist: (typeof myWlByRoom !== 'undefined' && myWlByRoom[r.ROOM_ID]) || null,
        stats: {
          totalBookings: stats.total,
          submitted: stats.submitted,
          notSubmitted: stats.notSubmitted,
          missed: stats.missed,
          progress,
        },
      };
    });

    // Student Browse & Book rule: show rooms that are not ended (or show maintenance/blackout notice)
    if (req.user.role === 'student' && !isHistoryRequest && !isAllRequest) {
      mappedRooms = mappedRooms.filter((r) => r.isMaintenance || r.isBlackout || !r.isEnded);
    }

    return mappedRooms;
  });

  sendJson(res, 200, { rooms });
}, 'Failed to load rooms.'));

router.get('/api/rooms/live', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { getDhakaDateAndTime } = require('../lib/deadline');
  const { today } = getDhakaDateAndTime();
  const t = new Date(today + 'T00:00:00');
  t.setDate(t.getDate() + 1);
  const tomorrow = fmtDate(t);

  const sessions = await withConnection(async (conn) => {
    let sql = `
      SELECT r.room_id, r.room_number, r.session_date, r.semester, r.exam_type,
             c.course_code, c.course_name
        FROM rooms r
        JOIN courses c ON c.course_id = r.course_id
       WHERE r.status = 'active'
         AND (r.presentation_mode = 'IN_PERSON' OR r.presentation_mode IS NULL)
         AND r.session_date >= TO_DATE(:today, 'YYYY-MM-DD')
         AND r.session_date <= TO_DATE(:tomorrow, 'YYYY-MM-DD')`;
    const binds = { today, tomorrow };

    if (req.user.role === 'teacher') { sql += ` AND r.teacher_id = :myId`; binds.myId = req.user.id; }
    else if (req.user.role === 'student') {
      sql += ` AND EXISTS (SELECT 1 FROM bookings b JOIN slots s ON s.slot_id = b.slot_id WHERE s.room_id = r.room_id AND b.student_id = :myId AND b.status IN ('confirmed','attended'))`;
      binds.myId = req.user.id;
    }
    // admin: all

    sql += ` ORDER BY r.session_date, r.room_id`;
    const roomRes = await conn.execute(sql, binds);
    const roomIds = roomRes.rows.map((r) => r.ROOM_ID);
    if (roomIds.length === 0) return [];

    const placeholders = roomIds.map((_, i) => `:id${i}`).join(',');
    const slotBinds = {};
    roomIds.forEach((id, i) => { slotBinds[`id${i}`] = id; });

    const slotRes = await conn.execute(
      `SELECT s.slot_id, s.room_id, s.start_time, s.end_time,
              b.booking_id, b.student_id, u.full_name AS student_name
         FROM slots s
         LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status IN ('confirmed','attended')
         LEFT JOIN users u ON u.user_id = b.student_id
        WHERE s.room_id IN (${placeholders})
        ORDER BY s.room_id, s.start_time`,
      slotBinds
    );

    const slotsByRoom = {};
    for (const s of slotRes.rows) {
      (slotsByRoom[s.ROOM_ID] ||= []).push(s);
    }

    return roomRes.rows.map((r) => {
      const rawSlots = slotsByRoom[r.ROOM_ID] || [];
      let idx = 0;
      const slots = rawSlots.map((s) => {
        idx += 1;
        return {
          slotId: s.SLOT_ID,
          slotIndex: idx,
          startTime: fmtTime(s.START_TIME),
          endTime: fmtTime(s.END_TIME),
          bookingId: s.BOOKING_ID || null,
          studentId: s.STUDENT_ID || null,
          studentName: s.STUDENT_NAME || null,
          isMine: s.STUDENT_ID != null && Number(s.STUDENT_ID) === Number(req.user.id),
        };
      });
      return {
        roomId: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        courseCode: r.COURSE_CODE,
        courseName: r.COURSE_NAME,
        semester: r.SEMESTER || null,
        examType: r.EXAM_TYPE || null,
        sessionDate: fmtDate(r.SESSION_DATE),
        slots,
      };
    });
  });

  sendJson(res, 200, { serverNow: new Date().toISOString(), sessions });
}, 'Failed to load live rooms.'));


router.get('/api/rooms/catalog', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT catalog_id, room_name, building, floor, capacity, is_active
         FROM rooms_catalog
        WHERE is_active = 1
        ORDER BY room_name ASC`
    )
  );
  sendJson(res, 200, {
    catalog: rows.rows.map((r) => ({
      id: r.CATALOG_ID,
      roomName: r.ROOM_NAME,
      building: r.BUILDING,
      floor: r.FLOOR,
      capacity: r.CAPACITY,
    })),
  });
}, 'Failed to load rooms catalog.'));

router.get('/api/rooms/:id/conflict-check', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { date, start, end, room, catalogId } = req.query;
  if (!date || !start || !end) return sendError(res, 400, 'date, start and end query params are required.');

  const today = fmtDate(new Date());
  if (date < today) {
    return sendJson(res, 200, {
      conflict: true,
      details: ['Cannot schedule a room for a past date. Please choose today or a future date.'],
    });
  }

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

    // Teacher presentation session vs counselling clash check
    const counselingOverlap = await conn.execute(
      `SELECT cs.session_id, cs.session_time, cs.title
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE th.teacher_id = :teacherId
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.status NOT IN ('cancelled', 'declined')
          AND cs.session_time >= :st AND cs.session_time < :en`,
      { teacherId: req.user.id, dt: date, st: start, en: end }
    );
    for (const c of counselingOverlap.rows) {
      out.push(`Overlaps with scheduled counselling session "${c.TITLE || 'Counseling'}" (${fmtTime(c.SESSION_TIME)}).`);
    }

    if (room || catalogId) {
      const catCheck = await conn.execute(
        `SELECT is_maintenance, room_number, is_active FROM rooms_catalog
          WHERE (:catId IS NOT NULL AND catalog_id = :catId)
             OR (:rn IS NOT NULL AND (LOWER(room_number) = LOWER(:rn) OR LOWER(room_name) = LOWER(:rn)))`,
        { catId: catalogId ? Number(catalogId) : null, rn: room ? room.trim() : null }
      );
      if (catCheck.rows.length > 0) {
        if (catCheck.rows[0].IS_ACTIVE === 0) {
          out.push(`Physical room ${catCheck.rows[0].ROOM_NUMBER} is currently inactive.`);
        }
        if (catCheck.rows[0].IS_MAINTENANCE === 1) {
          out.push(`Physical room ${catCheck.rows[0].ROOM_NUMBER} is currently under maintenance.`);
        }
      }

      const sameRoom = await conn.execute(
        `SELECT r.room_id, r.teacher_id, r.start_time, r.end_time, r.room_number,
                c.course_name, u.full_name AS teacher_name
           FROM rooms r
           JOIN courses c ON c.course_id = r.course_id
           JOIN users u ON u.user_id = r.teacher_id
          WHERE r.status = 'active'
            AND r.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
            AND r.room_id != :excludeId
            AND r.start_time < :en AND r.end_time > :st
            AND (
              (:catId IS NOT NULL AND (r.catalog_id = :catId OR r.catalog_room_id = :catId))
              OR (:rn IS NOT NULL AND LOWER(r.room_number) = LOWER(:rn))
            )`,
        { catId: catalogId ? Number(catalogId) : null, rn: room ? room.trim() : null, dt: date, st: start, en: end, excludeId }
      );
      for (const c of sameRoom.rows) {
        out.push(c.TEACHER_ID === req.user.id
          ? `Room ${c.ROOM_NUMBER} (${fmtTime(c.START_TIME)}–${fmtTime(c.END_TIME)}) overlaps your schedule.`
          : `Physical room ${c.ROOM_NUMBER} already has a conflicting session (${c.COURSE_NAME} with ${c.TEACHER_NAME}, ${fmtTime(c.START_TIME)}–${fmtTime(c.END_TIME)}).`);
      }
    }

    const blackoutCheck = await conn.execute(
      `SELECT blackout_id, reason FROM blackout_dates
        WHERE room_id IS NULL
          AND TO_DATE(:dt, 'YYYY-MM-DD') >= start_date
          AND TO_DATE(:dt, 'YYYY-MM-DD') <= end_date`,
      { dt: date }
    );
    for (const b of blackoutCheck.rows) {
      out.push(`University blackout active on this date: ${b.REASON}`);
    }

    return out;
  });

  sendJson(res, 200, { conflict: details.length > 0, details });
}, 'Failed to check conflicts.'));

router.post('/api/rooms', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const {
    roomNumber, courseId, date, slotDurationMin, startTime, endTime,
    submissionDeadline, catalogId, semester: semesterRaw, examType: examTypeRaw, presentationMode: presentationModeRaw
  } = await readJsonBody(req);

  let presentationMode = presentationModeRaw || 'IN_PERSON';
  if (presentationMode !== 'IN_PERSON' && presentationMode !== 'VIDEO_ONLY') {
    return sendError(res, 400, 'Invalid presentation_mode. Must be IN_PERSON or VIDEO_ONLY.');
  }

  let examType = examTypeRaw || 'FINAL';
  if (examType !== 'MID' && examType !== 'FINAL') {
    return sendError(res, 400, 'Invalid exam_type. Must be MID or FINAL.');
  }

  let semester = semesterRaw && String(semesterRaw).trim() ? String(semesterRaw).trim() : 'Fall 2026';

  if (!submissionDeadline) {
    return sendError(res, 400, 'submissionDeadline is required.');
  }
  const deadlineDate = new Date(submissionDeadline);
  if (isNaN(deadlineDate.getTime())) {
    return sendError(res, 400, 'Invalid submission deadline date.');
  }

  if (presentationMode === 'VIDEO_ONLY') {
    if (!courseId) {
      return sendError(res, 400, 'courseId is required.');
    }
    const today = fmtDate(new Date());
    const roomId = await withConnection(async (conn) => {
      const insert = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, submission_deadline, semester, exam_type, presentation_mode)
         VALUES (:teacherId, :courseId, 'VIDEO-ONLY', TO_DATE(:dt, 'YYYY-MM-DD'), NULL, NULL, 10, :deadline, :semester, :examType, :presentationMode)
         RETURNING room_id INTO :outId`,
        {
          teacherId: req.user.id, courseId, dt: today, deadline: deadlineDate,
          semester, examType, presentationMode,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      const newRoomId = insert.outBinds.outId[0];
      await logActivity(conn, { actorUserId: req.user.id, activityType: 'Room Created', action: `Created video-only room`, entityType: 'room', entityId: newRoomId });
      await conn.commit();
      return newRoomId;
    });
    return sendJson(res, 201, { roomId, slotCount: 0, slots: [], presentationMode });
  }

  if (!roomNumber || !courseId || !date || !slotDurationMin || !startTime || !endTime) {
    return sendError(res, 400, 'roomNumber, courseId, date, slotDurationMin, startTime and endTime are required.');
  }

  const today = fmtDate(new Date());
  if (date < today) {
    return sendError(res, 400, 'Cannot create a room for a past date. Please select today or a future date.');
  }
  const minSlotMinutes = getSetting('MIN_SLOT_MINUTES') || 10;
  if (Number(slotDurationMin) < minSlotMinutes) return sendError(res, 400, `Slot duration must be at least ${minSlotMinutes} minutes.`);

  const slots = generateSlots(startTime, endTime, Number(slotDurationMin));
  if (slots.length === 0) return sendError(res, 400, 'Time window is too short to fit even one slot at this duration.');

  const roomId = await withConnection(async (conn) => {
    // Resolve and lock catalog_id row
    let resolvedCatalogId = catalogId ? Number(catalogId) : null;
    let catalogRow = null;

    if (resolvedCatalogId) {
      const catCheck = await conn.execute(
        `SELECT catalog_id, room_name, room_number, building, floor, capacity, is_active, is_maintenance
           FROM rooms_catalog
          WHERE catalog_id = :id FOR UPDATE`,
        { id: resolvedCatalogId }
      );
      if (catCheck.rows.length === 0) throw httpError(404, 'Catalog room not found.');
      catalogRow = catCheck.rows[0];
    } else if (roomNumber) {
      const catCheck = await conn.execute(
        `SELECT catalog_id, room_name, room_number, building, floor, capacity, is_active, is_maintenance
           FROM rooms_catalog
          WHERE LOWER(room_number) = LOWER(:rn) OR LOWER(room_name) = LOWER(:rn) FOR UPDATE`,
        { rn: roomNumber.trim() }
      );
      if (catCheck.rows.length > 0) {
        resolvedCatalogId = catCheck.rows[0].CATALOG_ID;
        catalogRow = catCheck.rows[0];
      } else {
        const newCat = await conn.execute(
          `INSERT INTO rooms_catalog (room_number, room_name, building, floor, capacity, room_type, is_active, is_maintenance)
           VALUES (:rn, :rn, 'Academic Building', '1st Floor', 40, 'Presentation Room', 1, 0)
           RETURNING catalog_id INTO :outId`,
          { rn: roomNumber.trim(), outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
        );
        resolvedCatalogId = newCat.outBinds.outId[0];
        catalogRow = {
          CATALOG_ID: resolvedCatalogId,
          ROOM_NUMBER: roomNumber.trim(),
          IS_ACTIVE: 1,
          IS_MAINTENANCE: 0,
        };
      }
    }

    if (catalogRow) {
      if (catalogRow.IS_ACTIVE === 0) {
        throw httpError(400, `Physical room ${catalogRow.ROOM_NUMBER || roomNumber} is inactive and cannot be scheduled.`);
      }
      if (catalogRow.IS_MAINTENANCE === 1) {
        throw httpError(409, `Physical room ${catalogRow.ROOM_NUMBER || roomNumber} is currently under maintenance and cannot be scheduled.`);
      }
    }

    // Check university blackout dates (global or room-specific blackout)
    const blackoutCheck = await conn.execute(
      `SELECT blackout_id, reason FROM blackout_dates
        WHERE (room_id IS NULL OR (:catId IS NOT NULL AND room_id = :catId))
          AND TO_DATE(:dt, 'YYYY-MM-DD') >= start_date
          AND TO_DATE(:dt, 'YYYY-MM-DD') <= end_date`,
      { catId: resolvedCatalogId, dt: date }
    );
    if (blackoutCheck.rows.length > 0) {
      throw httpError(409, `Cannot schedule a room on this date due to a scheduled blackout: ${blackoutCheck.rows[0].REASON}`);
    }

    // Check teacher room schedule overlap
    const conflict = await conn.execute(
      `SELECT r.room_id, r.room_number, r.start_time, r.end_time, c.course_name
         FROM rooms r
         JOIN courses c ON c.course_id = r.course_id
        WHERE r.teacher_id = :teacherId AND r.status = 'active' AND r.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND r.start_time < :en AND r.end_time > :st`,
      { teacherId: req.user.id, dt: date, st: startTime, en: endTime }
    );
    if (conflict.rows.length > 0) {
      const tc = conflict.rows[0];
      throw httpError(409, `You already have an overlapping presentation session (${tc.COURSE_NAME} in Room ${tc.ROOM_NUMBER}, ${fmtTime(tc.START_TIME)}–${fmtTime(tc.END_TIME)}) on this date.`);
    }

    // Check teacher counselling session clash
    const counselingOverlap = await conn.execute(
      `SELECT cs.session_id, cs.session_time, cs.title, u.full_name AS student_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users u ON u.user_id = th.student_id
        WHERE th.teacher_id = :teacherId
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.status NOT IN ('cancelled', 'declined')
          AND cs.session_time >= :st AND cs.session_time < :en`,
      { teacherId: req.user.id, dt: date, st: startTime, en: endTime }
    );
    if (counselingOverlap.rows.length > 0) {
      const co = counselingOverlap.rows[0];
      throw httpError(409, `You have an active counselling appointment (${co.TITLE || 'Counseling'} with ${co.STUDENT_NAME}, ${fmtTime(co.SESSION_TIME)}) during this time window.`);
    }

    // Check physical room overlap
    const sameRoomConflict = await conn.execute(
      `SELECT r.room_id, r.room_number, r.start_time, r.end_time,
              c.course_name, u.full_name AS teacher_name
         FROM rooms r
         JOIN courses c ON c.course_id = r.course_id
         JOIN users u ON u.user_id = r.teacher_id
        WHERE r.status = 'active'
          AND r.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND r.start_time < :en AND r.end_time > :st
          AND (
            (:catId IS NOT NULL AND (r.catalog_id = :catId OR r.catalog_room_id = :catId))
            OR LOWER(r.room_number) = LOWER(:rn)
          )`,
      { catId: resolvedCatalogId, rn: roomNumber.trim(), dt: date, st: startTime, en: endTime }
    );
    if (sameRoomConflict.rows.length > 0) {
      const sc = sameRoomConflict.rows[0];
      throw httpError(409, `Physical room ${sc.ROOM_NUMBER} already has a conflicting session (${sc.COURSE_NAME} with ${sc.TEACHER_NAME}, ${fmtTime(sc.START_TIME)}–${fmtTime(sc.END_TIME)}).`);
    }

    const roomInsert = await conn.execute(
      `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, submission_deadline, catalog_id, catalog_room_id, semester, exam_type, presentation_mode)
       VALUES (:teacherId, :courseId, :roomNumber, TO_DATE(:dt, 'YYYY-MM-DD'), :startTime, :endTime, :duration, :deadline, :catalogId, :catalogRoomId, :semester, :examType, :presentationMode)
       RETURNING room_id INTO :outId`,
      {
        teacherId: req.user.id, courseId, roomNumber: roomNumber.trim(), dt: date, startTime, endTime, duration: slotDurationMin,
        deadline: deadlineDate,
        catalogId: resolvedCatalogId,
        catalogRoomId: resolvedCatalogId,
        semester, examType, presentationMode,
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

router.patch('/api/rooms/:id/deadline', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;
  const { deadline } = await readJsonBody(req);
  if (!deadline) return sendError(res, 400, 'Deadline is required.');

  const targetDate = new Date(deadline);
  if (isNaN(targetDate.getTime())) return sendError(res, 400, 'Invalid deadline date format.');

  await withConnection(async (conn) => {
    const roomCheck = await conn.execute(
      `SELECT room_id, teacher_id FROM rooms WHERE room_id = :id`,
      { id: req.params.id }
    );
    if (roomCheck.rows.length === 0) throw httpError(404, 'Room not found.');
    if (req.user.role === 'teacher' && roomCheck.rows[0].TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Forbidden. You do not own this room.');
    }

    await conn.execute(
      `UPDATE rooms SET submission_deadline = :deadline WHERE room_id = :id`,
      { id: req.params.id, deadline: targetDate }
    );
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Room Deadline Updated',
      action: `Updated deadline for room #${req.params.id}`,
      entityType: 'room',
      entityId: req.params.id,
    });
    await conn.commit();
  });

  sendJson(res, 200, { success: true, deadline: targetDate.toISOString() });
}, 'Failed to update deadline.'));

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
  const roomId = Number(req.params.id);

  const position = await withConnection(async (conn) => {
    // Check room exists and is active
    const roomRes = await conn.execute(
      `SELECT r.room_id, r.course_id, r.session_date, r.end_time, r.is_maintenance, r.status
         FROM rooms r
        WHERE r.room_id = :roomId`,
      { roomId }
    );
    if (roomRes.rows.length === 0 || roomRes.rows[0].STATUS !== 'active') {
      throw httpError(404, 'Room not found or no longer active.');
    }
    const room = roomRes.rows[0];

    // Check if room has already ended
    const { getDhakaDateAndTime } = require('../lib/deadline');
    const { today, nowTime } = getDhakaDateAndTime();
    const rDate = fmtDate(room.SESSION_DATE);
    if (rDate < today || (rDate === today && room.END_TIME <= nowTime)) {
      throw httpError(400, 'Cannot join waitlist for a presentation session that has ended.');
    }

    if (Number(room.IS_MAINTENANCE) === 1) {
      throw httpError(409, 'Room is currently under maintenance. Waitlist is unavailable.');
    }

    // Check if student already has an active booking for this course (leader or member)
    const dupe = await conn.execute(
      `SELECT b.booking_id FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
        WHERE r.course_id = :cid
          AND b.status IN ('confirmed', 'attended', 'provisional')
          AND (
            b.student_id = :sid
            OR b.booking_id IN (
              SELECT bm.booking_id FROM booking_members bm
                JOIN students st ON st.student_id = :sid
               WHERE UPPER(bm.student_code) = UPPER(st.student_code)
            )
          )`,
      { sid: req.user.id, cid: room.COURSE_ID }
    );
    if (dupe.rows.length > 0) {
      throw httpError(409, 'You already have an active booking for this course.');
    }

    // Check existing waitlist entry
    const existing = await conn.execute(
      `SELECT waitlist_id, status FROM waitlist WHERE room_id = :roomId AND student_id = :sid`,
      { roomId, sid: req.user.id }
    );

    if (existing.rows.length > 0) {
      const cur = existing.rows[0];
      if (cur.STATUS === 'waiting') {
        throw httpError(409, "You are already on this room's waitlist.");
      }
      if (cur.STATUS === 'offered') {
        throw httpError(409, 'You already have a pending slot offer for this room.');
      }
      // Re-activate previously expired, left, or cancelled entry
      await conn.execute(
        `UPDATE waitlist
            SET status = 'waiting',
                offered_slot_id = NULL,
                offered_at = NULL,
                offer_expires_at = NULL,
                created_at = SYSTIMESTAMP
          WHERE waitlist_id = :wid`,
        { wid: cur.WAITLIST_ID }
      );
    } else {
      await conn.execute(
        `INSERT INTO waitlist (room_id, student_id, status) VALUES (:roomId, :sid, 'waiting')`,
        { roomId, sid: req.user.id }
      );
    }

    const posRes = await conn.execute(
      `SELECT COUNT(*) AS cnt FROM waitlist WHERE room_id = :roomId AND status = 'waiting'`,
      { roomId }
    );
    const position = posRes.rows[0].CNT;

    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Waitlist Joined',
      action: `Joined waitlist for room #${roomId} (Position #${position})`, entityType: 'room', entityId: roomId,
    });
    await conn.commit();
    return position;
  });

  sendJson(res, 201, { message: 'Added to waitlist.', position });
}, 'Failed to join waitlist.'));

router.del('/api/rooms/:id/waitlist', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const roomId = Number(req.params.id);

  await withConnection(async (conn) => {
    const check = await conn.execute(
      `SELECT waitlist_id FROM waitlist WHERE room_id = :roomId AND student_id = :sid AND status = 'waiting'`,
      { roomId, sid: req.user.id }
    );
    if (check.rows.length === 0) {
      throw httpError(404, 'No active waitlist reservation found for this room.');
    }

    await conn.execute(
      `UPDATE waitlist SET status = 'left' WHERE waitlist_id = :wid`,
      { wid: check.rows[0].WAITLIST_ID }
    );
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Waitlist Left',
      action: `Left waitlist for room #${roomId}`, entityType: 'room', entityId: roomId,
    });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Removed from waitlist.' });
}, 'Failed to leave waitlist.'));
