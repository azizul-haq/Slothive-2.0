const oracledb = require('oracledb');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireRole, requireAuth } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');
const { getSetting } = require('../lib/settings');
const { notifyUser } = require('../lib/notify');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const VALID_CATEGORIES = [
  'Academic',
  'Career guidance',
  'Project',
  'Assignment',
  'Personal',
  'General',
  'Disciplinary',
];

function normalizeCategory(cat) {
  if (!cat) return null;
  const s = String(cat).trim();
  if (s.toLowerCase() === 'academic guidance' || s.toLowerCase() === 'academic') return 'Academic';
  if (s.toLowerCase() === 'career' || s.toLowerCase() === 'career guidance') return 'Career guidance';
  const match = VALID_CATEGORIES.find((c) => c.toLowerCase() === s.toLowerCase());
  return match || null;
}

function getDayOfWeek(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return DAY_NAMES[dt.getDay()];
}

function toMinutes(hhmm) {
  if (!hhmm) return 0;
  const [h, m] = String(hhmm).trim().split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function toHHMM(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function computeFollowUpStatus(followUpNeeded, dueDate, sessionDate) {
  if (!followUpNeeded) return 'none';
  const now = new Date();
  const todayStr = fmtDate(now);

  let targetStr = null;
  if (dueDate) {
    targetStr = fmtDate(dueDate);
  } else if (sessionDate) {
    const overdueDays = getSetting('FOLLOWUP_OVERDUE_DAYS') || 7;
    const base = new Date(sessionDate);
    base.setDate(base.getDate() + overdueDays);
    targetStr = fmtDate(base);
  }

  if (!targetStr) return 'pending';
  if (targetStr === todayStr) return 'due_today';
  if (targetStr < todayStr) return 'overdue';
  return 'pending';
}

// ---------------------------------------------------------------------------
// 1. Student Search & Threads (Existing functionality preserved)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 2. Teacher Availability & Unavailable Dates
// ---------------------------------------------------------------------------

router.get('/api/counseling/categories', (req, res) => {
  sendJson(res, 200, { categories: VALID_CATEGORIES });
});

router.get('/api/counseling/availability', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const targetTeacherId = req.query.teacherId ? Number(req.query.teacherId) : (req.user.role === 'teacher' ? req.user.id : null);
  if (!targetTeacherId) return sendError(res, 400, 'teacherId query parameter is required.');

  const result = await withConnection(async (conn) => {
    const availRes = await conn.execute(
      `SELECT availability_id, teacher_id, day_of_week, weekday, start_time, end_time,
              slot_duration_min, slot_minutes, max_daily_sessions, max_daily,
              break_start, break_end, break_minutes, is_active
         FROM counseling_availability
        WHERE teacher_id = :tid
        ORDER BY CASE NVL(day_of_week, weekday)
          WHEN 'Sunday' THEN 1 WHEN 'Monday' THEN 2 WHEN 'Tuesday' THEN 3
          WHEN 'Wednesday' THEN 4 WHEN 'Thursday' THEN 5 WHEN 'Friday' THEN 6 WHEN 'Saturday' THEN 7 END,
          start_time ASC`,
      { tid: targetTeacherId }
    );

    const unavailRes = await conn.execute(
      `SELECT unavailable_id, unavailable_date, reason, created_at
         FROM counseling_unavailable_dates
        WHERE teacher_id = :tid AND unavailable_date >= TRUNC(SYSDATE)
        ORDER BY unavailable_date ASC`,
      { tid: targetTeacherId }
    );

    return {
      availability: availRes.rows.map((r) => {
        const dow = r.DAY_OF_WEEK || r.WEEKDAY;
        const sMin = r.SLOT_DURATION_MIN || r.SLOT_MINUTES || 30;
        const mDaily = r.MAX_DAILY_SESSIONS || r.MAX_DAILY || 8;
        const bMins = r.BREAK_MINUTES != null ? r.BREAK_MINUTES : (r.BREAK_START && r.BREAK_END ? (toMinutes(r.BREAK_END) - toMinutes(r.BREAK_START)) : null);
        return {
          id: r.AVAILABILITY_ID,
          teacherId: r.TEACHER_ID,
          dayOfWeek: dow,
          weekday: dow,
          startTime: r.START_TIME,
          endTime: r.END_TIME,
          slotDurationMin: sMin,
          slotMinutes: sMin,
          maxDailySessions: mDaily,
          maxDaily: mDaily,
          breakStart: r.BREAK_START,
          breakEnd: r.BREAK_END,
          breakMinutes: bMins,
          isActive: !!r.IS_ACTIVE,
        };
      }),
      unavailableDates: unavailRes.rows.map((r) => ({
        id: r.UNAVAILABLE_ID,
        date: fmtDate(r.UNAVAILABLE_DATE),
        reason: r.REASON,
      })),
    };
  });

  sendJson(res, 200, result);
}, 'Failed to load availability.'));

router.post('/api/counseling/availability', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { dayOfWeek, weekday, startTime, endTime, slotDurationMin, slotMinutes, maxDailySessions, maxDaily, breakStart, breakEnd, breakMinutes } = await readJsonBody(req);

  const dow = dayOfWeek || weekday;
  const st = startTime;
  const et = endTime;

  if (!dow || !st || !et) {
    return sendError(res, 400, 'dayOfWeek, startTime, and endTime are required.');
  }
  if (!DAY_NAMES.includes(dow)) {
    return sendError(res, 400, `Invalid dayOfWeek. Must be one of: ${DAY_NAMES.join(', ')}`);
  }
  if (toMinutes(st) >= toMinutes(et)) {
    return sendError(res, 400, 'startTime must be before endTime.');
  }

  const duration = Number(slotDurationMin || slotMinutes) || getSetting('COUNSELLING_DEFAULT_MINUTES') || 30;
  if (duration < 10) return sendError(res, 400, 'slotDurationMin must be at least 10 minutes.');
  const maxSessions = Number(maxDailySessions || maxDaily) || 8;

  let bMins = breakMinutes ? Number(breakMinutes) : null;
  if (breakStart && breakEnd) {
    if (toMinutes(breakStart) >= toMinutes(breakEnd)) {
      return sendError(res, 400, 'breakStart must be before breakEnd.');
    }
    bMins = toMinutes(breakEnd) - toMinutes(breakStart);
  }

  const availabilityId = await withConnection(async (conn) => {
    // Check if rule already exists for this day of week
    const existing = await conn.execute(
      `SELECT availability_id FROM counseling_availability WHERE teacher_id = :tid AND (day_of_week = :dow OR weekday = :dow)`,
      { tid: req.user.id, dow }
    );

    if (existing.rows.length > 0) {
      const aid = existing.rows[0].AVAILABILITY_ID;
      await conn.execute(
        `UPDATE counseling_availability
            SET start_time = :st, end_time = :et, slot_duration_min = :sd, slot_minutes = :sd,
                max_daily_sessions = :md, max_daily = :md, break_start = :bs, break_end = :be,
                break_minutes = :bm, is_active = 1, day_of_week = :dow, weekday = :dow
          WHERE availability_id = :aid`,
        { st, et, sd: duration, md: maxSessions, bs: breakStart || null, be: breakEnd || null, bm: bMins, dow, aid }
      );
      await conn.commit();
      return aid;
    }

    const ins = await conn.execute(
      `INSERT INTO counseling_availability (
         teacher_id, day_of_week, weekday, start_time, end_time,
         slot_duration_min, slot_minutes, max_daily_sessions, max_daily,
         break_start, break_end, break_minutes, is_active
       ) VALUES (
         :tid, :dow, :dow, :st, :et,
         :sd, :sd, :md, :md,
         :bs, :be, :bm, 1
       ) RETURNING availability_id INTO :outId`,
      {
        tid: req.user.id, dow, st, et, sd: duration, md: maxSessions,
        bs: breakStart || null, be: breakEnd || null, bm: bMins,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Availability Configured',
      action: `Configured counseling availability for ${dow} (${st}–${et})`,
      entityType: 'counseling_availability',
      entityId: ins.outBinds.outId[0],
    });
    await conn.commit();
    return ins.outBinds.outId[0];
  });

  sendJson(res, 201, { availabilityId });
}, 'Failed to set availability.'));

router.del('/api/counseling/availability/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const aid = Number(req.params.id);

  await withConnection(async (conn) => {
    const del = await conn.execute(
      `DELETE FROM counseling_availability WHERE availability_id = :aid AND teacher_id = :tid`,
      { aid, tid: req.user.id }
    );
    if (del.rowsAffected === 0) throw new Error('Availability rule not found or unauthorized.');
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Availability rule removed.' });
}, 'Failed to delete availability.'));

router.post('/api/counseling/unavailable-dates', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { date, reason } = await readJsonBody(req);
  if (!date) return sendError(res, 400, 'date is required.');

  const todayStr = fmtDate(new Date());
  if (date < todayStr) return sendError(res, 400, 'Cannot set unavailable dates in the past.');

  const unavailableId = await withConnection(async (conn) => {
    const ins = await conn.execute(
      `INSERT INTO counseling_unavailable_dates (teacher_id, unavailable_date, reason)
       VALUES (:tid, TO_DATE(:dt, 'YYYY-MM-DD'), :reason)
       RETURNING unavailable_id INTO :outId`,
      { tid: req.user.id, dt: date, reason: reason || null, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
    );
    await conn.commit();
    return ins.outBinds.outId[0];
  });

  sendJson(res, 201, { unavailableId });
}, 'Failed to add unavailable date.'));

router.del('/api/counseling/unavailable-dates/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const uid = Number(req.params.id);

  await withConnection(async (conn) => {
    const del = await conn.execute(
      `DELETE FROM counseling_unavailable_dates WHERE unavailable_id = :unavailId AND teacher_id = :tid`,
      { unavailId: uid, tid: req.user.id }
    );
    if (del.rowsAffected === 0) throw new Error('Unavailable date not found or unauthorized.');
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Unavailable date removed.' });
}, 'Failed to delete unavailable date.'));

// ---------------------------------------------------------------------------
// 3. Dynamic Slot Generation
// ---------------------------------------------------------------------------

router.get('/api/counseling/slots', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { teacherId, date } = req.query;
  if (!teacherId || !date) return sendError(res, 400, 'teacherId and date query parameters are required.');

  const targetDateStr = String(date).trim().substring(0, 10);
  const todayStr = fmtDate(new Date());
  if (targetDateStr < todayStr) {
    return sendError(res, 400, 'Cannot view or generate counseling slots for past dates.');
  }

  const tid = Number(teacherId);
  const dayOfWeek = getDayOfWeek(targetDateStr);

  const result = await withConnection(async (conn) => {
    // 1. Check if teacher has marked this date as unavailable
    const unavail = await conn.execute(
      `SELECT reason FROM counseling_unavailable_dates WHERE teacher_id = :tid AND unavailable_date = TO_DATE(:dt, 'YYYY-MM-DD')`,
      { tid, dt: targetDateStr }
    );
    if (unavail.rows.length > 0) {
      return { slots: [], isUnavailable: true, reason: unavail.rows[0].REASON || 'Teacher marked this date as unavailable.' };
    }

    // 2. Fetch active availability for this day of week
    const avail = await conn.execute(
      `SELECT start_time, end_time, NVL(slot_duration_min, slot_minutes) AS slot_duration_min,
              NVL(max_daily_sessions, max_daily) AS max_daily_sessions, break_start, break_end
         FROM counseling_availability
        WHERE teacher_id = :tid AND (day_of_week = :dow OR weekday = :dow) AND is_active = 1`,
      { tid, dow: dayOfWeek }
    );
    if (avail.rows.length === 0) {
      return { slots: [], isUnavailable: false, reason: `No active availability schedule for ${dayOfWeek}.` };
    }

    const { START_TIME, END_TIME, SLOT_DURATION_MIN, MAX_DAILY_SESSIONS, BREAK_START, BREAK_END } = avail.rows[0];
    const duration = SLOT_DURATION_MIN || 30;
    const maxDaily = MAX_DAILY_SESSIONS || 8;

    // 3. Fetch existing active counselling sessions for this teacher on this date
    const bookedSessions = await conn.execute(
      `SELECT cs.session_time, cs.status
         FROM counseling_sessions cs
        WHERE cs.teacher_id = :tid
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.status NOT IN ('cancelled', 'declined')`,
      { tid, dt: targetDateStr }
    );

    // 4. Fetch presentation rooms for this teacher on this date
    const presRooms = await conn.execute(
      `SELECT start_time, end_time, room_number
         FROM rooms
        WHERE teacher_id = :tid
          AND status = 'active'
          AND session_date = TO_DATE(:dt, 'YYYY-MM-DD')`,
      { tid, dt: targetDateStr }
    );

    const activeCount = bookedSessions.rows.length;
    const isDayFull = activeCount >= maxDaily;
    const includeBooked = req.query.includeBooked === '1' || req.query.includeBooked === 'true';

    // Generate slots
    const startMins = toMinutes(START_TIME);
    const endMins = toMinutes(END_TIME);
    const breakStartMins = BREAK_START ? toMinutes(BREAK_START) : -1;
    const breakEndMins = BREAK_END ? toMinutes(BREAK_END) : -1;

    const now = new Date();
    const currentMins = now.getHours() * 60 + now.getMinutes();
    const isToday = targetDateStr === todayStr;

    const slots = [];
    for (let cur = startMins; cur + duration <= endMins; cur += duration) {
      const slotStartStr = toHHMM(cur);
      const slotEndStr = toHHMM(cur + duration);

      // Check if slot overlaps teacher break
      if (breakStartMins >= 0 && breakEndMins >= 0) {
        if (cur < breakEndMins && cur + duration > breakStartMins) {
          continue; // Skip break times entirely
        }
      }

      // Check if in past (if today)
      let isAvailable = true;
      let conflictReason = null;

      if (isToday && cur <= currentMins) {
        isAvailable = false;
        conflictReason = 'Past time';
      } else if (isDayFull) {
        isAvailable = false;
        conflictReason = 'Max daily sessions reached';
      } else {
        // Check counselling clash
        const clash = bookedSessions.rows.find((s) => s.SESSION_TIME === slotStartStr);
        if (clash) {
          isAvailable = false;
          conflictReason = `Booked (${clash.STATUS})`;
        } else {
          // Check presentation room clash
          const presClash = presRooms.rows.find((r) => {
            const rStart = toMinutes(r.START_TIME);
            const rEnd = toMinutes(r.END_TIME);
            return cur < rEnd && cur + duration > rStart;
          });
          if (presClash) {
            isAvailable = false;
            conflictReason = `Presentation Session in Room ${presClash.ROOM_NUMBER}`;
          }
        }
      }

      // Booked / clashing slots are hidden by default unless includeBooked is set
      if (!isAvailable && (conflictReason?.startsWith('Booked') || conflictReason?.startsWith('Presentation') || conflictReason === 'Max daily sessions reached')) {
        if (!includeBooked) {
          continue;
        }
      }

      slots.push({
        time: slotStartStr,
        endTime: slotEndStr,
        durationMin: duration,
        available: isAvailable,
        conflictReason: conflictReason,
      });
    }

    return {
      date: targetDateStr,
      dayOfWeek,
      slotDurationMin: duration,
      maxDailySessions: maxDaily,
      activeSessionsCount: activeCount,
      slots,
    };
  });

  sendJson(res, 200, result);
}, 'Failed to generate counseling slots.'));

// ---------------------------------------------------------------------------
// 4. Student Counselling Request Workflow
// ---------------------------------------------------------------------------

router.post('/api/counseling/requests', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const { teacherId, date, time, topicCategory, title, notes } = await readJsonBody(req);

  if (!teacherId || !date || !time || !topicCategory) {
    return sendError(res, 400, 'teacherId, date, time, and topicCategory are required.');
  }

  const category = normalizeCategory(topicCategory);
  if (!category) {
    return sendError(res, 400, `Invalid topicCategory. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
  }

  const dtStr = String(date).trim().substring(0, 10);
  const todayStr = fmtDate(new Date());
  if (dtStr < todayStr) {
    return sendError(res, 400, 'Cannot request counseling for a past date.');
  }

  const tid = Number(teacherId);
  const maxWeekly = getSetting('MAX_APPOINTMENTS_PER_WEEK') || 3;

  const result = await withConnection(async (conn) => {
    // 1. Weekly Quota Check for Student
    // Calculate week boundary (Sunday to Saturday)
    const [y, m, d] = dtStr.split('-').map(Number);
    const targetDt = new Date(y, m - 1, d);
    const day = targetDt.getDay(); // 0 is Sunday
    const weekStart = new Date(targetDt);
    weekStart.setDate(weekStart.getDate() - day);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 6);

    const weekCountRes = await conn.execute(
      `SELECT COUNT(*) AS cnt
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE th.student_id = :sid
          AND cs.session_date >= TO_DATE(:wStart, 'YYYY-MM-DD')
          AND cs.session_date <= TO_DATE(:wEnd, 'YYYY-MM-DD')
          AND cs.status NOT IN ('cancelled', 'declined')`,
      { sid: req.user.id, wStart: fmtDate(weekStart), wEnd: fmtDate(weekEnd) }
    );

    const currentWeeklyCount = weekCountRes.rows[0].CNT;
    if (currentWeeklyCount >= maxWeekly) {
      throw httpError(400, `You have reached the maximum of ${maxWeekly} counselling appointments for this week.`);
    }

    // 2. Check if student already has another counselling session or presentation booking at that time
    const studentCounselClash = await conn.execute(
      `SELECT cs.session_id, cs.session_time
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE th.student_id = :sid
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.session_time = :tm
          AND cs.status NOT IN ('cancelled', 'declined')`,
      { sid: req.user.id, dt: dtStr, tm: time }
    );
    if (studentCounselClash.rows.length > 0) {
      throw httpError(409, `You already have a counselling session at ${fmtTime(time)} on this date.`);
    }

    // Check presentation booking conflict for student
    const studentPresClash = await conn.execute(
      `SELECT sl.start_time, sl.end_time, r.room_number
         FROM bookings b
         JOIN slots sl ON sl.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = sl.room_id
        WHERE b.student_id = :sid
          AND b.status <> 'cancelled'
          AND r.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND sl.start_time <= :tm AND sl.end_time > :tm`,
      { sid: req.user.id, dt: dtStr, tm: time }
    );
    if (studentPresClash.rows.length > 0) {
      const p = studentPresClash.rows[0];
      throw httpError(409, `You have an overlapping presentation in Room ${p.ROOM_NUMBER} (${fmtTime(p.START_TIME)}–${fmtTime(p.END_TIME)}).`);
    }

    // 3. Check teacher availability and unavailable dates
    const unavail = await conn.execute(
      `SELECT unavailable_id FROM counseling_unavailable_dates
        WHERE teacher_id = :tid AND unavailable_date = TO_DATE(:dt, 'YYYY-MM-DD')`,
      { tid, dt: dtStr }
    );
    if (unavail.rows.length > 0) {
      throw httpError(400, 'Teacher is unavailable on this date.');
    }

    // 4. Atomic slot lock / reservation check on teacher's schedule
    const teacherClash = await conn.execute(
      `SELECT cs.session_id
         FROM counseling_sessions cs
        WHERE cs.teacher_id = :tid
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.session_time = :tm
          AND cs.status NOT IN ('cancelled', 'declined')
          FOR UPDATE`,
      { tid, dt: dtStr, tm: time }
    );
    if (teacherClash.rows.length > 0) {
      throw httpError(409, 'This counseling slot has already been requested or booked.');
    }

    // Check teacher presentation room clash
    const teacherRoomClash = await conn.execute(
      `SELECT room_number, start_time, end_time
         FROM rooms
        WHERE teacher_id = :tid
          AND status = 'active'
          AND session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND start_time <= :tm AND end_time > :tm`,
      { tid, dt: dtStr, tm: time }
    );
    if (teacherRoomClash.rows.length > 0) {
      throw httpError(409, `Teacher has a presentation session in Room ${teacherRoomClash.rows[0].ROOM_NUMBER} at this time.`);
    }

    // 5. Find or create thread
    const threadRes = await conn.execute(
      `SELECT thread_id FROM (
         SELECT thread_id FROM counseling_threads WHERE teacher_id = :tid AND student_id = :sid
          ORDER BY created_at ASC
       ) WHERE ROWNUM <= 1`,
      { tid, sid: req.user.id }
    );

    let threadId = threadRes.rows[0]?.THREAD_ID;
    if (!threadId) {
      const insThread = await conn.execute(
        `INSERT INTO counseling_threads (student_id, teacher_id, title) VALUES (:sid, :tid, :title)
         RETURNING thread_id INTO :outId`,
        {
          sid: req.user.id, tid, title: title || `${category} Counseling`,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      threadId = insThread.outBinds.outId[0];
    }

    // 6. Insert session in 'requested' state
    let newSessionId;
    try {
      const insSession = await conn.execute(
        `INSERT INTO counseling_sessions (
           thread_id, teacher_id, title, subject, topic_category, category,
           note, reason, session_date, appointment_date, session_time, start_time,
           status, source, is_private, follow_up_needed, requested_at
         ) VALUES (
           :thid, :tid, :title, :subj, :cat, :cat,
           :note, :rsn, TO_DATE(:dt, 'YYYY-MM-DD'), TO_DATE(:dt, 'YYYY-MM-DD'), :tm, :tm,
           'requested', 'student_request', 0, 0, SYSTIMESTAMP
         ) RETURNING session_id INTO :outId`,
        {
          thid: threadId,
          tid,
          title: title || category,
          subj: title || category,
          cat: category,
          note: notes || null,
          rsn: notes || null,
          dt: dtStr,
          tm: time,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      newSessionId = insSession.outBinds.outId[0];
    } catch (err) {
      if (err.errorNum === 1) {
        throw httpError(409, 'This counseling slot has already been requested or booked.');
      }
      throw err;
    }

    // 7. Notify teacher
    const studentUser = await conn.execute(
      `SELECT u.full_name, s.student_code FROM users u JOIN students s ON s.student_id = u.user_id WHERE u.user_id = :sid`,
      { sid: req.user.id }
    );
    const studentName = studentUser.rows[0]?.FULL_NAME || 'Student';
    const studentCode = studentUser.rows[0]?.STUDENT_CODE || '';

    await notifyUser(
      conn,
      tid,
      'counseling_request',
      `New counselling request from ${studentName} (${studentCode}) for ${dtStr} at ${fmtTime(time)} (${category}).`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Requested',
      action: `Requested counselling with teacher #${tid} on ${dtStr} at ${time}`,
      entityType: 'counseling_session',
      entityId: newSessionId,
    });

    await conn.commit();
    return { sessionId: newSessionId, status: 'requested' };
  });

  sendJson(res, 201, result);
}, 'Failed to submit counseling request.'));

// ---------------------------------------------------------------------------
// 5. Teacher Direct Scheduling (Preserves backward compatibility)
// ---------------------------------------------------------------------------

async function handleTeacherDirectSession(req, res) {
  if (!requireRole(req, res, ['teacher'])) return;
  const { studentId, title, topicCategory, note, privateNote, date, time, followUpNeeded, followUpDueDate, isPrivate } = await readJsonBody(req);
  if (!studentId || !topicCategory || !date || !time) {
    return sendError(res, 400, 'studentId, topicCategory, date and time are required.');
  }

  const category = normalizeCategory(topicCategory);
  if (!category) {
    return sendError(res, 400, `Invalid topicCategory. Must be one of: ${VALID_CATEGORIES.join(', ')}`);
  }

  const dtStr = String(date).trim().substring(0, 10);
  const sid = Number(studentId);

  const sessionId = await withConnection(async (conn) => {
    // Check teacher slot clash
    const teacherClash = await conn.execute(
      `SELECT cs.session_id
         FROM counseling_sessions cs
        WHERE cs.teacher_id = :tid
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.session_time = :tm
          AND cs.status NOT IN ('cancelled', 'declined')
          FOR UPDATE`,
      { tid: req.user.id, dt: dtStr, tm: time }
    );
    if (teacherClash.rows.length > 0) {
      throw httpError(409, 'Teacher already has a session at this date and time.');
    }

    const thread = await conn.execute(
      `SELECT thread_id FROM (
         SELECT thread_id FROM counseling_threads WHERE teacher_id = :tid AND student_id = :sid
          ORDER BY created_at ASC
       ) WHERE ROWNUM <= 1`,
      { tid: req.user.id, sid }
    );

    let threadId = thread.rows[0]?.THREAD_ID;
    if (!threadId) {
      const threadInsert = await conn.execute(
        `INSERT INTO counseling_threads (student_id, teacher_id, title) VALUES (:sid, :tid, :title)
         RETURNING thread_id INTO :outId`,
        {
          sid, tid: req.user.id, title: title || `${category} Counseling`,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      threadId = threadInsert.outBinds.outId[0];
    }

    let newSessionId;
    try {
      const insert = await conn.execute(
        `INSERT INTO counseling_sessions (
           thread_id, teacher_id, title, subject, topic_category, category,
           note, reason, private_note, session_date, appointment_date, session_time, start_time,
           status, source, follow_up_needed, follow_up_due_date, is_private, requested_at
         ) VALUES (
           :thid, :tid, :title, :subj, :cat, :cat,
           :note, :rsn, :pnote, TO_DATE(:dt, 'YYYY-MM-DD'), TO_DATE(:dt, 'YYYY-MM-DD'), :tm, :tm,
           'confirmed', 'teacher_scheduled', :follow,
           ${followUpDueDate ? `TO_DATE(:dueDate, 'YYYY-MM-DD')` : 'NULL'},
           :isPriv, SYSTIMESTAMP
         ) RETURNING session_id INTO :outId`,
        {
          thid: threadId,
          tid: req.user.id,
          title: title || category,
          subj: title || category,
          cat: category,
          note: note || null,
          rsn: note || null,
          pnote: privateNote || null,
          dt: dtStr,
          tm: time,
          follow: followUpNeeded ? 1 : 0,
          ...(followUpDueDate ? { dueDate: String(followUpDueDate).substring(0, 10) } : {}),
          isPriv: isPrivate ? 1 : 0,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      newSessionId = insert.outBinds.outId[0];
    } catch (err) {
      if (err.errorNum === 1) {
        throw httpError(409, 'This counseling slot has already been booked.');
      }
      throw err;
    }

    // Notify student
    await notifyUser(
      conn,
      sid,
      'counseling_scheduled',
      `A counselling session has been scheduled with ${req.user.name || 'your teacher'} on ${dtStr} at ${fmtTime(time)}.`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Session Created',
      action: `Logged a counseling session with student #${sid}`,
      entityType: 'counseling_session',
      entityId: newSessionId,
    });

    await conn.commit();
    return newSessionId;
  });

  sendJson(res, 201, { sessionId });
}

router.post('/api/counseling/sessions', handle(handleTeacherDirectSession, 'Failed to log session.'));
router.post('/api/counseling/direct', handle(handleTeacherDirectSession, 'Failed to log session.'));

// ---------------------------------------------------------------------------
// 6. View Sessions with Privacy & Audit Logging
// ---------------------------------------------------------------------------

router.get('/api/counseling/sessions', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const { threadId, studentId, teacherId, status } = req.query;

  const result = await withConnection(async (conn) => {
    let sql = `
      SELECT cs.session_id, cs.title, cs.topic_category, cs.session_date, cs.session_time,
             cs.status, cs.source, cs.follow_up_needed, cs.follow_up_due_date, cs.is_private,
             cs.decline_reason, cs.cancellation_reason, cs.created_at,
             th.thread_id, th.student_id, th.teacher_id,
             su.full_name AS student_name, st.student_code, st.department AS student_department,
             tu.full_name AS teacher_name, t.department AS teacher_department
    `;

    // Note fields selection based on role:
    if (req.user.role === 'teacher') {
      sql += `, cs.note, cs.private_note `;
    } else if (req.user.role === 'student') {
      // Students see cs.note only if is_private = 0; private_note is NEVER selected
      sql += `, CASE WHEN cs.is_private = 1 THEN NULL ELSE cs.note END AS note `;
    }
    // Admin: NEVER selects note columns in SQL query (strictly omitted from SELECT list)

    sql += `
        FROM counseling_sessions cs
        JOIN counseling_threads th ON th.thread_id = cs.thread_id
        JOIN users su ON su.user_id = th.student_id
        JOIN students st ON st.student_id = th.student_id
        JOIN teachers t ON t.teacher_id = th.teacher_id
        JOIN users tu ON tu.user_id = t.teacher_id
       WHERE 1=1
    `;

    const binds = {};

    if (req.user.role === 'teacher') {
      // Teachers can only view their own sessions
      sql += ` AND th.teacher_id = :myTeacherId `;
      binds.myTeacherId = req.user.id;
      if (studentId) {
        sql += ` AND th.student_id = :sid `;
        binds.sid = Number(studentId);
      }
    } else if (req.user.role === 'student') {
      // Students can only view their own sessions
      sql += ` AND th.student_id = :myStudentId `;
      binds.myStudentId = req.user.id;
      if (teacherId) {
        sql += ` AND th.teacher_id = :tid `;
        binds.tid = Number(teacherId);
      }
    }

    if (threadId) {
      sql += ` AND cs.thread_id = :thId `;
      binds.thId = Number(threadId);
    }
    if (status) {
      sql += ` AND cs.status = :stFilter `;
      binds.stFilter = status;
    }

    sql += ` ORDER BY cs.session_date DESC, cs.session_time DESC`;

    const rows = await conn.execute(sql, binds);

    // Audit log if teacher is reading session notes
    if (req.user.role === 'teacher' && rows.rows.length > 0) {
      const targetEntity = studentId ? `student #${studentId}` : `counseling sessions list`;
      await logActivity(conn, {
        actorUserId: req.user.id,
        activityType: 'Counseling Notes Read',
        action: `Teacher viewed counseling notes for ${targetEntity}`,
        entityType: 'counseling_notes',
        entityId: studentId ? Number(studentId) : null,
      });
      await conn.commit();
    }

    return rows.rows.map((r) => {
      const followUpStatus = computeFollowUpStatus(r.FOLLOW_UP_NEEDED, r.FOLLOW_UP_DUE_DATE, r.SESSION_DATE);
      const sessItem = {
        id: r.SESSION_ID,
        threadId: r.THREAD_ID,
        title: r.TITLE,
        topicCategory: r.TOPIC_CATEGORY,
        date: fmtDate(r.SESSION_DATE),
        time: r.SESSION_TIME,
        formattedTime: fmtTime(r.SESSION_TIME),
        status: r.STATUS,
        source: r.SOURCE,
        isPrivate: !!r.IS_PRIVATE,
        followUpNeeded: !!r.FOLLOW_UP_NEEDED,
        followUpDueDate: r.FOLLOW_UP_DUE_DATE ? fmtDate(r.FOLLOW_UP_DUE_DATE) : null,
        followUpStatus,
        declineReason: r.DECLINE_REASON,
        cancellationReason: r.CANCELLATION_REASON,
        studentId: r.STUDENT_ID,
        studentName: r.STUDENT_NAME,
        studentCode: r.STUDENT_CODE,
        studentDepartment: r.STUDENT_DEPARTMENT,
        teacherId: r.TEACHER_ID,
        teacherName: r.TEACHER_NAME,
        teacherDepartment: r.TEACHER_DEPARTMENT,
        createdAt: r.CREATED_AT,
      };
      if (req.user.role === 'teacher') {
        sessItem.note = r.NOTE;
        sessItem.privateNote = r.PRIVATE_NOTE;
      } else if (req.user.role === 'student') {
        sessItem.note = r.NOTE;
      }
      return sessItem;
    });
  });

  sendJson(res, 200, { sessions: result });
}, 'Failed to load sessions.'));

router.get('/api/counseling/sessions/:id', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const sid = Number(req.params.id);

  let selectNoteCols = '';
  if (req.user.role === 'teacher') {
    selectNoteCols = ', cs.note, cs.private_note';
  } else if (req.user.role === 'student') {
    selectNoteCols = ', CASE WHEN cs.is_private = 1 THEN NULL ELSE cs.note END AS note';
  }

  const result = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.title, cs.subject, cs.topic_category, cs.category,
              cs.session_date, cs.appointment_date, cs.session_time, cs.start_time,
              cs.status, cs.source, cs.follow_up_needed, cs.follow_up_due_date, cs.is_private,
              cs.decline_reason, cs.cancellation_reason, cs.created_at, cs.requested_at,
              th.thread_id, th.student_id, th.teacher_id,
              su.full_name AS student_name, st.student_code, st.department AS student_department,
              tu.full_name AS teacher_name, t.department AS teacher_department
              ${selectNoteCols}
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users su ON su.user_id = th.student_id
         JOIN students st ON st.student_id = th.student_id
         JOIN teachers t ON t.teacher_id = th.teacher_id
         JOIN users tu ON tu.user_id = t.teacher_id
        WHERE cs.session_id = :sid`,
      { sid }
    );
    if (q.rows.length === 0) return null;
    const r = q.rows[0];
    if (req.user.role === 'student' && req.user.id !== r.STUDENT_ID) {
      throw httpError(403, "Unauthorized to act on another student's appointment.");
    }
    if (req.user.role === 'teacher' && req.user.id !== r.TEACHER_ID && req.user.role !== 'admin') {
      throw httpError(403, "Unauthorized to act on another teacher's appointment.");
    }
    const followUpStatus = computeFollowUpStatus(r.FOLLOW_UP_NEEDED, r.FOLLOW_UP_DUE_DATE, r.SESSION_DATE);
    const sessObj = {
      id: r.SESSION_ID,
      threadId: r.THREAD_ID,
      title: r.TITLE,
      subject: r.SUBJECT || r.TITLE,
      topicCategory: r.TOPIC_CATEGORY,
      category: r.CATEGORY || r.TOPIC_CATEGORY,
      date: fmtDate(r.SESSION_DATE),
      time: r.SESSION_TIME,
      formattedTime: fmtTime(r.SESSION_TIME),
      status: r.STATUS,
      source: r.SOURCE,
      isPrivate: !!r.IS_PRIVATE,
      followUpNeeded: !!r.FOLLOW_UP_NEEDED,
      followUpDueDate: r.FOLLOW_UP_DUE_DATE ? fmtDate(r.FOLLOW_UP_DUE_DATE) : null,
      followUpStatus,
      declineReason: r.DECLINE_REASON,
      cancellationReason: r.CANCELLATION_REASON,
      studentId: r.STUDENT_ID,
      studentName: r.STUDENT_NAME,
      studentCode: r.STUDENT_CODE,
      studentDepartment: r.STUDENT_DEPARTMENT,
      teacherId: r.TEACHER_ID,
      teacherName: r.TEACHER_NAME,
      teacherDepartment: r.TEACHER_DEPARTMENT,
      createdAt: r.CREATED_AT,
      requestedAt: r.REQUESTED_AT,
    };
    if (req.user.role === 'teacher') {
      sessObj.note = r.NOTE;
      sessObj.privateNote = r.PRIVATE_NOTE;
    } else if (req.user.role === 'student') {
      sessObj.note = r.NOTE;
    }
    return sessObj;
  });
  if (!result) return sendError(res, 404, 'Session not found.');
  sendJson(res, 200, { session: result });
}, 'Failed to get session.'));

// ---------------------------------------------------------------------------
// 7. Appointment Lifecycle Endpoints
// ---------------------------------------------------------------------------

// Teacher Confirms a Requested Session
router.patch('/api/counseling/sessions/:id/confirm', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.status, cs.session_date, cs.session_time, cs.topic_category,
              th.student_id, th.teacher_id, tu.full_name AS teacher_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users tu ON tu.user_id = th.teacher_id
        WHERE cs.session_id = :sid AND th.teacher_id = :tid`,
      { sid, tid: req.user.id }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = q.rows[0];

    if (sess.STATUS !== 'requested') {
      throw httpError(409, `Cannot confirm session with current status '${sess.STATUS}'.`);
    }

    await conn.execute(
      `UPDATE counseling_sessions SET status = 'confirmed' WHERE session_id = :sid`,
      { sid }
    );

    await notifyUser(
      conn,
      sess.STUDENT_ID,
      'counseling_confirmed',
      `Your counselling request on ${fmtDate(sess.SESSION_DATE)} at ${fmtTime(sess.SESSION_TIME)} has been confirmed by ${sess.TEACHER_NAME}.`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Confirmed',
      action: `Confirmed counseling session #${sid} with student #${sess.STUDENT_ID}`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Counseling session confirmed.' });
}, 'Failed to confirm session.'));

// Teacher Declines a Requested Session (with mandatory reason)
router.patch('/api/counseling/sessions/:id/decline', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);
  const { reason } = await readJsonBody(req);

  if (!reason || !reason.trim()) {
    return sendError(res, 400, 'Decline reason is required.');
  }

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.status, cs.session_date, cs.session_time,
              th.student_id, th.teacher_id, tu.full_name AS teacher_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users tu ON tu.user_id = th.teacher_id
        WHERE cs.session_id = :sid AND th.teacher_id = :tid`,
      { sid, tid: req.user.id }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = q.rows[0];

    if (sess.STATUS !== 'requested') {
      throw httpError(409, `Cannot decline session with status '${sess.STATUS}'.`);
    }

    await conn.execute(
      `UPDATE counseling_sessions SET status = 'declined', decline_reason = :reason WHERE session_id = :sid`,
      { reason: reason.trim(), sid }
    );

    await notifyUser(
      conn,
      sess.STUDENT_ID,
      'counseling_declined',
      `Your counselling request for ${fmtDate(sess.SESSION_DATE)} was declined by ${sess.TEACHER_NAME}: "${reason.trim()}".`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Declined',
      action: `Declined counseling session #${sid} (Reason: ${reason.trim()})`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Counseling session declined.' });
}, 'Failed to decline session.'));

// Teacher or Student Cancels a Session
router.patch('/api/counseling/sessions/:id/cancel', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const sid = Number(req.params.id);
  const { reason } = await readJsonBody(req);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.status, cs.session_date, cs.session_time,
              th.student_id, th.teacher_id, su.full_name AS student_name, tu.full_name AS teacher_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users su ON su.user_id = th.student_id
         JOIN users tu ON tu.user_id = th.teacher_id
        WHERE cs.session_id = :sid`,
      { sid }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = q.rows[0];

    const isTeacher = req.user.id === sess.TEACHER_ID;
    const isStudent = req.user.id === sess.STUDENT_ID;
    if (!isTeacher && !isStudent && req.user.role !== 'admin') {
      throw httpError(403, "Unauthorized to act on another student's appointment.");
    }

    if (!['requested', 'confirmed', 'scheduled'].includes(sess.STATUS)) {
      throw httpError(409, `Cannot cancel session with status '${sess.STATUS}'.`);
    }

    const cancelReason = (reason || '').trim() || (isTeacher ? 'Cancelled by teacher' : 'Cancelled by student');

    await conn.execute(
      `UPDATE counseling_sessions SET status = 'cancelled', cancellation_reason = :reason WHERE session_id = :sid`,
      { reason: cancelReason, sid }
    );

    if (isTeacher) {
      await notifyUser(
        conn,
        sess.STUDENT_ID,
        'counseling_cancelled',
        `Your counselling session with ${sess.TEACHER_NAME} on ${fmtDate(sess.SESSION_DATE)} at ${fmtTime(sess.SESSION_TIME)} has been cancelled (${cancelReason}).`
      );
    } else {
      await notifyUser(
        conn,
        sess.TEACHER_ID,
        'counseling_cancelled',
        `Counselling session with ${sess.STUDENT_NAME} on ${fmtDate(sess.SESSION_DATE)} at ${fmtTime(sess.SESSION_TIME)} was cancelled by student (${cancelReason}).`
      );
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Cancelled',
      action: `Cancelled counseling session #${sid} (${cancelReason})`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Counseling session cancelled.' });
}, 'Failed to cancel session.'));

// Teacher Marks Session In Progress
async function handleStartSession(req, res) {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.status FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE cs.session_id = :sid AND th.teacher_id = :tid`,
      { sid, tid: req.user.id }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    if (!['confirmed', 'scheduled'].includes(q.rows[0].STATUS)) {
      throw httpError(409, `Cannot set session to in_progress from '${q.rows[0].STATUS}'.`);
    }

    await conn.execute(`UPDATE counseling_sessions SET status = 'in_progress' WHERE session_id = :sid`, { sid });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Session marked in progress.' });
}

router.patch('/api/counseling/sessions/:id/in-progress', handle(handleStartSession, 'Failed to mark session in progress.'));
router.patch('/api/counseling/sessions/:id/start', handle(handleStartSession, 'Failed to mark session in progress.'));

// Teacher Completes a Session
async function handleCompleteSession(req, res) {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);
  const { note, privateNote, followUpNeeded, followUpDueDate, isPrivate } = await readJsonBody(req);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.status, cs.note, cs.private_note, th.student_id, su.full_name AS student_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users su ON su.user_id = th.student_id
        WHERE cs.session_id = :sid AND th.teacher_id = :tid`,
      { sid, tid: req.user.id }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = q.rows[0];

    if (!['in_progress', 'confirmed', 'scheduled'].includes(sess.STATUS)) {
      throw httpError(409, `Cannot complete session with status '${sess.STATUS}'.`);
    }

    const finalNote = note !== undefined ? note : sess.NOTE;
    const finalPnote = privateNote !== undefined ? privateNote : sess.PRIVATE_NOTE;

    await conn.execute(
      `UPDATE counseling_sessions
          SET status = 'completed',
               note = :note,
               private_note = :pnote,
               follow_up_needed = :fNeeded,
               follow_up_due_date = ${followUpDueDate ? `TO_DATE(:dueDate, 'YYYY-MM-DD')` : 'follow_up_due_date'},
               is_private = :isPriv
         WHERE session_id = :sid`,
      {
        note: finalNote || null,
        pnote: finalPnote || null,
        fNeeded: followUpNeeded ? 1 : 0,
        ...(followUpDueDate ? { dueDate: String(followUpDueDate).substring(0, 10) } : {}),
        isPriv: isPrivate ? 1 : 0,
        sid,
      }
    );

    if (followUpNeeded) {
      const due = followUpDueDate ? String(followUpDueDate).substring(0, 10) : fmtDate(new Date(Date.now() + 7 * 86400000));
      await conn.execute(
        `INSERT INTO follow_ups (session_id, student_id, teacher_id, subject, due_date, priority, status)
         VALUES (:sid, :stuId, :tid, 'Session Follow-up', TO_DATE(:dDate, 'YYYY-MM-DD'), 'medium', 'pending')`,
        { sid, stuId: q.rows[0].STUDENT_ID, tid: req.user.id, dDate: due }
      );
    }

    // Notify student that session completed
    await notifyUser(
      conn,
      q.rows[0].STUDENT_ID,
      'counseling_completed',
      `Your counselling session has been completed. You may now view notes and leave feedback.`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Completed',
      action: `Completed counseling session #${sid} with student ${q.rows[0].STUDENT_NAME}`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Counseling session completed.' });
}

router.patch('/api/counseling/sessions/:id/complete', handle(handleCompleteSession, 'Failed to complete session.'));
router.patch('/api/counseling/sessions/:id/end', handle(handleCompleteSession, 'Failed to complete session.'));

// Teacher Marks Session No Show
router.patch('/api/counseling/sessions/:id/no-show', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, th.student_id, cs.session_date, cs.session_time, cs.status
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE cs.session_id = :sid AND th.teacher_id = :tid`,
      { sid, tid: req.user.id }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    if (!['confirmed', 'scheduled'].includes(q.rows[0].STATUS)) {
      throw httpError(409, `Cannot mark session no-show with status '${q.rows[0].STATUS}'.`);
    }

    await conn.execute(`UPDATE counseling_sessions SET status = 'no_show' WHERE session_id = :sid`, { sid });

    await notifyUser(
      conn,
      q.rows[0].STUDENT_ID,
      'counseling_no_show',
      `You were marked as no-show for your counselling session on ${fmtDate(q.rows[0].SESSION_DATE)} at ${fmtTime(q.rows[0].SESSION_TIME)}.`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling No-Show',
      action: `Marked student #${q.rows[0].STUDENT_ID} as no-show for counseling session #${sid}`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Session marked as no-show.' });
}, 'Failed to mark no-show.'));

// Teacher or Student Reschedules Session (Reschedule handled as event)
router.patch('/api/counseling/sessions/:id/reschedule', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const sid = Number(req.params.id);
  const { date, time, reason } = await readJsonBody(req);

  if (!date || !time) return sendError(res, 400, 'date and time are required for rescheduling.');

  const dtStr = String(date).trim().substring(0, 10);
  const todayStr = fmtDate(new Date());
  if (dtStr < todayStr) return sendError(res, 400, 'Cannot reschedule to a past date.');

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.session_date, cs.session_time, cs.status,
              th.student_id, th.teacher_id, tu.full_name AS teacher_name, su.full_name AS student_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users tu ON tu.user_id = th.teacher_id
         JOIN users su ON su.user_id = th.student_id
        WHERE cs.session_id = :sid`,
      { sid }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = q.rows[0];

    const isTeacher = req.user.id === sess.TEACHER_ID;
    const isStudent = req.user.id === sess.STUDENT_ID;
    if (!isTeacher && !isStudent && req.user.role !== 'admin') {
      throw httpError(403, "Unauthorized to act on another student's appointment.");
    }

    if (!['requested', 'confirmed', 'scheduled'].includes(sess.STATUS)) {
      throw httpError(409, `Cannot reschedule session with status '${sess.STATUS}'.`);
    }

    // Check teacher slot conflict at new time
    const clash = await conn.execute(
      `SELECT cs.session_id FROM counseling_sessions cs
        WHERE cs.teacher_id = :tid
          AND cs.session_id <> :sid
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.session_time = :tm
          AND cs.status NOT IN ('cancelled', 'declined')`,
      { tid: sess.TEACHER_ID, sid, dt: dtStr, tm: time }
    );
    if (clash.rows.length > 0) {
      throw httpError(409, `Teacher is already booked at ${fmtTime(time)} on ${dtStr}.`);
    }

    const oldDateStr = fmtDate(sess.SESSION_DATE);
    const oldTimeStr = fmtTime(sess.SESSION_TIME);

    try {
      await conn.execute(
        `UPDATE counseling_sessions
            SET session_date = TO_DATE(:dt, 'YYYY-MM-DD'),
                appointment_date = TO_DATE(:dt, 'YYYY-MM-DD'),
                session_time = :tm,
                start_time = :tm,
                status = 'confirmed'
          WHERE session_id = :sid`,
        { dt: dtStr, tm: time, sid }
      );
    } catch (err) {
      if (err.errorNum === 1) {
        throw httpError(409, `Teacher is already booked at ${fmtTime(time)} on ${dtStr}.`);
      }
      throw err;
    }

    const targetNotifyUser = isTeacher ? sess.STUDENT_ID : sess.TEACHER_ID;
    const actorName = isTeacher ? sess.TEACHER_NAME : sess.STUDENT_NAME;

    await notifyUser(
      conn,
      targetNotifyUser,
      'counseling_rescheduled',
      `Counselling session was rescheduled by ${actorName} from ${oldDateStr} ${oldTimeStr} to ${dtStr} ${fmtTime(time)} (${reason || 'Rescheduled'}).`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Rescheduled',
      action: `Rescheduled counseling session #${sid} from ${oldDateStr} ${oldTimeStr} to ${dtStr} ${time}`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Counseling session rescheduled.' });
}, 'Failed to reschedule session.'));

// ---------------------------------------------------------------------------
// 7. Structured Session Notes
// ---------------------------------------------------------------------------

// GET /api/counseling/sessions/:id/notes
// Teacher owner: full access (private and shared).
// Student owner: shared notes only (visibility = 'shared').
// Other teacher: 403 Forbidden.
// Admin: 403 Forbidden (privacy-by-design, notes strictly confidential).
// Every note read writes an audit-log entry.
router.get('/api/counseling/sessions/:id/notes', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const sid = Number(req.params.id);

  if (req.user.role === 'admin') {
    throw httpError(403, 'Session notes are confidential and inaccessible to administrators.');
  }

  const result = await withConnection(async (conn) => {
    const sessQ = await conn.execute(
      `SELECT cs.session_id, th.student_id, th.teacher_id
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE cs.session_id = :sid`,
      { sid }
    );
    if (sessQ.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = sessQ.rows[0];

    if (req.user.role === 'teacher' && req.user.id !== sess.TEACHER_ID) {
      throw httpError(403, 'Unauthorized: Other teachers cannot access notes for this session.');
    }
    if (req.user.role === 'student' && req.user.id !== sess.STUDENT_ID) {
      throw httpError(403, "Unauthorized: Cannot access notes for another student's session.");
    }

    let notesQ;
    if (req.user.role === 'teacher') {
      notesQ = await conn.execute(
        `SELECT note_id, session_id, problem, summary, observation, advice,
                recommended_actions, additional, visibility, author_id, created_at, updated_at
           FROM session_notes
          WHERE session_id = :sid
          ORDER BY created_at ASC`,
        { sid }
      );
    } else {
      // Student: shared notes only
      notesQ = await conn.execute(
        `SELECT note_id, session_id, problem, summary, observation, advice,
                recommended_actions, additional, visibility, author_id, created_at, updated_at
           FROM session_notes
          WHERE session_id = :sid
            AND visibility = 'shared'
          ORDER BY created_at ASC`,
        { sid }
      );
    }

    // Every note read writes an audit-log entry
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Notes Read',
      action: `${req.user.role === 'teacher' ? 'Teacher' : 'Student'} read counseling notes for session #${sid}`,
      entityType: 'session_notes',
      entityId: sid,
    });
    await conn.commit();

    return notesQ.rows.map((n) => ({
      noteId: n.NOTE_ID,
      sessionId: n.SESSION_ID,
      problem: n.PROBLEM,
      summary: n.SUMMARY,
      observation: n.OBSERVATION,
      advice: n.ADVICE,
      recommendedActions: n.RECOMMENDED_ACTIONS,
      additional: n.ADDITIONAL,
      visibility: n.VISIBILITY,
      authorId: n.AUTHOR_ID,
      createdAt: n.CREATED_AT,
      updatedAt: n.UPDATED_AT,
    }));
  });

  sendJson(res, 200, { notes: result });
}, 'Failed to load session notes.'));

// POST /api/counseling/sessions/:id/notes
router.post('/api/counseling/sessions/:id/notes', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);
  const {
    problem, summary, observation, advice, recommendedActions, additional, visibility = 'private'
  } = await readJsonBody(req);

  const cleanVisibility = visibility === 'shared' ? 'shared' : 'private';

  const noteId = await withConnection(async (conn) => {
    const sessQ = await conn.execute(
      `SELECT cs.session_id, th.teacher_id, th.student_id
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE cs.session_id = :sid`,
      { sid }
    );
    if (sessQ.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    if (sessQ.rows[0].TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Unauthorized: Other teachers cannot create notes for this session.');
    }

    const ins = await conn.execute(
      `INSERT INTO session_notes (
         session_id, problem, summary, observation, advice,
         recommended_actions, additional, visibility, author_id
       ) VALUES (
         :sid, :problem, :summary, :observation, :advice,
         :recommendedActions, :additional, :visibility, :authorId
       ) RETURNING note_id INTO :outId`,
      {
        sid,
        problem: problem || null,
        summary: summary || null,
        observation: observation || null,
        advice: advice || null,
        recommendedActions: recommendedActions || null,
        additional: additional || null,
        visibility: cleanVisibility,
        authorId: req.user.id,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );

    const createdId = ins.outBinds.outId[0];

    // Sync to legacy columns for backwards-compatibility
    if (cleanVisibility === 'shared' && summary) {
      await conn.execute(
        `UPDATE counseling_sessions SET note = :summary, is_private = 0 WHERE session_id = :sid`,
        { summary, sid }
      );
    } else if (cleanVisibility === 'private' && summary) {
      await conn.execute(
        `UPDATE counseling_sessions SET private_note = :summary, is_private = 1 WHERE session_id = :sid`,
        { summary, sid }
      );
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Note Created',
      action: `Created ${cleanVisibility} note #${createdId} for session #${sid}`,
      entityType: 'session_notes',
      entityId: createdId,
    });
    await conn.commit();

    return createdId;
  });

  sendJson(res, 201, { noteId, message: 'Session note created successfully.' });
}, 'Failed to create session note.'));

// PUT /api/counseling/sessions/:id/notes/:noteId
router.put('/api/counseling/sessions/:id/notes/:noteId', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);
  const noteId = Number(req.params.noteId);
  const {
    problem, summary, observation, advice, recommendedActions, additional, visibility
  } = await readJsonBody(req);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT sn.note_id, sn.session_id, th.teacher_id
         FROM session_notes sn
         JOIN counseling_sessions cs ON cs.session_id = sn.session_id
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE sn.note_id = :noteId AND sn.session_id = :sid`,
      { noteId, sid }
    );
    if (q.rows.length === 0) throw httpError(404, 'Note not found.');
    if (q.rows[0].TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Unauthorized: Other teachers cannot update this note.');
    }

    const setClauses = ['updated_at = SYSTIMESTAMP'];
    const execBinds = { sid, noteId };
    if (problem !== undefined) { setClauses.push('problem = :problem'); execBinds.problem = problem || null; }
    if (summary !== undefined) { setClauses.push('summary = :summary'); execBinds.summary = summary || null; }
    if (observation !== undefined) { setClauses.push('observation = :observation'); execBinds.observation = observation || null; }
    if (advice !== undefined) { setClauses.push('advice = :advice'); execBinds.advice = advice || null; }
    if (recommendedActions !== undefined) { setClauses.push('recommended_actions = :recommendedActions'); execBinds.recommendedActions = recommendedActions || null; }
    if (additional !== undefined) { setClauses.push('additional = :additional'); execBinds.additional = additional || null; }
    if (visibility !== undefined) { setClauses.push('visibility = :visibility'); execBinds.visibility = visibility === 'shared' ? 'shared' : 'private'; }

    await conn.execute(
      `UPDATE session_notes SET ${setClauses.join(', ')} WHERE note_id = :noteId AND session_id = :sid`,
      execBinds
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Note Updated',
      action: `Updated note #${noteId} for session #${sid}`,
      entityType: 'session_notes',
      entityId: noteId,
    });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Note updated successfully.' });
}, 'Failed to update note.'));

// Teacher Updates Notes & Follow-up (Backwards-Compatible Endpoint)
router.patch('/api/counseling/sessions/:id/notes', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);
  const {
    note, privateNote, isPrivate, followUpNeeded, followUpDueDate,
    problem, summary, observation, advice, recommendedActions, additional, visibility
  } = await readJsonBody(req);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.note, cs.private_note, cs.is_private, cs.follow_up_needed,
              th.student_id, th.teacher_id, cs.subject, cs.title
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE cs.session_id = :sid AND th.teacher_id = :tid`,
      { sid, tid: req.user.id }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = q.rows[0];
    const finalNote = note !== undefined ? note : sess.NOTE;
    const finalPnote = privateNote !== undefined ? privateNote : sess.PRIVATE_NOTE;
    const finalPriv = isPrivate !== undefined ? (isPrivate ? 1 : 0) : sess.IS_PRIVATE;
    const finalFollow = followUpNeeded !== undefined ? (followUpNeeded ? 1 : 0) : sess.FOLLOW_UP_NEEDED;

    await conn.execute(
      `UPDATE counseling_sessions
          SET note = :note,
              private_note = :pnote,
              is_private = :isPriv,
              follow_up_needed = :fNeeded,
              follow_up_due_date = ${followUpDueDate ? `TO_DATE(:dueDate, 'YYYY-MM-DD')` : 'follow_up_due_date'}
        WHERE session_id = :sid`,
      {
        note: finalNote || null,
        pnote: finalPnote || null,
        isPriv: finalPriv,
        fNeeded: finalFollow,
        ...(followUpDueDate ? { dueDate: String(followUpDueDate).substring(0, 10) } : {}),
        sid,
      }
    );

    // Sync structured note if provided
    if (problem || summary || observation || advice || recommendedActions || additional) {
      const vis = visibility || (finalPriv === 1 ? 'private' : 'shared');
      await conn.execute(
        `INSERT INTO session_notes (
           session_id, problem, summary, observation, advice,
           recommended_actions, additional, visibility, author_id
         ) VALUES (
           :sid, :problem, :summary, :observation, :advice,
           :recommendedActions, :additional, :visibility, :authorId
         )`,
        {
          sid,
          problem: problem || null,
          summary: summary || finalNote || null,
          observation: observation || null,
          advice: advice || null,
          recommendedActions: recommendedActions || null,
          additional: additional || null,
          visibility: vis,
          authorId: req.user.id,
        }
      );
    }

    // Sync follow_ups table if follow-up is flagged
    if (finalFollow === 1 && followUpDueDate) {
      const existingFu = await conn.execute(
        `SELECT followup_id FROM follow_ups WHERE session_id = :sid AND status = 'pending'`,
        { sid }
      );
      if (existingFu.rows.length === 0) {
        await conn.execute(
          `INSERT INTO follow_ups (session_id, student_id, teacher_id, subject, due_date, priority, status)
           VALUES (:sid, :stuId, :tid, :subj, TO_DATE(:dDate, 'YYYY-MM-DD'), 'medium', 'pending')`,
          {
            sid,
            stuId: sess.STUDENT_ID,
            tid: req.user.id,
            subj: sess.SUBJECT || sess.TITLE || 'Counseling Follow-up',
            dDate: String(followUpDueDate).substring(0, 10),
          }
        );
      } else {
        await conn.execute(
          `UPDATE follow_ups SET due_date = TO_DATE(:dDate, 'YYYY-MM-DD'), updated_at = SYSTIMESTAMP
            WHERE followup_id = :fid`,
          {
            dDate: String(followUpDueDate).substring(0, 10),
            fid: existingFu.rows[0].FOLLOWUP_ID,
          }
        );
      }
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Notes Updated',
      action: `Updated counseling notes for session #${sid}`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Notes updated.' });
}, 'Failed to update notes.'));

// ---------------------------------------------------------------------------
// 8. Follow-Up Resolution & Follow-Up List
// ---------------------------------------------------------------------------

// POST /api/counseling/sessions/:id/follow-ups (Teacher creates follow-up)
router.post('/api/counseling/sessions/:id/follow-ups', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);
  const { subject, description, dueDate, priority = 'medium' } = await readJsonBody(req);

  if (!subject || !String(subject).trim()) {
    return sendError(res, 400, 'Follow-up subject is required.');
  }
  if (!dueDate) {
    return sendError(res, 400, 'Follow-up due date is required.');
  }

  const cleanPriority = ['low', 'medium', 'high', 'urgent'].includes(priority) ? priority : 'medium';

  const followupId = await withConnection(async (conn) => {
    const sessQ = await conn.execute(
      `SELECT cs.session_id, th.student_id, th.teacher_id, tu.full_name AS teacher_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users tu ON tu.user_id = th.teacher_id
        WHERE cs.session_id = :sid`,
      { sid }
    );
    if (sessQ.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    const sess = sessQ.rows[0];
    if (sess.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Unauthorized: Other teachers cannot create follow-ups for this session.');
    }

    const ins = await conn.execute(
      `INSERT INTO follow_ups (
         session_id, student_id, teacher_id, subject, description, due_date, priority, status
       ) VALUES (
         :sid, :stuId, :tid, :subj, :descText, TO_DATE(:dDate, 'YYYY-MM-DD'), :prio, 'pending'
       ) RETURNING followup_id INTO :outId`,
      {
        sid,
        stuId: sess.STUDENT_ID,
        tid: req.user.id,
        subj: String(subject).trim(),
        descText: description ? String(description).trim() : null,
        dDate: String(dueDate).substring(0, 10),
        prio: cleanPriority,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );

    const fId = ins.outBinds.outId[0];

    // Mark session follow_up_needed = 1 and sync due date
    await conn.execute(
      `UPDATE counseling_sessions
          SET follow_up_needed = 1,
              follow_up_due_date = TO_DATE(:dDate, 'YYYY-MM-DD')
        WHERE session_id = :sid`,
      { dDate: String(dueDate).substring(0, 10), sid }
    );

    // Notify student
    await notifyUser(
      conn,
      sess.STUDENT_ID,
      'counseling_followup_assigned',
      `Action Item Assigned: ${sess.TEACHER_NAME || 'Your faculty mentor'} created a follow-up action for you: "${String(subject).trim()}" due ${String(dueDate).substring(0, 10)}.`,
      '/student/counseling.html'
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Follow-Up Created',
      action: `Created follow-up #${fId} ("${String(subject).trim()}") for session #${sid}`,
      entityType: 'follow_ups',
      entityId: fId,
    });

    await conn.commit();
    return fId;
  });

  sendJson(res, 201, { followupId, message: 'Follow-up created successfully.' });
}, 'Failed to create follow-up.'));

// PATCH /api/counseling/follow-ups/:id/resolve
router.patch('/api/counseling/follow-ups/:id/resolve', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const fid = Number(req.params.id);

  await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT followup_id, session_id, teacher_id, status FROM follow_ups WHERE followup_id = :fid`,
      { fid }
    );
    if (q.rows.length === 0) throw httpError(404, 'Follow-up not found.');
    if (q.rows[0].TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Unauthorized: Other teachers cannot resolve this follow-up.');
    }

    await conn.execute(
      `UPDATE follow_ups SET status = 'completed', resolved_at = SYSTIMESTAMP, updated_at = SYSTIMESTAMP WHERE followup_id = :fid`,
      { fid }
    );

    const sid = q.rows[0].SESSION_ID;
    if (sid) {
      // Check if any other pending follow-ups exist for this session
      const remaining = await conn.execute(
        `SELECT count(*) AS cnt FROM follow_ups WHERE session_id = :sid AND status = 'pending'`,
        { sid }
      );
      if (remaining.rows[0].CNT === 0) {
        await conn.execute(
          `UPDATE counseling_sessions SET follow_up_needed = 0 WHERE session_id = :sid`,
          { sid }
        );
      }
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Follow-Up Resolved',
      action: `Resolved follow-up #${fid}`,
      entityType: 'follow_ups',
      entityId: fid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Follow-up marked as resolved.' });
}, 'Failed to resolve follow-up.'));

// PATCH /api/counseling/sessions/:id/resolve-follow-up (Legacy session resolver)
router.patch('/api/counseling/sessions/:id/resolve-follow-up', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);

  await withConnection(async (conn) => {
    const resUpdate = await conn.execute(
      `UPDATE counseling_sessions
          SET follow_up_needed = 0
        WHERE session_id = :sid
          AND thread_id IN (SELECT thread_id FROM counseling_threads WHERE teacher_id = :tid)`,
      { sid, tid: req.user.id }
    );
    if (resUpdate.rowsAffected === 0) throw httpError(404, 'Counseling session not found.');

    // Also mark pending follow_ups for this session as completed
    await conn.execute(
      `UPDATE follow_ups SET status = 'completed', resolved_at = SYSTIMESTAMP, updated_at = SYSTIMESTAMP
        WHERE session_id = :sid AND teacher_id = :tid AND status = 'pending'`,
      { sid, tid: req.user.id }
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Follow-Up Resolved',
      action: `Resolved follow-up for counseling session #${sid}`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Follow-up marked as resolved.' });
}, 'Failed to resolve follow-up.'));

// Helper to compute derived follow-up fields dynamically in queries (NEVER stored)
function deriveFollowUpRow(r, todayStr) {
  const dueStr = r.DUE_DATE ? fmtDate(r.DUE_DATE) : null;
  let isDueToday = false;
  let isOverdue = false;
  let daysOverdue = 0;
  let derivedStatus = r.STATUS;

  if (r.STATUS === 'pending') {
    if (dueStr === todayStr) {
      isDueToday = true;
      derivedStatus = 'due_today';
    } else if (dueStr && dueStr < todayStr) {
      isOverdue = true;
      derivedStatus = 'overdue';
      const diffMs = new Date().setHours(0,0,0,0) - new Date(r.DUE_DATE).setHours(0,0,0,0);
      daysOverdue = Math.max(1, Math.floor(diffMs / 86400000));
    }
  }

  return {
    followupId: r.FOLLOWUP_ID,
    sessionId: r.SESSION_ID,
    studentId: r.STUDENT_ID,
    studentName: r.STUDENT_NAME || '',
    studentCode: r.STUDENT_CODE || '',
    studentDepartment: r.STUDENT_DEPARTMENT || '',
    teacherId: r.TEACHER_ID,
    teacherName: r.TEACHER_NAME || '',
    teacherDepartment: r.TEACHER_DEPARTMENT || '',
    subject: r.SUBJECT,
    title: r.SUBJECT,
    description: r.DESCRIPTION,
    dueDate: dueStr,
    followUpDueDate: dueStr,
    priority: r.PRIORITY,
    status: r.STATUS, // Stored: 'pending' | 'completed' | 'cancelled'
    derivedStatus,    // Derived: 'due_today' | 'overdue' | 'pending' | 'completed' | 'cancelled'
    followUpStatus: derivedStatus,
    isDueToday,
    isOverdue,
    daysOverdue,
    resolvedAt: r.RESOLVED_AT,
    createdAt: r.CREATED_AT,
  };
}

// GET /api/counseling/follow-ups (Teacher follow-ups)
router.get('/api/counseling/follow-ups', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const { filter } = req.query; // 'overdue' | 'due_today' | 'pending' | 'completed' | 'all'

  const result = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT fu.followup_id, fu.session_id, fu.student_id, fu.teacher_id,
              fu.subject, fu.description, fu.due_date, fu.priority, fu.status,
              fu.resolved_at, fu.created_at,
              su.full_name AS student_name, st.student_code, st.department AS student_department
         FROM follow_ups fu
         JOIN students st ON st.student_id = fu.student_id
         JOIN users su ON su.user_id = st.student_id
        WHERE fu.teacher_id = :tid
       UNION ALL
       SELECT NULL AS followup_id, cs.session_id, th.student_id, th.teacher_id,
              COALESCE(cs.subject, cs.title, 'Session Follow-up') AS subject,
              NULL AS description,
              COALESCE(cs.follow_up_due_date, cs.session_date + 7) AS due_date,
              'medium' AS priority,
              'pending' AS status,
              NULL AS resolved_at, cs.created_at,
              su.full_name AS student_name, st.student_code, st.department AS student_department
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN students st ON st.student_id = th.student_id
         JOIN users su ON su.user_id = st.student_id
        WHERE th.teacher_id = :tid
          AND cs.follow_up_needed = 1
          AND NOT EXISTS (SELECT 1 FROM follow_ups fu2 WHERE fu2.session_id = cs.session_id)
        ORDER BY due_date ASC, created_at ASC`,
      { tid: req.user.id }
    );

    const todayStr = fmtDate(new Date());
    let list = q.rows.map((r) => deriveFollowUpRow(r, todayStr));

    if (filter === 'overdue') {
      list = list.filter((f) => f.isOverdue && f.status === 'pending');
    } else if (filter === 'due_today') {
      list = list.filter((f) => f.isDueToday && f.status === 'pending');
    } else if (filter === 'pending') {
      list = list.filter((f) => f.status === 'pending');
    } else if (filter === 'completed') {
      list = list.filter((f) => f.status === 'completed');
    } else if (filter === 'all') {
      // keep all items
    } else {
      // Default: open (pending) follow-ups only
      list = list.filter((f) => f.status === 'pending');
    }

    return list;
  });

  sendJson(res, 200, { followups: result, followUps: result });
}, 'Failed to load follow-ups.'));

// GET /api/student/follow-ups (Student sees their follow-ups)
router.get('/api/student/follow-ups', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;

  const result = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT fu.followup_id, fu.session_id, fu.student_id, fu.teacher_id,
              fu.subject, fu.description, fu.due_date, fu.priority, fu.status,
              fu.resolved_at, fu.created_at,
              tu.full_name AS teacher_name, t.department AS teacher_department
         FROM follow_ups fu
         JOIN teachers t ON t.teacher_id = fu.teacher_id
         JOIN users tu ON tu.user_id = t.teacher_id
        WHERE fu.student_id = :sid
        ORDER BY fu.due_date ASC, fu.created_at ASC`,
      { sid: req.user.id }
    );

    const todayStr = fmtDate(new Date());
    return q.rows.map((r) => deriveFollowUpRow(r, todayStr));
  });

  sendJson(res, 200, { followups: result, followUps: result });
}, 'Failed to load student follow-ups.'));

// ---------------------------------------------------------------------------
// 9. Student Counselling Feedback & Admin Aggregation (Privacy Threshold)
// ---------------------------------------------------------------------------

// POST /api/counseling/sessions/:id/feedback
router.post('/api/counseling/sessions/:id/feedback', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const sid = Number(req.params.id);
  const {
    rating, ratingHelpfulness, ratingClarity, ratingPunctuality, ratingOverall,
    rating1, rating2, rating3, rating4,
    comment
  } = await readJsonBody(req);

  // Support 4 ratings + overall rating with fallback
  const rHelp = Number(ratingHelpfulness || rating1 || rating || 5);
  const rClar = Number(ratingClarity || rating2 || rating || 5);
  const rPunc = Number(ratingPunctuality || rating3 || rating || 5);
  const rOver = Number(ratingOverall || rating4 || rating || 5);
  const rMain = Number(rating || Math.round((rHelp + rClar + rPunc + rOver) / 4));

  for (const [name, val] of [
    ['rating', rMain],
    ['ratingHelpfulness', rHelp],
    ['ratingClarity', rClar],
    ['ratingPunctuality', rPunc],
    ['ratingOverall', rOver],
  ]) {
    if (!Number.isInteger(val) || val < 1 || val > 5) {
      return sendError(res, 400, `${name} must be an integer between 1 and 5.`);
    }
  }

  const feedbackId = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT cs.session_id, cs.status, th.student_id, th.teacher_id
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE cs.session_id = :sid`,
      { sid }
    );
    if (q.rows.length === 0) throw httpError(404, 'Counseling session not found.');
    if (q.rows[0].STUDENT_ID !== req.user.id) {
      throw httpError(403, "Unauthorized: Student cannot submit feedback for another student's appointment.");
    }
    if (q.rows[0].STATUS !== 'completed') {
      throw httpError(400, 'Feedback can only be submitted for completed sessions.');
    }

    const teacherId = q.rows[0].TEACHER_ID;

    const existing = await conn.execute(
      `SELECT feedback_id FROM feedback WHERE session_id = :sid`,
      { sid }
    );
    if (existing.rows.length > 0) {
      throw httpError(400, 'Feedback has already been submitted for this session.');
    }

    const ins = await conn.execute(
      `INSERT INTO feedback (
         student_id, teacher_id, session_id, rating,
         rating_helpfulness, rating_clarity, rating_punctuality, rating_overall,
         feedback_comment
       ) VALUES (
         :sidStudent, :tid, :sid, :rating,
         :rHelp, :rClar, :rPunc, :rOver,
         :fbComment
       ) RETURNING feedback_id INTO :outId`,
      {
        sidStudent: req.user.id,
        tid: teacherId,
        sid,
        rating: rMain,
        rHelp,
        rClar,
        rPunc,
        rOver,
        fbComment: (comment || '').trim() || null,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );

    const fId = ins.outBinds.outId[0];

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Feedback Submitted',
      action: `Submitted feedback for counseling session #${sid}`,
      entityType: 'feedback',
      entityId: fId,
    });

    await conn.commit();
    return fId;
  });

  sendJson(res, 201, { feedbackId, message: 'Feedback submitted successfully.' });
}, 'Failed to submit feedback.'));

// GET /api/teacher/counseling/feedback
// Teacher sees feedback WITHOUT student identity.
// Aggregates only if at least 3 responses.
router.get('/api/teacher/counseling/feedback', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;

  const result = await withConnection(async (conn) => {
    // Strictly omit student_id, student_name, student_code (privacy protection)
    const q = await conn.execute(
      `SELECT feedback_id, rating, rating_helpfulness, rating_clarity, rating_punctuality, rating_overall,
              feedback_comment, created_at
         FROM feedback
        WHERE teacher_id = :tid
        ORDER BY created_at DESC`,
      { tid: req.user.id }
    );

    const MIN_RESPONSES = 3;
    const total = q.rows.length;

    if (total < MIN_RESPONSES) {
      return {
        totalResponses: total,
        thresholdMet: false,
        message: `Minimum ${MIN_RESPONSES} responses required to view aggregate ratings and student comments.`,
        aggregates: null,
        comments: [],
      };
    }

    const avg = (key) => {
      const vals = q.rows.map((r) => Number(r[key] || r.RATING)).filter(Boolean);
      if (vals.length === 0) return 0;
      return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
    };

    const aggregates = {
      avgRating: avg('RATING'),
      avgHelpfulness: avg('RATING_HELPFULNESS'),
      avgClarity: avg('RATING_CLARITY'),
      avgPunctuality: avg('RATING_PUNCTUALITY'),
      avgOverall: avg('RATING_OVERALL'),
    };

    const comments = q.rows
      .filter((r) => r.FEEDBACK_COMMENT)
      .map((r) => ({
        feedbackId: r.FEEDBACK_ID,
        comment: r.FEEDBACK_COMMENT,
        rating: r.RATING,
        createdAt: r.CREATED_AT,
      }));

    return {
      totalResponses: total,
      thresholdMet: true,
      aggregates,
      comments,
    };
  });

  sendJson(res, 200, result);
}, 'Failed to load teacher feedback.'));

// GET /api/admin/counseling/feedback-summary
router.get('/api/admin/counseling/feedback-summary', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const result = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT t.teacher_id, tu.full_name AS teacher_name, t.department,
              COUNT(f.feedback_id) AS total_responses,
              ROUND(AVG(f.rating), 2) AS avg_rating,
              ROUND(AVG(COALESCE(f.rating_helpfulness, f.rating)), 2) AS avg_helpfulness,
              ROUND(AVG(COALESCE(f.rating_clarity, f.rating)), 2) AS avg_clarity,
              ROUND(AVG(COALESCE(f.rating_punctuality, f.rating)), 2) AS avg_punctuality,
              ROUND(AVG(COALESCE(f.rating_overall, f.rating)), 2) AS avg_overall
         FROM teachers t
         JOIN users tu ON tu.user_id = t.teacher_id
         LEFT JOIN feedback f ON f.teacher_id = t.teacher_id
        GROUP BY t.teacher_id, tu.full_name, t.department
        ORDER BY tu.full_name ASC`
    );

    const MIN_RESPONSES = 3;

    return q.rows.map((r) => {
      const count = r.TOTAL_RESPONSES || 0;
      const hasMinResponses = count >= MIN_RESPONSES;
      return {
        teacherId: r.TEACHER_ID,
        teacherName: r.TEACHER_NAME,
        department: r.DEPARTMENT,
        totalResponses: count,
        avgRating: hasMinResponses ? Number(r.AVG_RATING) : null,
        avgHelpfulness: hasMinResponses ? Number(r.AVG_HELPFULNESS) : null,
        avgClarity: hasMinResponses ? Number(r.AVG_CLARITY) : null,
        avgPunctuality: hasMinResponses ? Number(r.AVG_PUNCTUALITY) : null,
        avgOverall: hasMinResponses ? Number(r.AVG_OVERALL) : null,
        status: hasMinResponses ? 'sufficient_data' : `Insufficient data (< ${MIN_RESPONSES} responses)`,
      };
    });
  });

  sendJson(res, 200, { feedbackSummary: result });
}, 'Failed to load feedback summary.'));

// ---------------------------------------------------------------------------
// 9. ID-Based Consultation Logbook (Teacher & Student Read-Only Notes)
// ---------------------------------------------------------------------------

let consultationSchemaReady = false;
let consultationSchemaPromise = null;

async function ensureConsultationSchema(conn) {
  if (consultationSchemaReady) return;
  if (!consultationSchemaPromise) {
    consultationSchemaPromise = (async () => {
      const statements = [
        `ALTER TABLE counseling_sessions ADD (course_id NUMBER(10))`,
        `ALTER TABLE counseling_sessions ADD (private_note CLOB)`,
      ];
      for (const ddl of statements) {
        try {
          await conn.execute(ddl);
        } catch (err) {
          // ORA-01430: column being added already exists in table
          if (err && err.errorNum === 1430) continue;
          throw err;
        }
      }
      consultationSchemaReady = true;
    })().catch((err) => {
      consultationSchemaPromise = null;
      throw err;
    });
  }
  await consultationSchemaPromise;
}

function mapConsultationRow(r, { includePrivate = false } = {}) {
  const followUpNeeded = Number(r.FOLLOW_UP_NEEDED) === 1;
  const followUpDate = r.FOLLOW_UP_DUE_DATE ? fmtDate(r.FOLLOW_UP_DUE_DATE) : null;
  const sessionDate = r.SESSION_DATE ? fmtDate(r.SESSION_DATE) : null;
  const followUpStatus = followUpNeeded
    ? computeFollowUpStatus(true, r.FOLLOW_UP_DUE_DATE, r.SESSION_DATE)
    : (followUpDate ? 'completed' : 'none');

  const row = {
    id: r.SESSION_ID,
    student_id: r.STUDENT_CODE || null,
    student_user_id: r.STUDENT_USER_ID != null ? Number(r.STUDENT_USER_ID) : undefined,
    student_name: r.STUDENT_NAME || undefined,
    teacher_name: r.TEACHER_NAME || undefined,
    course_id: r.COURSE_ID != null ? Number(r.COURSE_ID) : null,
    course_name: r.COURSE_NAME || null,
    course_code: r.COURSE_CODE || null,
    topic: r.SUBJECT || r.TITLE || '',
    shared_notes: r.NOTE || r.REASON || '',
    follow_up_date: followUpDate,
    follow_up_status: followUpStatus,
    status: r.STATUS,
    session_date: sessionDate,
    created_at: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString() : null,
  };

  if (includePrivate) {
    row.private_notes = r.PRIVATE_NOTE || '';
  }

  return row;
}

async function findFreeConsultationTime(conn, teacherId, dateStr) {
  const { nowTime } = require('../lib/deadline').getDhakaDateAndTime();
  const baseMins = toMinutes(nowTime || '10:00');
  const existing = await conn.execute(
    `SELECT session_time
       FROM counseling_sessions
      WHERE teacher_id = :tid
        AND session_date = TO_DATE(:dt, 'YYYY-MM-DD')
        AND status NOT IN ('cancelled', 'declined')`,
    { tid: teacherId, dt: dateStr }
  );
  const taken = new Set(existing.rows.map((r) => String(r.SESSION_TIME || '').trim()));
  for (let offset = 0; offset < 1440; offset++) {
    const candidate = toHHMM((baseMins + offset) % 1440);
    if (!taken.has(candidate)) return candidate;
  }
  return nowTime || '10:00';
}

// GET /api/teacher/counseling/lookup?studentId=...&q=...
router.get('/api/teacher/counseling/lookup', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const rawStudentId = String(req.query.studentId || '').trim();
  const rawQuery = String(req.query.q || '').trim();

  if (!rawStudentId && !rawQuery) {
    return sendJson(res, 200, { student: null, sessions: [], pendingFollowUps: [], suggestions: [] });
  }

  const data = await withConnection(async (conn) => {
    await ensureConsultationSchema(conn);

    let studentRow = null;
    if (rawStudentId) {
      const numericId = /^\d+$/.test(rawStudentId) ? Number(rawStudentId) : -1;
      const exactRes = await conn.execute(
        `SELECT * FROM (
           SELECT u.user_id, u.full_name, u.email, u.avatar_path,
                  s.student_code, s.batch, s.department
             FROM users u
             JOIN students s ON s.student_id = u.user_id
            WHERE u.role = 'student'
              AND u.status = 'active'
              AND (UPPER(TRIM(s.student_code)) = UPPER(:sid) OR u.user_id = :numSid)
            ORDER BY CASE WHEN UPPER(TRIM(s.student_code)) = UPPER(:sid) THEN 0 ELSE 1 END
         ) WHERE ROWNUM <= 1`,
        { sid: rawStudentId, numSid: numericId }
      );
      studentRow = exactRes.rows[0] || null;
    }

    let suggestions = [];
    const searchKey = rawQuery || (!studentRow ? rawStudentId : '');
    if (searchKey) {
      const sugRes = await conn.execute(
        `SELECT * FROM (
           SELECT u.user_id, u.full_name, u.email, u.avatar_path,
                  s.student_code, s.batch, s.department
             FROM users u
             JOIN students s ON s.student_id = u.user_id
            WHERE u.role = 'student'
              AND u.status = 'active'
              AND (LOWER(s.student_code) LIKE '%' || LOWER(:q) || '%' OR LOWER(u.full_name) LIKE '%' || LOWER(:q) || '%')
            ORDER BY CASE WHEN UPPER(s.student_code) LIKE UPPER(:q) || '%' THEN 0 ELSE 1 END, u.full_name ASC
         ) WHERE ROWNUM <= 10`,
        { q: searchKey }
      );
      suggestions = sugRes.rows.map((r) => ({
        id: r.USER_ID,
        student_id: r.STUDENT_CODE,
        name: r.FULL_NAME,
        email: r.EMAIL,
        batch: r.BATCH,
        department: r.DEPARTMENT,
        avatar: r.AVATAR_PATH || null,
      }));
    }

    if (!studentRow) {
      return { student: null, sessions: [], pendingFollowUps: [], suggestions };
    }

    const sessRes = await conn.execute(
      `SELECT cs.session_id, cs.title, cs.subject, cs.note, cs.reason, cs.private_note,
              cs.course_id, cs.session_date, cs.follow_up_needed, cs.follow_up_due_date,
              cs.status, cs.created_at,
              c.course_name, c.course_code,
              s.student_code, u.user_id AS student_user_id, u.full_name AS student_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users u ON u.user_id = th.student_id
         JOIN students s ON s.student_id = u.user_id
    LEFT JOIN courses c ON c.course_id = cs.course_id
        WHERE th.student_id = :studentUserId
          AND cs.teacher_id = :teacherId
          AND cs.status NOT IN ('cancelled', 'declined')
        ORDER BY cs.session_date DESC, cs.created_at DESC, cs.session_id DESC`,
      { studentUserId: studentRow.USER_ID, teacherId: req.user.id }
    );

    const sessions = sessRes.rows.map((r) => mapConsultationRow(r, { includePrivate: true }));
    const pendingFollowUps = sessions.filter((s) => s.follow_up_status !== 'none' && s.follow_up_status !== 'completed');

    return {
      student: {
        id: studentRow.USER_ID,
        student_id: studentRow.STUDENT_CODE,
        name: studentRow.FULL_NAME,
        email: studentRow.EMAIL,
        batch: studentRow.BATCH,
        department: studentRow.DEPARTMENT,
        avatar: studentRow.AVATAR_PATH || null,
      },
      sessions,
      pendingFollowUps,
      suggestions,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to look up student consultation history.'));

// POST /api/teacher/counseling/sessions
router.post('/api/teacher/counseling/sessions', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const {
    studentId,
    courseId,
    topic,
    sharedNotes,
    privateNotes,
    followUpDate,
    resolvePreviousFollowUpIds,
  } = await readJsonBody(req);

  const rawStudentId = String(studentId || '').trim();
  const cleanTopic = String(topic || '').trim();
  const cleanShared = String(sharedNotes || '').trim();
  const cleanPrivate = String(privateNotes || '').trim();
  const cleanFollowUpDate = followUpDate ? String(followUpDate).trim().substring(0, 10) : null;

  if (!rawStudentId) return sendError(res, 400, 'studentId is required.');
  if (!cleanTopic && !cleanShared) {
    return sendError(res, 400, 'topic or sharedNotes is required.');
  }
  if (cleanFollowUpDate && !/^\d{4}-\d{2}-\d{2}$/.test(cleanFollowUpDate)) {
    return sendError(res, 400, 'followUpDate must be in YYYY-MM-DD format.');
  }

  const saved = await withConnection(async (conn) => {
    await ensureConsultationSchema(conn);

    const numericId = /^\d+$/.test(rawStudentId) ? Number(rawStudentId) : -1;
    const stuRes = await conn.execute(
      `SELECT * FROM (
         SELECT u.user_id, u.full_name, s.student_code
           FROM users u
           JOIN students s ON s.student_id = u.user_id
          WHERE u.role = 'student'
            AND u.status = 'active'
            AND (UPPER(TRIM(s.student_code)) = UPPER(:sid) OR u.user_id = :numSid)
       ) WHERE ROWNUM <= 1`,
      { sid: rawStudentId, numSid: numericId }
    );
    if (stuRes.rows.length === 0) throw httpError(404, 'Active student not found for the provided Student ID.');
    const student = stuRes.rows[0];

    let resolvedCourseId = null;
    if (courseId !== undefined && courseId !== null && String(courseId).trim() !== '') {
      const cidNum = Number(courseId);
      if (!Number.isFinite(cidNum) || cidNum <= 0) throw httpError(400, 'Invalid courseId.');
      const cRes = await conn.execute(`SELECT course_id FROM courses WHERE course_id = :cid`, { cid: cidNum });
      if (cRes.rows.length === 0) throw httpError(404, 'Course not found.');
      resolvedCourseId = cidNum;
    }

    const threadRes = await conn.execute(
      `SELECT thread_id FROM (
         SELECT thread_id FROM counseling_threads
          WHERE teacher_id = :tid AND student_id = :sid
          ORDER BY created_at ASC
       ) WHERE ROWNUM <= 1`,
      { tid: req.user.id, sid: student.USER_ID }
    );
    let threadId = threadRes.rows[0]?.THREAD_ID;
    if (!threadId) {
      const threadIns = await conn.execute(
        `INSERT INTO counseling_threads (student_id, teacher_id, title)
         VALUES (:sid, :tid, :title)
         RETURNING thread_id INTO :outId`,
        {
          sid: student.USER_ID,
          tid: req.user.id,
          title: cleanTopic || 'Consultation Logbook',
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      threadId = threadIns.outBinds.outId[0];
    }

    const { today } = require('../lib/deadline').getDhakaDateAndTime();
    const freeTime = await findFreeConsultationTime(conn, req.user.id, today);
    const titleVal = (cleanTopic || 'Consultation Note').substring(0, 150);
    const subjectVal = (cleanTopic || 'Consultation Note').substring(0, 250);

    const ins = await conn.execute(
      `INSERT INTO counseling_sessions (
         thread_id, teacher_id, course_id, title, subject, topic_category, category,
         note, reason, private_note, session_date, appointment_date, session_time, start_time,
         status, source, follow_up_needed, follow_up_due_date, requested_at
       ) VALUES (
         :thid, :tid, :cid, :title, :subj, 'General', 'General',
         :note, :rsn, :pnote, TO_DATE(:dt, 'YYYY-MM-DD'), TO_DATE(:dt, 'YYYY-MM-DD'), :tm, :tm,
         'completed', 'teacher_scheduled', :fNeeded,
         ${cleanFollowUpDate ? `TO_DATE(:fDate, 'YYYY-MM-DD')` : 'NULL'},
         SYSTIMESTAMP
       ) RETURNING session_id INTO :outId`,
      {
        thid: threadId,
        tid: req.user.id,
        cid: resolvedCourseId,
        title: titleVal,
        subj: subjectVal,
        note: cleanShared || null,
        rsn: cleanShared ? cleanShared.substring(0, 1000) : null,
        pnote: cleanPrivate || null,
        dt: today,
        tm: freeTime,
        fNeeded: cleanFollowUpDate ? 1 : 0,
        ...(cleanFollowUpDate ? { fDate: cleanFollowUpDate } : {}),
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const newSessionId = ins.outBinds.outId[0];

    if (cleanFollowUpDate) {
      await conn.execute(
        `INSERT INTO follow_ups (session_id, student_id, teacher_id, subject, description, due_date, priority, status)
         VALUES (:sid, :stId, :tId, :subj, :descr, TO_DATE(:due, 'YYYY-MM-DD'), 'medium', 'pending')`,
        {
          sid: newSessionId,
          stId: student.USER_ID,
          tId: req.user.id,
          subj: subjectVal.substring(0, 255),
          descr: cleanShared || null,
          due: cleanFollowUpDate,
        }
      );
    }

    if (Array.isArray(resolvePreviousFollowUpIds) && resolvePreviousFollowUpIds.length > 0) {
      const ids = resolvePreviousFollowUpIds.map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (ids.length > 0) {
        const binds = { tid: req.user.id };
        const placeholders = ids.map((id, idx) => {
          binds[`rid${idx}`] = id;
          return `:rid${idx}`;
        }).join(',');

        await conn.execute(
          `UPDATE counseling_sessions
              SET follow_up_needed = 0
            WHERE teacher_id = :tid
              AND session_id IN (${placeholders})`,
          binds
        );
        await conn.execute(
          `UPDATE follow_ups
              SET status = 'completed', resolved_at = SYSTIMESTAMP, updated_at = SYSTIMESTAMP
            WHERE teacher_id = :tid
              AND status = 'pending'
              AND session_id IN (${placeholders})`,
          binds
        );
      }
    }

    const teacherName = req.user.name || 'your teacher';
    await notifyUser(
      conn,
      student.USER_ID,
      'counseling_note',
      `New consultation note from ${teacherName}`,
      '/student/counseling.html'
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Consultation Logged',
      action: `Logged consultation note for ${student.STUDENT_CODE} (${student.FULL_NAME})`,
      entityType: 'counseling_session',
      entityId: newSessionId,
    });

    await conn.commit();

    const rowRes = await conn.execute(
      `SELECT cs.session_id, cs.title, cs.subject, cs.note, cs.reason, cs.private_note,
              cs.course_id, cs.session_date, cs.follow_up_needed, cs.follow_up_due_date,
              cs.status, cs.created_at,
              c.course_name, c.course_code,
              s.student_code, u.user_id AS student_user_id, u.full_name AS student_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users u ON u.user_id = th.student_id
         JOIN students s ON s.student_id = u.user_id
    LEFT JOIN courses c ON c.course_id = cs.course_id
        WHERE cs.session_id = :id`,
      { id: newSessionId }
    );
    return { sessionId: newSessionId, session: mapConsultationRow(rowRes.rows[0], { includePrivate: true }) };
  });

  sendJson(res, 201, saved);
}, 'Failed to save consultation session.'));

// GET /api/teacher/counseling/sessions?filter=all|followup&search=...
router.get('/api/teacher/counseling/sessions', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const filter = String(req.query.filter || 'all').trim().toLowerCase();
  const search = String(req.query.search || '').trim();

  const data = await withConnection(async (conn) => {
    await ensureConsultationSchema(conn);

    const binds = { tid: req.user.id };
    let whereExtra = '';
    if (filter === 'followup') {
      whereExtra += ` AND cs.follow_up_needed = 1`;
    }
    if (search) {
      whereExtra += ` AND (LOWER(s.student_code) LIKE '%' || LOWER(:q) || '%' OR LOWER(u.full_name) LIKE '%' || LOWER(:q) || '%' OR LOWER(NVL(cs.subject, cs.title)) LIKE '%' || LOWER(:q) || '%')`;
      binds.q = search;
    }

    const rowsRes = await conn.execute(
      `SELECT cs.session_id, cs.title, cs.subject, cs.note, cs.reason, cs.private_note,
              cs.course_id, cs.session_date, cs.follow_up_needed, cs.follow_up_due_date,
              cs.status, cs.created_at,
              c.course_name, c.course_code,
              s.student_code, u.user_id AS student_user_id, u.full_name AS student_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users u ON u.user_id = th.student_id
         JOIN students s ON s.student_id = u.user_id
    LEFT JOIN courses c ON c.course_id = cs.course_id
        WHERE cs.teacher_id = :tid
          AND cs.status NOT IN ('cancelled', 'declined')
          ${whereExtra}
        ORDER BY cs.session_date DESC, cs.created_at DESC, cs.session_id DESC`,
      binds
    );

    const countsRes = await conn.execute(
      `SELECT COUNT(*) AS total_sessions,
              SUM(CASE WHEN cs.follow_up_needed = 1 THEN 1 ELSE 0 END) AS pending_follow_ups,
              SUM(CASE WHEN TRUNC(cs.session_date, 'MM') = TRUNC(SYSDATE, 'MM') THEN 1 ELSE 0 END) AS this_month_sessions
         FROM counseling_sessions cs
        WHERE cs.teacher_id = :tid
          AND cs.status NOT IN ('cancelled', 'declined')`,
      { tid: req.user.id }
    );
    const cRow = countsRes.rows[0] || {};

    return {
      sessions: rowsRes.rows.map((r) => mapConsultationRow(r, { includePrivate: true })),
      counts: {
        totalSessions: Number(cRow.TOTAL_SESSIONS || 0),
        pendingFollowUps: Number(cRow.PENDING_FOLLOW_UPS || 0),
        thisMonthSessions: Number(cRow.THIS_MONTH_SESSIONS || 0),
      },
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load consultation sessions.'));

// PATCH /api/teacher/counseling/sessions/:id/resolve
router.patch('/api/teacher/counseling/sessions/:id/resolve', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher'])) return;
  const sid = Number(req.params.id);
  if (!Number.isFinite(sid) || sid <= 0) return sendError(res, 400, 'Invalid session id.');

  await withConnection(async (conn) => {
    await ensureConsultationSchema(conn);

    const upd = await conn.execute(
      `UPDATE counseling_sessions
          SET follow_up_needed = 0
        WHERE session_id = :sid
          AND teacher_id = :tid`,
      { sid, tid: req.user.id }
    );
    if (upd.rowsAffected === 0) throw httpError(404, 'Consultation session not found.');

    await conn.execute(
      `UPDATE follow_ups
          SET status = 'completed', resolved_at = SYSTIMESTAMP, updated_at = SYSTIMESTAMP
        WHERE session_id = :sid
          AND teacher_id = :tid
          AND status = 'pending'`,
      { sid, tid: req.user.id }
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Follow-Up Resolved',
      action: `Resolved follow-up for consultation session #${sid}`,
      entityType: 'counseling_session',
      entityId: sid,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Follow-up marked as resolved.', sessionId: sid });
}, 'Failed to resolve follow-up.'));

// GET /api/student/counseling/notes (STRICTLY omits private_note)
router.get('/api/student/counseling/notes', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;

  const notes = await withConnection(async (conn) => {
    await ensureConsultationSchema(conn);

    const rowsRes = await conn.execute(
      `SELECT cs.session_id, cs.title, cs.subject, cs.note, cs.reason,
              cs.course_id, cs.session_date, cs.follow_up_needed, cs.follow_up_due_date,
              cs.status, cs.created_at,
              tu.full_name AS teacher_name,
              c.course_name, c.course_code
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
         JOIN users tu ON tu.user_id = cs.teacher_id
    LEFT JOIN courses c ON c.course_id = cs.course_id
        WHERE th.student_id = :studentId
          AND cs.status NOT IN ('cancelled', 'declined')
        ORDER BY cs.session_date DESC, cs.created_at DESC, cs.session_id DESC`,
      { studentId: req.user.id }
    );

    return rowsRes.rows.map((r) => mapConsultationRow(r, { includePrivate: false }));
  });

  sendJson(res, 200, { notes });
}, 'Failed to load student consultation notes.'));
