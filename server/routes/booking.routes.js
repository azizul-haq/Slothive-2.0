const oracledb = require('oracledb');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireAuth, requireRole } = require('../middleware/requireRole');
const { bookingToken } = require('../lib/token');
const { logActivity } = require('../lib/activityLog');
const { notifyUser, notifyAdmins } = require('../lib/notify');
const { getSetting } = require('../lib/settings');
const { promoteNextWaitlistStudent, processAutoAbsent } = require('../lib/scheduler');

router.post('/api/bookings', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const { slotId, type, topic, members } = await readJsonBody(req);

  if (!slotId || !type || !topic) return sendError(res, 400, 'slotId, type and topic are required.');
  if (!['individual', 'group'].includes(type)) return sendError(res, 400, 'type must be individual or group.');
  const memberList = Array.isArray(members) ? members : [];
  const maxGroupSize = getSetting('MAX_GROUP_SIZE') || 5;
  if (type === 'group' && memberList.length + 1 > maxGroupSize) {
    return sendError(res, 400, `Group bookings are capped at ${maxGroupSize} students including the leader.`);
  }

  let booking;
  try {
    booking = await withConnection(async (conn) => {
    // Lock the slot row so two students can't book it simultaneously.
    const slotResult = await conn.execute(
      `SELECT s.slot_id, s.status, s.start_time, s.end_time, r.room_id, r.room_number, r.session_date, r.course_id, r.teacher_id,
              r.semester, r.exam_type, r.is_maintenance, r.maintenance_note, c.course_name
         FROM slots s JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE s.slot_id = :slotId FOR UPDATE`,
      { slotId }
    );
    if (slotResult.rows.length === 0) throw httpError(404, 'Slot not found.');
    const slot = slotResult.rows[0];

    // Check if slot is currently reserved for a waitlisted student's active offer
    const offerCheck = await conn.execute(
      `SELECT waitlist_id, student_id, offer_expires_at
         FROM waitlist
        WHERE offered_slot_id = :slotId
          AND status = 'offered'
          AND offer_expires_at > SYSTIMESTAMP`,
      { slotId }
    );
    if (offerCheck.rows.length > 0 && offerCheck.rows[0].STUDENT_ID !== req.user.id) {
      throw httpError(409, 'This slot is currently reserved for a waitlisted student offer.');
    }

    // Check room maintenance status
    if (Number(slot.IS_MAINTENANCE) === 1) {
      const noteSuffix = slot.MAINTENANCE_NOTE ? `: ${slot.MAINTENANCE_NOTE}` : '.';
      throw httpError(409, `This room is currently under maintenance${noteSuffix} and cannot be booked.`);
    }

    // Check blackout dates (global or room-specific)
    const blackoutCheck = await conn.execute(
      `SELECT blackout_id, reason
         FROM blackout_dates
        WHERE (room_id IS NULL OR room_id = :roomId)
          AND :sessionDate >= start_date
          AND :sessionDate <= end_date`,
      { roomId: slot.ROOM_ID, sessionDate: slot.SESSION_DATE }
    );
    if (blackoutCheck.rows.length > 0) {
      throw httpError(409, `Room booking is unavailable on this date due to a scheduled blackout: ${blackoutCheck.rows[0].REASON}`);
    }

    if (slot.STATUS !== 'open') throw httpError(409, 'This slot is no longer available.');

    const { isPresentationStarted } = require('../lib/deadline');
    if (isPresentationStarted(slot.SESSION_DATE, slot.START_TIME)) {
      throw httpError(400, 'This slot has already started and can no longer be booked.');
    }

    const { getDhakaDateAndTime } = require('../lib/deadline');
    const { today, nowTime } = getDhakaDateAndTime();
    const slotDate = fmtDate(slot.SESSION_DATE);
    if (slotDate < today || (slotDate === today && slot.END_TIME <= nowTime)) {
      throw httpError(400, 'Cannot book a slot that has already ended.');
    }

    // Lookup leader student code
    const leaderRes = await conn.execute(
      `SELECT s.student_code, u.full_name, u.status
         FROM students s
         JOIN users u ON u.user_id = s.student_id
        WHERE s.student_id = :id`,
      { id: req.user.id }
    );
    const leaderCode = leaderRes.rows[0]?.STUDENT_CODE;
    const leaderName = leaderRes.rows[0]?.FULL_NAME || 'Group Leader';

    // Group member validations (if group booking)
    const validatedMembers = [];
    if (type === 'group') {
      if (memberList.length === 0) {
        throw httpError(400, 'Group bookings must include at least one group member.');
      }
      const rawCodes = memberList.map((m) => String(m.code || '').trim());
      if (rawCodes.some((c) => !c)) {
        throw httpError(400, 'All group members must have a student code.');
      }
      const upperCodes = rawCodes.map((c) => c.toUpperCase());
      if (new Set(upperCodes).size !== upperCodes.length) {
        throw httpError(400, 'Duplicate group member student codes provided.');
      }
      if (leaderCode && upperCodes.includes(leaderCode.toUpperCase())) {
        throw httpError(400, 'You cannot add yourself as an additional group member.');
      }

      // Verify each member exists as an active student in DB
      const placeholders = upperCodes.map((_, i) => `:c${i}`).join(',');
      const memBinds = {};
      upperCodes.forEach((c, i) => { memBinds[`c${i}`] = c; });
      const memUsers = await conn.execute(
        `SELECT s.student_id, UPPER(s.student_code) AS student_code, u.full_name, u.status
           FROM students s
           JOIN users u ON u.user_id = s.student_id
          WHERE UPPER(s.student_code) IN (${placeholders})`,
        memBinds
      );

      const foundMap = new Map();
      for (const u of memUsers.rows) {
        if (u.STATUS === 'active') {
          foundMap.set(u.STUDENT_CODE, { id: u.STUDENT_ID, name: u.FULL_NAME, code: u.STUDENT_CODE });
        }
      }

      for (const code of upperCodes) {
        if (!foundMap.has(code)) {
          throw httpError(400, `Student code "${code}" does not exist or is not an active verified student.`);
        }
      }

      for (const code of upperCodes) {
        const item = foundMap.get(code);
        validatedMembers.push({ id: item.id, code: item.code, name: item.name });
      }
    }

    // Consolidated participants list (Leader + Group Members)
    const allParticipants = [
      { id: req.user.id, code: leaderCode ? leaderCode.toUpperCase() : '', name: leaderName, isLeader: true },
      ...validatedMembers.map((m) => ({ id: m.id, code: m.code.toUpperCase(), name: m.name, isLeader: false })),
    ];
    const participantIds = allParticipants.map((p) => p.id);
    const participantCodes = allParticipants.map((p) => p.code).filter(Boolean);

    const idPlaceholders = participantIds.map((_, i) => `:pid${i}`).join(',');
    const codePlaceholders = participantCodes.map((_, i) => `:pcd${i}`).join(',');

    // 1. Duplicate Course Rule for ALL members honoring ALLOW_REBOOK_AFTER_CANCEL
    const allowRebook = getSetting('ALLOW_REBOOK_AFTER_CANCEL');
    const canRebookAfterCancel = allowRebook === undefined || allowRebook === 1 || allowRebook === '1';

    const dupeBinds = { cid: slot.COURSE_ID, newSemester: slot.SEMESTER || '', newExamType: slot.EXAM_TYPE || '' };
    participantIds.forEach((id, i) => { dupeBinds[`pid${i}`] = id; });
    participantCodes.forEach((cd, i) => { dupeBinds[`pcd${i}`] = cd; });

     let dupeCourseSql = `
      SELECT b.booking_id, b.student_id, b.status, bm.student_code AS member_code,
             u.full_name AS student_name, st.student_code AS leader_code
        FROM bookings b
        JOIN slots s2 ON s2.slot_id = b.slot_id
        JOIN rooms r2 ON r2.room_id = s2.room_id
        JOIN users u ON u.user_id = b.student_id
        JOIN students st ON st.student_id = u.user_id
   LEFT JOIN booking_members bm ON bm.booking_id = b.booking_id
       WHERE r2.course_id = :cid
         AND NVL(UPPER(TRIM(r2.semester)), 'DEFAULT') = NVL(UPPER(TRIM(:newSemester)), 'DEFAULT')
         AND NVL(UPPER(TRIM(r2.exam_type)), 'FINAL') = NVL(UPPER(TRIM(:newExamType)), 'FINAL')
         AND r2.session_date >= TRUNC(SYSDATE)
         AND (
           b.student_id IN (${idPlaceholders})
           ${codePlaceholders ? `OR UPPER(bm.student_code) IN (${codePlaceholders})` : ''}
         )
     `;
    if (canRebookAfterCancel) {
      dupeCourseSql += ` AND b.status <> 'cancelled'`;
    }

    const dupeRes = await conn.execute(dupeCourseSql, dupeBinds);
    if (dupeRes.rows.length > 0) {
      const match = dupeRes.rows[0];
      const isLeaderMatch = match.STUDENT_ID === req.user.id ||
        (leaderCode && match.MEMBER_CODE && match.MEMBER_CODE.toUpperCase() === leaderCode.toUpperCase());

      if (isLeaderMatch) {
        if (match.STATUS === 'cancelled') {
          throw httpError(409, 'You have previously cancelled a booking for this course, and rebooking after cancellation is disabled.');
        } else {
          throw httpError(409, 'You already have an active booking for this course.');
        }
      } else {
        const mem = validatedMembers.find(
          (m) => m.id === match.STUDENT_ID || (match.MEMBER_CODE && m.code.toUpperCase() === match.MEMBER_CODE.toUpperCase())
        );
        const memName = mem ? mem.name : match.STUDENT_NAME;
        const memCode = mem ? mem.code : (match.MEMBER_CODE || match.LEADER_CODE);
        if (match.STATUS === 'cancelled') {
          throw httpError(409, `Group member ${memName} (${memCode}) has previously cancelled a booking for this course, and rebooking after cancellation is disabled.`);
        } else {
          throw httpError(409, `Group member ${memName} (${memCode}) already has an active booking for this course.`);
        }
      }
    }

    // 2. Cross-Course Presentation Overlap for ALL members
    const overlapBinds = {
      dt: slotDate,
      st: slot.START_TIME,
      en: slot.END_TIME,
    };
    participantIds.forEach((id, i) => { overlapBinds[`pid${i}`] = id; });
    participantCodes.forEach((cd, i) => { overlapBinds[`pcd${i}`] = cd; });

    const overlapSql = `
      SELECT b.booking_id, b.student_id, bm.student_code AS member_code,
             c.course_name, r2.room_number, s2.start_time, s2.end_time,
             u.full_name AS student_name, st.student_code AS leader_code
        FROM bookings b
        JOIN slots s2 ON s2.slot_id = b.slot_id
        JOIN rooms r2 ON r2.room_id = s2.room_id
        JOIN courses c ON c.course_id = r2.course_id
        JOIN users u ON u.user_id = b.student_id
        JOIN students st ON st.student_id = u.user_id
   LEFT JOIN booking_members bm ON bm.booking_id = b.booking_id
       WHERE b.status IN ('confirmed', 'attended', 'provisional')
         AND r2.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
         AND s2.start_time < :en AND s2.end_time > :st
         AND (
           b.student_id IN (${idPlaceholders})
           ${codePlaceholders ? `OR UPPER(bm.student_code) IN (${codePlaceholders})` : ''}
         )
    `;

    const overlapRes = await conn.execute(overlapSql, overlapBinds);
    if (overlapRes.rows.length > 0) {
      const ol = overlapRes.rows[0];
      const isLeaderMatch = ol.STUDENT_ID === req.user.id ||
        (leaderCode && ol.MEMBER_CODE && ol.MEMBER_CODE.toUpperCase() === leaderCode.toUpperCase());

      if (isLeaderMatch) {
        throw httpError(409, `You have an overlapping presentation booking (${ol.COURSE_NAME} at ${fmtTime(ol.START_TIME)}–${fmtTime(ol.END_TIME)}).`);
      } else {
        const mem = validatedMembers.find(
          (m) => m.id === ol.STUDENT_ID || (ol.MEMBER_CODE && m.code.toUpperCase() === ol.MEMBER_CODE.toUpperCase())
        );
        const memName = mem ? mem.name : ol.STUDENT_NAME;
        const memCode = mem ? mem.code : (ol.MEMBER_CODE || ol.LEADER_CODE);
        throw httpError(409, `Group member ${memName} (${memCode}) has an overlapping presentation booking (${ol.COURSE_NAME}).`);
      }
    }

    // 3. Counselling Appointment Overlap for ALL members
    const counselBinds = {
      dt: slotDate,
      st: slot.START_TIME,
      en: slot.END_TIME,
    };
    participantIds.forEach((id, i) => { counselBinds[`pid${i}`] = id; });

    const counselSql = `
      SELECT cs.session_id, cs.session_time, cs.title, th.student_id,
             u.full_name AS student_name, st.student_code
        FROM counseling_sessions cs
        JOIN counseling_threads th ON th.thread_id = cs.thread_id
        JOIN users u ON u.user_id = th.student_id
        JOIN students st ON st.student_id = u.user_id
       WHERE cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
         AND cs.status NOT IN ('cancelled', 'declined')
         AND cs.session_time >= :st AND cs.session_time < :en
         AND th.student_id IN (${idPlaceholders})
    `;

    const counselRes = await conn.execute(counselSql, counselBinds);
    if (counselRes.rows.length > 0) {
      const co = counselRes.rows[0];
      if (co.STUDENT_ID === req.user.id) {
        throw httpError(409, `You have an overlapping counselling session (${co.TITLE || 'Counseling'} at ${fmtTime(co.SESSION_TIME)}).`);
      } else {
        throw httpError(409, `Group member ${co.STUDENT_NAME} (${co.STUDENT_CODE}) has an overlapping counselling appointment (${co.TITLE || 'Counseling'} at ${fmtTime(co.SESSION_TIME)}).`);
      }
    }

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
        if (err.errorNum === 1 || (err.message && err.message.includes('ORA-00001'))) {
          if (err.message && err.message.toUpperCase().includes('UQ_BOOKINGS_TOKEN') && attempt < 4) {
            token = bookingToken();
            continue;
          }
          throw httpError(409, 'This slot has already been booked by another student.');
        }
        throw err;
      }
    }

    await conn.execute(`UPDATE slots SET status = 'booked' WHERE slot_id = :slotId`, { slotId });

    for (const m of validatedMembers) {
      await conn.execute(
        `INSERT INTO booking_members (booking_id, student_code, student_name) VALUES (:bid, :code, :name)`,
        { bid: bookingId, code: m.code, name: m.name }
      );
    }

    // If student was accepting an offered waitlist slot, mark waitlist accepted
    if (offerCheck.rows.length > 0 && offerCheck.rows[0].STUDENT_ID === req.user.id) {
      await conn.execute(
        `UPDATE waitlist SET status = 'accepted' WHERE waitlist_id = :wid`,
        { wid: offerCheck.rows[0].WAITLIST_ID }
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
  } catch (err) {
    if (err.status === 400 && err.message === 'This slot has already started and can no longer be booked.') {
      return sendJson(res, 400, { error: err.message });
    }
    throw err;
  }

  sendJson(res, 201, booking);
}, 'Booking failed.'));

router.get('/api/bookings/mine', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const { scope = 'active' } = req.query;
  const { getDhakaDateAndTime, deriveStatus, isDeadlinePassed, formatRemainingTime, getRemainingMs } = require('../lib/deadline');
  const { today, nowTime } = getDhakaDateAndTime();
  const { semester: semesterFilter, exam_type: examTypeFilter } = req.query;

  const result = await withConnection(async (conn) => {
    try { await processAutoAbsent(conn); } catch (e) { console.warn('[bookings/mine] processAutoAbsent failed:', e.message); }
    await conn.commit().catch(() => {});

    const stRow = await conn.execute(
      `SELECT student_code FROM students WHERE student_id = :id`,
      { id: req.user.id }
    );
    const myCode = stRow.rows[0]?.STUDENT_CODE;

    const filters = [];
    const binds = { id: req.user.id, myCode: myCode || '' };
    if (semesterFilter) {
      filters.push(`AND r.semester = :semester`);
      binds.semester = semesterFilter;
    }
    if (examTypeFilter) {
      filters.push(`AND r.exam_type = :exam_type`);
      binds.exam_type = examTypeFilter;
    }

    const rows = await conn.execute(
      `SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.topic, b.token, b.status, b.created_at,
              s.start_time, s.end_time, r.room_id, r.room_number, r.session_date, r.submission_deadline,
              r.semester, r.exam_type, r.presentation_mode,
              c.course_id, c.course_name, c.course_code, r.teacher_id, u.full_name AS teacher_name,
              lu.full_name AS leader_name,
              ps.submission_id, ps.is_draft, COALESCE(ps.video_url, ps.video_link) AS video_url, ps.video_platform, ps.notes, ps.submitted_at, ps.updated_at,
              ps.marks, ps.marks_status,
              (SELECT MAX(rb.total_marks) FROM rubrics rb WHERE rb.course_id = c.course_id AND rb.is_active = 1) AS rubric_total_marks,
              att.status AS attendance_status, att.marked_at AS attendance_marked_at
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN teachers t ON t.teacher_id = r.teacher_id
         JOIN users u ON u.user_id = t.teacher_id
         JOIN users lu ON lu.user_id = b.student_id
    LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
    LEFT JOIN attendance att ON att.booking_id = b.booking_id
        WHERE b.student_id = :id
           OR (
             :myCode IS NOT NULL AND b.booking_id IN (
               SELECT bm.booking_id FROM booking_members bm WHERE bm.student_code = :myCode
             )
           )
         ${filters.join(' ')}
         ORDER BY r.session_date DESC, s.start_time DESC`,
      binds
    );

    const groupIds = rows.rows.filter((r) => r.BOOKING_TYPE === 'group').map((r) => r.BOOKING_ID);
    const membersByBooking = {};
    if (groupIds.length > 0) {
      const placeholders = groupIds.map((_, i) => `:gid${i}`).join(',');
      const gBinds = {};
      groupIds.forEach((id, i) => { gBinds[`gid${i}`] = id; });
      const memRes = await conn.execute(
        `SELECT booking_id, student_code, student_name FROM booking_members WHERE booking_id IN (${placeholders})`,
        gBinds
      );
      for (const m of memRes.rows) {
        (membersByBooking[m.BOOKING_ID] ||= []).push({ code: m.STUDENT_CODE, name: m.STUDENT_NAME });
      }
    }

    const mapped = rows.rows.map((r) => {
      const bDate = fmtDate(r.SESSION_DATE);
      const isSlotEnded = (bDate < today || (bDate === today && r.END_TIME <= nowTime));
      const isSlotStarted = (bDate < today || (bDate === today && r.START_TIME <= nowTime));
      const deadline = r.SUBMISSION_DEADLINE;
      const isPassed = isDeadlinePassed(deadline);
      const subStatus = deriveStatus(r, deadline);
      const isLeader = r.LEADER_USER_ID === req.user.id;
      const remainingMs = getRemainingMs(deadline);
      const mems = membersByBooking[r.BOOKING_ID] || [];

        return {
        id: r.BOOKING_ID,
        type: r.BOOKING_TYPE,
        topic: r.TOPIC,
        token: r.TOKEN,
        status: r.STATUS,
        semester: r.SEMESTER,
        examType: r.EXAM_TYPE,
        presentationMode: r.PRESENTATION_MODE,
        submissionDeadline: deadline ? new Date(deadline).toISOString() : null,
        attendanceStatus: r.ATTENDANCE_STATUS || (r.STATUS === 'no_show' ? 'absent' : (r.STATUS === 'attended' ? 'present' : null)),
        attendanceMarkedAt: r.ATTENDANCE_MARKED_AT ? new Date(r.ATTENDANCE_MARKED_AT).toISOString() : null,
        date: bDate,
        startTime: fmtTime(r.START_TIME),
        endTime: fmtTime(r.END_TIME),
        rawStartTime: r.START_TIME,
        rawEndTime: r.END_TIME,
        roomId: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        courseId: r.COURSE_ID,
        courseName: r.COURSE_NAME,
        courseCode: r.COURSE_CODE,
        teacherId: r.TEACHER_ID,
        teacherName: r.TEACHER_NAME,
        leaderName: r.LEADER_NAME,
        isLeader,
        groupMembers: mems,
        deadline: deadline ? new Date(deadline).toISOString() : null,
        isSlotEnded,
        isSlotStarted,
        isDeadlinePassed: isPassed,
        remainingMs,
        remainingFormatted: formatRemainingTime(remainingMs),
        submissionStatus: subStatus,
        submissionId: r.SUBMISSION_ID || null,
        isDraft: r.IS_DRAFT === 1,
        videoUrl: r.VIDEO_URL || '',
        videoPlatform: r.VIDEO_PLATFORM || '',
        notes: r.NOTES || '',
        marks: r.MARKS !== null && r.MARKS !== undefined ? Number(r.MARKS) : null,
        marksStatus: r.MARKS_STATUS || null,
        totalMarks: r.RUBRIC_TOTAL_MARKS !== null && r.RUBRIC_TOTAL_MARKS !== undefined ? Number(r.RUBRIC_TOTAL_MARKS) : 100,
        submittedAt: r.SUBMITTED_AT ? new Date(r.SUBMITTED_AT).toISOString() : null,
        updatedAt: r.UPDATED_AT ? new Date(r.UPDATED_AT).toISOString() : null,
      };
    });

    if (scope === 'history') {
      // History: list ended/finished bookings (cancelled, no_show, past-deadline, or submitted)
      return mapped.filter((b) =>
        b.status === 'cancelled' ||
        b.status === 'no_show' ||
        b.isDeadlinePassed ||
        b.submissionStatus === 'Submitted' ||
        (b.status === 'completed' && b.isDeadlinePassed)
      );
    } else if (scope === 'active') {
      // My Bookings: keep any non-cancelled/non-no_show booking until its submission deadline has passed
      return mapped.filter((b) =>
        ['confirmed', 'attended', 'completed', 'pending'].includes(String(b.status || '').toLowerCase()) &&
        (!b.isDeadlinePassed || !b.isSlotEnded)
      );
    }

    return mapped;
  });

  sendJson(res, 200, { bookings: result });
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
  const { reason } = await readJsonBody(req).catch(() => ({}));
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';

  await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT b.student_id, b.slot_id, b.status, b.token,
              r.room_id, r.room_number, r.session_date, r.teacher_id, r.course_id,
              s.start_time, s.end_time,
              c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.booking_id = :id FOR UPDATE`,
      { id: req.params.id }
    );
    if (result.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = result.rows[0];

    const isOwner = req.user.role === 'student' && b.STUDENT_ID === req.user.id;
    const isAdmin = req.user.role === 'admin';
    const isTeacher = req.user.role === 'teacher' && b.TEACHER_ID === req.user.id;
    if (!isOwner && !isAdmin && !isTeacher) throw httpError(403, 'Forbidden.');
    if (b.STATUS !== 'confirmed' && b.STATUS !== 'attended' && b.STATUS !== 'provisional') {
      throw httpError(409, 'Only active bookings can be cancelled.');
    }

    const { isSlotEnded } = require('../lib/deadline');
    if (isSlotEnded(b.SESSION_DATE, b.END_TIME)) {
      throw httpError(409, 'Cannot cancel a booking after its presentation slot has ended.');
    }

    // Cancellation deadline enforcement from CANCEL_DEADLINE_HOURS for students (only for confirmed/attended bookings)
    if (req.user.role === 'student' && b.STATUS !== 'provisional') {
      const cancelDeadlineHours = getSetting('CANCEL_DEADLINE_HOURS') ?? 2;
      const slotDateStr = fmtDate(b.SESSION_DATE);
      const slotStartTimeStr = b.START_TIME;
      const slotStartDateTime = new Date(`${slotDateStr}T${slotStartTimeStr.length === 5 ? slotStartTimeStr + ':00' : slotStartTimeStr}+06:00`);
      const deadlineTimestamp = slotStartDateTime.getTime() - (cancelDeadlineHours * 60 * 60 * 1000);

      if (Date.now() > deadlineTimestamp) {
        throw httpError(409, `Cannot cancel this booking. Cancellations must be made at least ${cancelDeadlineHours} hour(s) before the presentation start time.`);
      }
    }

    await conn.execute(
      `UPDATE bookings
          SET status = 'cancelled',
              cancellation_reason = :reason,
              cancelled_by = :actorId,
              cancelled_at = SYSTIMESTAMP
        WHERE booking_id = :id`,
      {
        id: req.params.id,
        reason: cleanReason || null,
        actorId: req.user.id,
      }
    );

    // If booking was provisional, mark waitlist entry cancelled
    if (b.STATUS === 'provisional') {
      await conn.execute(
        `UPDATE waitlist SET status = 'cancelled' WHERE offered_slot_id = :slotId AND student_id = :sid AND status = 'offered'`,
        { slotId: b.SLOT_ID, sid: b.STUDENT_ID }
      );
    }

    // FIFO waitlist auto-promotion inside the same transaction.
    // If no eligible waiting student exists, promoteNextWaitlistStudent marks the slot 'open'.
    await promoteNextWaitlistStudent(
      conn,
      b.ROOM_ID,
      b.SLOT_ID,
      b.SESSION_DATE,
      b.START_TIME,
      b.ROOM_NUMBER,
      b.COURSE_NAME,
      b.COURSE_ID
    );

    await notifyUser(conn, b.TEACHER_ID, 'booking_cancelled', `Booking (${b.TOKEN || 'Provisional'}) — ${b.COURSE_NAME} was cancelled.`);
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Booking Cancelled',
      action: `Cancelled booking #${req.params.id}${cleanReason ? ' — Reason: ' + cleanReason : ''}`,
      entityType: 'booking', entityId: Number(req.params.id),
    });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Booking cancelled.' });
}, 'Failed to cancel booking.'));

const checkinHandler = handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;
  const body = await readJsonBody(req).catch(() => ({}));
  const identifier = String(body.token || body.studentCode || body.studentId || body.identifier || '').trim();
  if (!identifier) return sendError(res, 400, 'Student ID or token is required.');

  const checkinData = await withConnection(async (conn) => {
    const binds = { query: identifier };
    let roomClause = '';
    if (body.roomId) {
      roomClause = ' AND r.room_id = :roomId';
      binds.roomId = Number(body.roomId);
    }
    const result = await conn.execute(
      `SELECT b.booking_id, b.slot_id, b.status, b.student_id, b.token, b.topic,
              r.room_id, r.teacher_id, r.room_number, r.session_date,
              s.start_time, s.end_time,
              c.course_name, c.course_code,
              u.full_name AS student_name, st.student_code,
              att.status AS attendance_status, att.attendance_id
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN users u ON u.user_id = b.student_id
    LEFT JOIN students st ON st.student_id = u.user_id
    LEFT JOIN attendance att ON att.booking_id = b.booking_id
        WHERE (
          UPPER(b.token) = UPPER(:query)
          OR UPPER(st.student_code) = UPPER(:query)
          OR b.booking_id IN (
            SELECT bm.booking_id FROM booking_members bm WHERE UPPER(bm.student_code) = UPPER(:query)
          )
        )
        ${roomClause}
        ORDER BY CASE WHEN TRUNC(r.session_date) = TRUNC(SYSDATE) THEN 0 ELSE 1 END,
                 r.session_date DESC, s.start_time ASC
          FOR UPDATE OF b.booking_id`,
      binds
    );
    if (result.rows.length === 0) throw httpError(404, 'Booking with this token or Student ID was not found.');
    const b = result.rows[0];

    // Authorization: only the session's teacher or an admin
    if (req.user.role === 'teacher' && b.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'You are not authorized to check in bookings for this presentation room.');
    }

    // Duplicate check-in validation
    if (b.STATUS === 'attended' || b.ATTENDANCE_STATUS === 'present' || b.ATTENDANCE_STATUS === 'late') {
      throw httpError(409, 'Booking has already been checked in.');
    }
    if (b.STATUS === 'completed') {
      throw httpError(409, 'Presentation has already been marked completed.');
    }
    if (b.STATUS === 'cancelled') {
      throw httpError(409, 'Cannot check in a cancelled booking.');
    }
    if (b.STATUS === 'no_show') {
      throw httpError(409, 'Cannot check in a booking marked as no-show.');
    }
    if (b.STATUS !== 'confirmed') {
      throw httpError(400, `Cannot check in booking with status "${b.STATUS}". Booking must be confirmed.`);
    }

    // Date check: only permitted on the scheduled presentation date (Dhaka time)
    const { getDhakaDateAndTime } = require('../lib/deadline');
    const { today, nowTime } = getDhakaDateAndTime();
    const sessDate = fmtDate(b.SESSION_DATE);
    if (sessDate !== today) {
      throw httpError(400, `Check-in is only permitted on the scheduled presentation date (${sessDate}).`);
    }

    // Window check: inside window (CHECKIN_WINDOW_MINUTES before and after slot start)
    const [nowH, nowM] = nowTime.split(':').map(Number);
    const nowMin = nowH * 60 + nowM;
    const [slotH, slotM] = b.START_TIME.split(':').map(Number);
    const slotStartMin = slotH * 60 + slotM;
    const checkinWindow = Number(getSetting('CHECKIN_WINDOW_MINUTES') || 30);
    const minAllowed = slotStartMin - checkinWindow;
    const maxAllowed = slotStartMin + checkinWindow;

    if (nowMin < minAllowed || nowMin > maxAllowed) {
      throw httpError(
        400,
        `Check-in is only permitted within ${checkinWindow} minutes before or after the slot start time (${fmtTime(b.START_TIME)}).`
      );
    }

    // Determine late status: Late = after slot start + CHECKIN_LATE_MINUTES (default 5 min)
    const lateMinutes = Number(getSetting('CHECKIN_LATE_MINUTES') || 5);
    const isLate = nowMin > (slotStartMin + lateMinutes);
    const attendanceStatus = isLate ? 'late' : 'present';

    // Record in ATTENDANCE table
    if (b.ATTENDANCE_ID) {
      await conn.execute(
        `UPDATE attendance SET status = :status, marked_by = :markedBy, marked_at = SYSTIMESTAMP WHERE booking_id = :id`,
        { status: attendanceStatus, markedBy: req.user.id, id: b.BOOKING_ID }
      );
    } else {
      await conn.execute(
        `INSERT INTO attendance (booking_id, status, marked_by, marked_at) VALUES (:id, :status, :markedBy, SYSTIMESTAMP)`,
        { id: b.BOOKING_ID, status: attendanceStatus, markedBy: req.user.id }
      );
    }

    await conn.execute(`UPDATE bookings SET status = 'attended' WHERE booking_id = :id`, { id: b.BOOKING_ID });

    await notifyUser(
      conn,
      b.STUDENT_ID,
      'booking_checked_in',
      `Attendance confirmed! You have been checked in as ${attendanceStatus} for Room ${b.ROOM_NUMBER} (${b.COURSE_NAME}).`
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Attendance Checked In',
      action: `Checked in booking #${b.BOOKING_ID} (token: ${b.TOKEN}) as ${attendanceStatus} for student ${b.STUDENT_NAME}`,
      entityType: 'booking',
      entityId: b.BOOKING_ID,
    });
    await conn.commit();

    return {
      id: b.BOOKING_ID,
      token: b.TOKEN,
      studentName: b.STUDENT_NAME,
      studentCode: b.STUDENT_CODE,
      courseName: b.COURSE_NAME,
      roomNumber: b.ROOM_NUMBER,
      startTime: fmtTime(b.START_TIME),
      endTime: fmtTime(b.END_TIME),
      status: 'attended',
      attendanceStatus,
    };
  });

  sendJson(res, 200, {
    message: `Check-in successful (${checkinData.attendanceStatus === 'late' ? 'Marked Late' : 'Present'}).`,
    status: checkinData.attendanceStatus,
    booking: checkinData,
    attendance: {
      bookingId: checkinData.id,
      status: checkinData.attendanceStatus,
      markedAt: new Date().toISOString(),
    },
  });
}, 'Check-in failed.');

router.post('/api/checkin', checkinHandler);
router.post('/api/bookings/check-in', checkinHandler);

// Manual attendance override
const handleAttendanceOverride = handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;
  const body = await readJsonBody(req);
  const bookingId = Number(req.params.id || body.bookingId);
  if (!bookingId) return sendError(res, 400, 'Booking ID is required.');

  const status = String(body.status || '').toLowerCase().trim();
  const validStatuses = ['present', 'late', 'absent', 'excused'];
  if (!validStatuses.includes(status)) {
    return sendError(res, 400, `Invalid attendance status "${status}". Allowed values: ${validStatuses.join(', ')}.`);
  }

  await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT b.booking_id, b.status, r.teacher_id, b.student_id, r.room_number, c.course_name,
              att.attendance_id
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
    LEFT JOIN attendance att ON att.booking_id = b.booking_id
        WHERE b.booking_id = :id
          FOR UPDATE OF b.booking_id`,
      { id: bookingId }
    );
    if (result.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = result.rows[0];

    if (req.user.role === 'teacher' && b.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'You are not authorized to update attendance for this booking.');
    }

    if (b.STATUS === 'cancelled') {
      throw httpError(409, 'Cannot record attendance for a cancelled booking.');
    }

    // "Absent marks the booking no_show; excused does not."
    if (status === 'absent') {
      await conn.execute(`UPDATE bookings SET status = 'no_show' WHERE booking_id = :id`, { id: bookingId });
    } else if (status === 'present' || status === 'late') {
      await conn.execute(`UPDATE bookings SET status = 'attended' WHERE booking_id = :id`, { id: bookingId });
    } else if (status === 'excused') {
      if (b.STATUS === 'no_show') {
        await conn.execute(`UPDATE bookings SET status = 'confirmed' WHERE booking_id = :id`, { id: bookingId });
      }
    }

    if (b.ATTENDANCE_ID) {
      await conn.execute(
        `UPDATE attendance SET status = :status, marked_by = :markedBy, marked_at = SYSTIMESTAMP WHERE booking_id = :id`,
        { status, markedBy: req.user.id, id: bookingId }
      );
    } else {
      await conn.execute(
        `INSERT INTO attendance (booking_id, status, marked_by, marked_at) VALUES (:id, :status, :markedBy, SYSTIMESTAMP)`,
        { id: bookingId, status, markedBy: req.user.id }
      );
    }

    const notifMsg = status === 'absent'
      ? `You were marked absent (no-show) for Room ${b.ROOM_NUMBER} (${b.COURSE_NAME}).`
      : `Your presentation attendance for Room ${b.ROOM_NUMBER} (${b.COURSE_NAME}) was marked as ${status}.`;

    await notifyUser(conn, b.STUDENT_ID, 'attendance_update', notifMsg);

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Attendance Updated',
      action: `Marked booking #${bookingId} attendance as ${status}`,
      entityType: 'booking',
      entityId: bookingId,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: `Attendance marked as ${status}.`, bookingId, status });
}, 'Failed to update attendance.');

router.patch('/api/bookings/:id/attendance', handleAttendanceOverride);
router.post('/api/attendance', handleAttendanceOverride);

router.patch('/api/bookings/:id/no-show', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;
  await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT b.booking_id, b.status, r.teacher_id, b.student_id, r.room_number, c.course_name,
              att.attendance_id
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
    LEFT JOIN attendance att ON att.booking_id = b.booking_id
        WHERE b.booking_id = :id
          FOR UPDATE OF b.booking_id`,
      { id: req.params.id }
    );
    if (result.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = result.rows[0];

    if (req.user.role === 'teacher' && b.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Forbidden.');
    }
    if (b.STATUS !== 'confirmed') {
      throw httpError(409, `Cannot mark booking as no-show when current status is "${b.STATUS}".`);
    }

    await conn.execute(`UPDATE bookings SET status = 'no_show' WHERE booking_id = :id`, { id: req.params.id });

    if (b.ATTENDANCE_ID) {
      await conn.execute(
        `UPDATE attendance SET status = 'absent', marked_by = :markedBy, marked_at = SYSTIMESTAMP WHERE booking_id = :id`,
        { markedBy: req.user.id, id: req.params.id }
      );
    } else {
      await conn.execute(
        `INSERT INTO attendance (booking_id, status, marked_by, marked_at) VALUES (:id, 'absent', :markedBy, SYSTIMESTAMP)`,
        { id: req.params.id, markedBy: req.user.id }
      );
    }

    await notifyUser(
      conn,
      b.STUDENT_ID,
      'booking_no_show',
      `You were marked as no-show for your presentation in Room ${b.ROOM_NUMBER} (${b.COURSE_NAME}).`
    );

    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Attendance No-Show',
      action: `Marked booking #${req.params.id} as no-show`,
      entityType: 'booking', entityId: Number(req.params.id),
    });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Booking marked as no-show.' });
}, 'Failed to record no-show.'));

router.get('/api/rooms/:id/attendance', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;
  const roomId = Number(req.params.id);
  if (!roomId) return sendError(res, 400, 'Room ID is required.');

  const data = await withConnection(async (conn) => {
    const roomRes = await conn.execute(
      `SELECT r.room_id, r.room_number, r.session_date, r.start_time, r.end_time,
              r.teacher_id, c.course_name, c.course_code, u.full_name AS teacher_name
         FROM rooms r
         JOIN courses c ON c.course_id = r.course_id
         JOIN users u ON u.user_id = r.teacher_id
        WHERE r.room_id = :id`,
      { id: roomId }
    );
    if (roomRes.rows.length === 0) throw httpError(404, 'Room not found.');
    const r = roomRes.rows[0];

    if (req.user.role === 'teacher' && r.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'You are not authorized to view attendance for this presentation room.');
    }

    const slotsRes = await conn.execute(
      `SELECT s.slot_id, s.start_time, s.end_time, s.status AS slot_status,
              b.booking_id, b.booking_type, b.topic, b.token, b.status AS booking_status,
              b.student_id, u.full_name AS student_name, st.student_code,
              att.status AS attendance_status, att.marked_at,
              mu.full_name AS marked_by_name
         FROM slots s
    LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status <> 'cancelled'
    LEFT JOIN users u ON u.user_id = b.student_id
    LEFT JOIN students st ON st.student_id = u.user_id
    LEFT JOIN attendance att ON att.booking_id = b.booking_id
    LEFT JOIN users mu ON mu.user_id = att.marked_by
        WHERE s.room_id = :id
        ORDER BY s.start_time ASC`,
      { id: roomId }
    );

    const slots = slotsRes.rows.map((row) => ({
      slotId: row.SLOT_ID,
      startTime: fmtTime(row.START_TIME),
      endTime: fmtTime(row.END_TIME),
      rawStartTime: row.START_TIME,
      rawEndTime: row.END_TIME,
      slotStatus: row.SLOT_STATUS,
      booking: row.BOOKING_ID ? {
        id: row.BOOKING_ID,
        type: row.BOOKING_TYPE,
        topic: row.TOPIC,
        token: row.TOKEN,
        status: row.BOOKING_STATUS,
        studentName: row.STUDENT_NAME,
        studentCode: row.STUDENT_CODE,
        attendanceStatus: row.ATTENDANCE_STATUS || (row.BOOKING_STATUS === 'no_show' ? 'absent' : (row.BOOKING_STATUS === 'attended' ? 'present' : null)),
        markedAt: row.MARKED_AT ? new Date(row.MARKED_AT).toISOString() : null,
        markedByName: row.MARKED_BY_NAME || null,
      } : null,
    }));

    const bookedSlots = slots.filter((s) => s.booking);
    const summary = {
      totalSlots: slots.length,
      totalBooked: bookedSlots.length,
      present: bookedSlots.filter((s) => s.booking.attendanceStatus === 'present').length,
      late: bookedSlots.filter((s) => s.booking.attendanceStatus === 'late').length,
      absent: bookedSlots.filter((s) => s.booking.attendanceStatus === 'absent').length,
      excused: bookedSlots.filter((s) => s.booking.attendanceStatus === 'excused').length,
      unmarked: bookedSlots.filter((s) => !s.booking.attendanceStatus).length,
    };

    return {
      room: {
        id: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        sessionDate: fmtDate(r.SESSION_DATE),
        startTime: fmtTime(r.START_TIME),
        endTime: fmtTime(r.END_TIME),
        courseName: r.COURSE_NAME,
        courseCode: r.COURSE_CODE,
        teacherName: r.TEACHER_NAME,
      },
      summary,
      slots,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load session attendance.'));

router.get('/api/waitlist/mine', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const list = await withConnection(async (conn) => {
    const rows = await conn.execute(
      `SELECT w.waitlist_id, w.room_id, w.status, w.offered_slot_id, w.offered_at, w.offer_expires_at, w.created_at,
              r.room_number, r.session_date, r.slot_duration_min,
              c.course_id, c.course_name, c.course_code,
              s.start_time, s.end_time,
              u.full_name AS teacher_name,
              pb.booking_id AS provisional_booking_id
         FROM waitlist w
         JOIN rooms r ON r.room_id = w.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN teachers t ON t.teacher_id = r.teacher_id
         JOIN users u ON u.user_id = t.teacher_id
    LEFT JOIN slots s ON s.slot_id = w.offered_slot_id
    LEFT JOIN bookings pb ON pb.slot_id = w.offered_slot_id AND pb.student_id = w.student_id AND pb.status = 'provisional'
        WHERE w.student_id = :sid AND w.status IN ('waiting', 'offered')
        ORDER BY w.created_at DESC`,
      { sid: req.user.id }
    );

    const items = [];
    for (const r of rows.rows) {
      const expiresAt = r.OFFER_EXPIRES_AT ? new Date(r.OFFER_EXPIRES_AT) : null;
      const isExpired = expiresAt ? expiresAt.getTime() <= Date.now() : false;

      let position = null;
      if (r.STATUS === 'waiting') {
        const posRes = await conn.execute(
          `SELECT COUNT(*) + 1 AS pos
             FROM waitlist
            WHERE room_id = :roomId AND status = 'waiting' AND created_at < :myCreatedAt`,
          { roomId: r.ROOM_ID, myCreatedAt: r.CREATED_AT }
        );
        position = posRes.rows[0].POS;
      }

      items.push({
        id: r.WAITLIST_ID,
        roomId: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        courseId: r.COURSE_ID,
        courseName: r.COURSE_NAME,
        courseCode: r.COURSE_CODE,
        teacherName: r.TEACHER_NAME,
        date: fmtDate(r.SESSION_DATE),
        status: isExpired ? 'expired' : r.STATUS,
        position,
        offeredSlotId: r.OFFERED_SLOT_ID || null,
        provisionalBookingId: r.PROVISIONAL_BOOKING_ID || null,
        startTime: r.START_TIME ? fmtTime(r.START_TIME) : null,
        endTime: r.END_TIME ? fmtTime(r.END_TIME) : null,
        offeredAt: r.OFFERED_AT ? new Date(r.OFFERED_AT).toISOString() : null,
        offerExpiresAt: expiresAt ? expiresAt.toISOString() : null,
        expiresInMs: expiresAt ? Math.max(0, expiresAt.getTime() - Date.now()) : 0,
        createdAt: new Date(r.CREATED_AT).toISOString(),
      });
    }
    return items;
  });

  sendJson(res, 200, { waitlist: list });
}, 'Failed to load waitlist entries.'));

router.post('/api/waitlist/:id/accept', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  const { topic = 'Waitlist Presentation', type = 'individual', members } = await readJsonBody(req).catch(() => ({}));

  const booking = await withConnection(async (conn) => {
    const wRes = await conn.execute(
      `SELECT w.waitlist_id, w.room_id, w.student_id, w.offered_slot_id, w.offer_expires_at,
              s.start_time, s.end_time, r.room_number, r.session_date, r.course_id, r.teacher_id, c.course_name
         FROM waitlist w
         JOIN slots s ON s.slot_id = w.offered_slot_id
         JOIN rooms r ON r.room_id = w.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE w.waitlist_id = :wid AND w.student_id = :sid AND w.status = 'offered'
          FOR UPDATE OF w.waitlist_id`,
      { wid: req.params.id, sid: req.user.id }
    );
    if (wRes.rows.length === 0) throw httpError(404, 'No pending waitlist offer found.');
    const w = wRes.rows[0];

    // Check if offer expired
    if (w.OFFER_EXPIRES_AT && new Date(w.OFFER_EXPIRES_AT).getTime() <= Date.now()) {
      await conn.execute(`UPDATE waitlist SET status = 'expired' WHERE waitlist_id = :wid`, { wid: w.WAITLIST_ID });
      await conn.execute(
        `UPDATE bookings
            SET status = 'cancelled', cancellation_reason = 'Waitlist offer expired'
          WHERE slot_id = :slotId AND student_id = :sid AND status = 'provisional'`,
        { slotId: w.OFFERED_SLOT_ID, sid: req.user.id }
      );
      // Pass offer to the next student
      await promoteNextWaitlistStudent(
        conn, w.ROOM_ID, w.OFFERED_SLOT_ID, w.SESSION_DATE, w.START_TIME, w.ROOM_NUMBER, w.COURSE_NAME, w.COURSE_ID
      );
      await conn.commit();
      throw httpError(410, 'Your waitlist offer has expired.');
    }

    // Check for provisional booking
    const bRes = await conn.execute(
      `SELECT booking_id FROM bookings
        WHERE slot_id = :slotId AND student_id = :sid AND status = 'provisional'
          FOR UPDATE OF booking_id`,
      { slotId: w.OFFERED_SLOT_ID, sid: req.user.id }
    );

    let bookingId;
    let token = bookingToken();
    const cleanTopic = topic && String(topic).trim() ? String(topic).trim() : 'Waitlist Presentation';
    const cleanType = ['individual', 'group'].includes(type) ? type : 'individual';

    if (bRes.rows.length > 0) {
      bookingId = bRes.rows[0].BOOKING_ID;
      let updated = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await conn.execute(
            `UPDATE bookings
                SET status = 'confirmed',
                    token = :token,
                    topic = :topic,
                    booking_type = :type,
                    offer_expires_at = NULL
              WHERE booking_id = :bid`,
            { token, topic: cleanTopic, type: cleanType, bid: bookingId }
          );
          updated = true;
          break;
        } catch (err) {
          if (err.errorNum === 1 && attempt < 4) { token = bookingToken(); continue; }
          throw err;
        }
      }
      if (!updated) throw httpError(500, 'Could not assign unique token to booking.');
    } else {
      // Fallback: insert confirmed booking if provisional row was not found
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const insert = await conn.execute(
            `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
             VALUES (:slotId, :sid, :type, :topic, :token, 'confirmed')
             RETURNING booking_id INTO :outId`,
            {
              slotId: w.OFFERED_SLOT_ID, sid: req.user.id, type: cleanType, topic: cleanTopic, token,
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
    }

    // If group booking, add members if supplied
    if (cleanType === 'group' && Array.isArray(members) && members.length > 0) {
      for (const m of members) {
        if (m.code && m.name) {
          await conn.execute(
            `INSERT INTO booking_members (booking_id, student_code, student_name)
             VALUES (:bid, :code, :name)`,
            { bid: bookingId, code: String(m.code).trim().toUpperCase(), name: String(m.name).trim() }
          );
        }
      }
    }

    await conn.execute(`UPDATE slots SET status = 'booked' WHERE slot_id = :slotId`, { slotId: w.OFFERED_SLOT_ID });
    await conn.execute(`UPDATE waitlist SET status = 'accepted' WHERE waitlist_id = :wid`, { wid: w.WAITLIST_ID });

    await conn.execute(
      `INSERT INTO notifications (user_id, type, message, link_url)
       VALUES (:userId, 'booking_confirmed', :msg, '/student/bookings.html')`,
      { userId: req.user.id, msg: `Your waitlist booking (${token}) is confirmed for Room ${w.ROOM_NUMBER}.` }
    );

    const studentUser = await conn.execute(`SELECT full_name FROM users WHERE user_id = :id`, { id: req.user.id });
    const studentName = studentUser.rows[0]?.FULL_NAME || 'Student';
    await notifyUser(conn, w.TEACHER_ID, 'new_booking', `Waitlist booking confirmed (${token}) — ${w.COURSE_NAME}.`, '/teacher/rooms.html');
    await notifyAdmins(conn, 'new_booking', `Waitlist booking confirmed (${token}) by ${studentName} — ${w.COURSE_NAME}.`, '/admin/rooms.html');

    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Waitlist Claimed',
      action: `Claimed offered slot #${w.OFFERED_SLOT_ID} from waitlist — token ${token}`, entityType: 'booking', entityId: bookingId,
    });
    await conn.commit();
    return { id: bookingId, token };
  });

  sendJson(res, 201, booking);
}, 'Failed to claim waitlist offer.'));

router.post('/api/waitlist/:id/decline', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;
  await withConnection(async (conn) => {
    const wRes = await conn.execute(
      `SELECT w.waitlist_id, w.room_id, w.offered_slot_id,
              s.start_time, s.end_time, r.room_number, r.session_date, r.course_id, c.course_name
         FROM waitlist w
         JOIN slots s ON s.slot_id = w.offered_slot_id
         JOIN rooms r ON r.room_id = w.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE w.waitlist_id = :wid AND w.student_id = :sid AND w.status = 'offered'
          FOR UPDATE OF w.waitlist_id`,
      { wid: req.params.id, sid: req.user.id }
    );
    if (wRes.rows.length === 0) throw httpError(404, 'No pending waitlist offer found.');
    const w = wRes.rows[0];

    await conn.execute(`UPDATE waitlist SET status = 'cancelled' WHERE waitlist_id = :wid`, { wid: w.WAITLIST_ID });

    // Cancel provisional booking
    await conn.execute(
      `UPDATE bookings
          SET status = 'cancelled',
              cancellation_reason = 'Waitlist offer declined'
        WHERE slot_id = :slotId AND student_id = :sid AND status = 'provisional'`,
      { slotId: w.OFFERED_SLOT_ID, sid: req.user.id }
    );

    // Pass offer to the next student inside the same transaction
    await promoteNextWaitlistStudent(
      conn,
      w.ROOM_ID,
      w.OFFERED_SLOT_ID,
      w.SESSION_DATE,
      w.START_TIME,
      w.ROOM_NUMBER,
      w.COURSE_NAME,
      w.COURSE_ID
    );

    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Waitlist Offer Declined',
      action: `Declined waitlist offer for room #${w.ROOM_ID}`, entityType: 'waitlist', entityId: Number(req.params.id),
    });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Offer declined.' });
}, 'Failed to decline waitlist offer.'));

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
  const result = await withConnection(async (conn) => {
    const rows = await conn.execute(
       `SELECT b.booking_id, b.booking_type, b.topic, b.token, b.status,
               s.start_time, s.end_time, r.session_date, r.room_number, r.room_id, r.submission_deadline,
               r.semester, r.exam_type, r.presentation_mode,
               c.course_name, c.course_code, u.full_name AS student_name,
               st.student_code AS student_code, st.batch AS student_batch,
               ps.submission_id, ps.is_draft, ps.video_link, ps.submitted_at, ps.marks,
               att.status AS attendance_status, att.marked_at AS attendance_marked_at
          FROM bookings b
          JOIN slots s ON s.slot_id = b.slot_id
          JOIN rooms r ON r.room_id = s.room_id
          JOIN courses c ON c.course_id = r.course_id
          JOIN users u ON u.user_id = b.student_id
          JOIN students st ON st.student_id = b.student_id
     LEFT JOIN (SELECT ps1.* FROM presentation_submissions ps1
                WHERE ps1.submission_id = (SELECT MAX(ps2.submission_id) FROM presentation_submissions ps2 WHERE ps2.booking_id = ps1.booking_id)) ps
            ON ps.booking_id = b.booking_id
     LEFT JOIN attendance att ON att.booking_id = b.booking_id
         WHERE r.teacher_id = :id AND (:status IS NULL OR b.status = :status)
         ORDER BY r.session_date DESC, s.start_time DESC`,
      { id: req.user.id, status: status || null }
    );

    // Group member counts
    const groupBookings = rows.rows.filter((r) => r.BOOKING_TYPE === 'group').map((r) => r.BOOKING_ID);
    const memberCounts = {};
    if (groupBookings.length > 0) {
      const placeholders = groupBookings.map((_, i) => `:gid${i}`).join(',');
      const gBinds = {};
      groupBookings.forEach((id, i) => { gBinds[`gid${i}`] = id; });
      const memRes = await conn.execute(
        `SELECT booking_id, COUNT(*) AS cnt FROM booking_members WHERE booking_id IN (${placeholders}) GROUP BY booking_id`,
        gBinds
      );
      for (const m of memRes.rows) {
        memberCounts[m.BOOKING_ID] = m.CNT;
      }
    }

    const { deriveStatus, isDeadlinePassed } = require('../lib/deadline');

    return rows.rows.map((r) => {
      const subStatus = deriveStatus(r, r.SUBMISSION_DEADLINE);
      const extraMembers = memberCounts[r.BOOKING_ID] || 0;
      const displayName = r.BOOKING_TYPE === 'group' && extraMembers > 0
        ? `${r.STUDENT_NAME} +${extraMembers}`
        : r.STUDENT_NAME;

      return {
        id: r.BOOKING_ID,
        type: r.BOOKING_TYPE,
        topic: r.TOPIC,
        token: r.TOKEN,
        status: r.STATUS,
        attendanceStatus: r.ATTENDANCE_STATUS || (r.STATUS === 'no_show' ? 'absent' : (r.STATUS === 'attended' ? 'present' : null)),
        attendanceMarkedAt: r.ATTENDANCE_MARKED_AT ? new Date(r.ATTENDANCE_MARKED_AT).toISOString() : null,
        date: fmtDate(r.SESSION_DATE),
        startTime: fmtTime(r.START_TIME),
        endTime: fmtTime(r.END_TIME),
        roomId: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        courseName: r.COURSE_NAME,
        courseCode: r.COURSE_CODE,
         studentName: r.STUDENT_NAME,
         studentId: r.STUDENT_CODE || null,
         batch: r.STUDENT_BATCH || null,
         semester: r.SEMESTER || null,
         examType: r.EXAM_TYPE || null,
         presentationMode: r.PRESENTATION_MODE || null,
         submissionDeadline: r.SUBMISSION_DEADLINE ? new Date(r.SUBMISSION_DEADLINE).toISOString() : null,
         videoLink: r.VIDEO_LINK || null,
         marks: r.MARKS != null ? Number(r.MARKS) : null,
         displayName,
        submissionStatus: subStatus,
        submissionId: r.SUBMISSION_ID || null,
        isDeadlinePassed: isDeadlinePassed(r.SUBMISSION_DEADLINE),
      };
    });
  });

  sendJson(res, 200, { bookings: result });
}, 'Failed to load bookings.'));
