const oracledb = require('oracledb');
const { withConnection } = require('../db/pool');
const { getSetting } = require('./settings');
const { notifyUser } = require('./notify');
const { fmtDate } = require('./http');

let timer = null;
let isRunning = false;

// Asia/Dhaka time helper (UTC+6)
function getDhakaNow() {
  return new Date();
}

function parseSlotDateTime(dateVal, timeVal) {
  if (!dateVal) return null;
  const dStr = dateVal instanceof Date ? fmtDate(dateVal) : String(dateVal).substring(0, 10);
  const tStr = timeVal ? String(timeVal).trim() : '00:00';
  const fullTime = tStr.length === 5 ? `${tStr}:00` : tStr;
  return new Date(`${dStr}T${fullTime}+06:00`);
}

/**
 * Checks if a reminder has already been logged.
 */
async function hasReminder(conn, entityType, entityId, kind) {
  const res = await conn.execute(
    `SELECT 1 FROM reminder_log WHERE entity_type = :entityType AND entity_id = :entityId AND kind = :kind`,
    { entityType, entityId, kind }
  );
  return res.rows.length > 0;
}

/**
 * Idempotently inserts a record into REMINDER_LOG.
 * Returns true if newly inserted, false if already exists (ORA-00001).
 */
async function logReminder(conn, entityType, entityId, kind) {
  try {
    await conn.execute(
      `INSERT INTO reminder_log (entity_type, entity_id, kind) VALUES (:entityType, :entityId, :kind)`,
      { entityType, entityId, kind }
    );
    return true;
  } catch (err) {
    if (err.errorNum === 1) {
      // ORA-00001: Unique constraint (entity_type, entity_id, kind) violated
      return false;
    }
    throw err;
  }
}

/**
 * Promotes the next eligible waiting student for a freed slot.
 * Locks the slot and candidate waitlist entries in the same transaction.
 * Creates a booking with status 'provisional' and offer_expires_at (Decision #5).
 * Re-checks student conflicts at promotion time.
 */
async function promoteNextWaitlistStudent(conn, roomId, slotId, sessionDate, startTime, roomNumber, courseName, courseId) {
  // Lock the slot row and fetch authoritative details
  const slotRes = await conn.execute(
    `SELECT s.slot_id, s.start_time, s.end_time, s.status,
            r.room_id, r.room_number, r.session_date, r.course_id, c.course_name
       FROM slots s
       JOIN rooms r ON r.room_id = s.room_id
       JOIN courses c ON c.course_id = r.course_id
      WHERE s.slot_id = :slotId
        FOR UPDATE OF s.slot_id`,
    { slotId }
  );
  if (slotRes.rows.length === 0) return null;
  const sInfo = slotRes.rows[0];

  roomId = sInfo.ROOM_ID;
  roomNumber = sInfo.ROOM_NUMBER;
  courseName = sInfo.COURSE_NAME;
  courseId = sInfo.COURSE_ID;
  sessionDate = sInfo.SESSION_DATE;
  startTime = sInfo.START_TIME;
  const endTime = sInfo.END_TIME;

  const slotStart = parseSlotDateTime(sessionDate, startTime);
  const now = getDhakaNow();
  const msUntilStart = slotStart ? slotStart.getTime() - now.getTime() : 0;

  // Decision #5: If under 30 minutes remain before slot starts, cannot offer to waitlist.
  if (msUntilStart < 30 * 60 * 1000) {
    await conn.execute(
      `UPDATE slots SET status = 'open' WHERE slot_id = :slotId`,
      { slotId }
    );
    return null;
  }

  // Calculate offer window (Decision #5)
  // Window = WAITLIST_OFFER_HOURS (default 2h).
  // If slot starts in less than that: min(window, time to start - 15 min, at least 30 min).
  const offerHours = getSetting('WAITLIST_OFFER_HOURS') || 2;
  let windowMs = offerHours * 60 * 60 * 1000;
  if (msUntilStart < windowMs) {
    const adjustedWindow = msUntilStart - 15 * 60 * 1000;
    windowMs = Math.max(adjustedWindow, 30 * 60 * 1000);
  }
  const expiresAt = new Date(Date.now() + windowMs);

  // Lock and pick waiting entries in FIFO order
  const nextRes = await conn.execute(
    `SELECT w.waitlist_id, w.student_id, st.student_code, u.full_name
       FROM waitlist w
       JOIN students st ON st.student_id = w.student_id
       JOIN users u ON u.user_id = w.student_id
      WHERE w.room_id = :roomId AND w.status = 'waiting'
      ORDER BY w.created_at ASC
        FOR UPDATE OF w.waitlist_id`,
    { roomId }
  );

  for (const nextStudent of nextRes.rows) {
    // Re-verify candidate is still in 'waiting' status (concurrency guard against simultaneous cancels)
    const freshCheck = await conn.execute(
      `SELECT status FROM waitlist WHERE waitlist_id = :wid`,
      { wid: nextStudent.WAITLIST_ID }
    );
    if (freshCheck.rows.length === 0 || freshCheck.rows[0].STATUS !== 'waiting') {
      continue;
    }

    // 1. Check if student already has an active booking for this course (leader or member)
    const dupeCheck = await conn.execute(
      `SELECT b.booking_id FROM bookings b
         JOIN slots s2 ON s2.slot_id = b.slot_id
         JOIN rooms r2 ON r2.room_id = s2.room_id
        WHERE b.status IN ('confirmed', 'attended', 'provisional')
          AND r2.course_id = :courseId
          AND (
            b.student_id = :sid
            OR b.booking_id IN (
              SELECT bm.booking_id FROM booking_members bm WHERE UPPER(bm.student_code) = UPPER(:scode)
            )
          )`,
      { sid: nextStudent.STUDENT_ID, scode: nextStudent.STUDENT_CODE, courseId }
    );
    if (dupeCheck.rows.length > 0) {
      // Ineligible! Mark waitlist entry as cancelled and skip to next student
      await conn.execute(`UPDATE waitlist SET status = 'cancelled' WHERE waitlist_id = :wid`, { wid: nextStudent.WAITLIST_ID });
      continue;
    }

    // 2. Check if student has overlapping active presentation booking (leader or member)
    const overlapCheck = await conn.execute(
      `SELECT b.booking_id FROM bookings b
         JOIN slots s2 ON s2.slot_id = b.slot_id
         JOIN rooms r2 ON r2.room_id = s2.room_id
        WHERE b.status IN ('confirmed', 'attended', 'provisional')
          AND r2.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND s2.start_time < :en AND s2.end_time > :st
          AND (
            b.student_id = :sid
            OR b.booking_id IN (
              SELECT bm.booking_id FROM booking_members bm WHERE UPPER(bm.student_code) = UPPER(:scode)
            )
          )`,
      {
        sid: nextStudent.STUDENT_ID,
        scode: nextStudent.STUDENT_CODE,
        dt: fmtDate(sessionDate),
        st: startTime,
        en: endTime,
      }
    );
    if (overlapCheck.rows.length > 0) {
      // Ineligible due to time clash; skip to next student
      continue;
    }

    // 3. Check if student has overlapping active counselling appointment
    const counselCheck = await conn.execute(
      `SELECT cs.session_id FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
        WHERE th.student_id = :sid
          AND cs.session_date = TO_DATE(:dt, 'YYYY-MM-DD')
          AND cs.status NOT IN ('cancelled', 'declined')
          AND cs.session_time >= :st AND cs.session_time < :en`,
      {
        sid: nextStudent.STUDENT_ID,
        dt: fmtDate(sessionDate),
        st: startTime,
        en: endTime,
      }
    );
    if (counselCheck.rows.length > 0) {
      // Ineligible due to counselling clash; skip to next student
      continue;
    }

    // Eligible candidate found!
    // Create provisional booking in bookings table
    let provisionalBookingId;
    const insertRes = await conn.execute(
      `INSERT INTO bookings (slot_id, student_id, booking_type, topic, status, offer_expires_at, token)
       VALUES (:slotId, :sid, 'individual', 'Provisional Waitlist Offer', 'provisional', :expiresAt, NULL)
       RETURNING booking_id INTO :outId`,
      {
        slotId,
        sid: nextStudent.STUDENT_ID,
        expiresAt,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    provisionalBookingId = insertRes.outBinds.outId[0];

    // Mark waitlist entry offered
    await conn.execute(
      `UPDATE waitlist 
          SET status = 'offered', 
              offered_slot_id = :slotId, 
              offered_at = SYSTIMESTAMP, 
              offer_expires_at = :expiresAt 
        WHERE waitlist_id = :wid`,
      { slotId, expiresAt, wid: nextStudent.WAITLIST_ID }
    );

    // Keep slot marked booked so it is reserved and cannot be booked publicly
    await conn.execute(
      `UPDATE slots SET status = 'booked' WHERE slot_id = :slotId`,
      { slotId }
    );

    const expTime = expiresAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    await notifyUser(
      conn,
      nextStudent.STUDENT_ID,
      'waitlist_offer',
      `URGENT: A slot has opened in Room ${roomNumber} (${courseName})! You have until ${expTime} to claim or decline it.`,
      '/student/browse.html'
    );

    return {
      waitlistId: nextStudent.WAITLIST_ID,
      studentId: nextStudent.STUDENT_ID,
      bookingId: provisionalBookingId,
      expiresAt,
    };
  }

  // No eligible waiting students found, reopen slot to public
  await conn.execute(
    `UPDATE slots SET status = 'open' WHERE slot_id = :slotId`,
    { slotId }
  );
  return null;
}

/**
 * Evaluates expired waitlist offers and promotes the next waiting student in line.
 */
async function processWaitlistExpiries(conn) {
  const expiredRes = await conn.execute(
    `SELECT w.waitlist_id, w.room_id, w.student_id, w.offered_slot_id,
            s.start_time, s.end_time, r.session_date, r.room_number, c.course_name, c.course_id
       FROM waitlist w
       JOIN slots s ON s.slot_id = w.offered_slot_id
       JOIN rooms r ON r.room_id = w.room_id
       JOIN courses c ON c.course_id = r.course_id
      WHERE w.status = 'offered'
        AND w.offer_expires_at <= SYSTIMESTAMP
        FOR UPDATE OF w.waitlist_id`
  );

  for (const row of expiredRes.rows) {
    const slotId = row.OFFERED_SLOT_ID;
    const roomId = row.ROOM_ID;
    const studentId = row.STUDENT_ID;

    // 1. Mark waitlist entry expired
    await conn.execute(
      `UPDATE waitlist SET status = 'expired' WHERE waitlist_id = :wid`,
      { wid: row.WAITLIST_ID }
    );

    // 2. Cancel the provisional booking
    await conn.execute(
      `UPDATE bookings
          SET status = 'cancelled',
              cancellation_reason = 'Waitlist offer expired'
        WHERE slot_id = :slotId AND student_id = :sid AND status = 'provisional'`,
      { slotId, sid: studentId }
    );

    // 3. Notify student
    await notifyUser(
      conn,
      studentId,
      'waitlist_expired',
      `Your reservation offer for Room ${row.ROOM_NUMBER} (${row.COURSE_NAME}) has expired.`,
      '/student/browse.html'
    );

    // 4. Promote next waiting student inside the same transaction
    await promoteNextWaitlistStudent(
      conn,
      roomId,
      slotId,
      row.SESSION_DATE,
      row.START_TIME,
      row.ROOM_NUMBER,
      row.COURSE_NAME,
      row.COURSE_ID
    );
  }
}

/**
 * Presentation reminders: 24h and 1h before slot start.
 * Idempotent via REMINDER_LOG.
 */
async function processPresentationReminders(conn) {
  const now = getDhakaNow();
  const todayStr = fmtDate(now);

  const res = await conn.execute(
    `SELECT b.booking_id, b.student_id, b.token, b.topic,
            r.room_id, r.room_number, r.session_date, r.teacher_id,
            s.slot_id, s.start_time, s.end_time,
            c.course_name, c.course_code
       FROM bookings b
       JOIN slots s ON s.slot_id = b.slot_id
       JOIN rooms r ON r.room_id = s.room_id
       JOIN courses c ON c.course_id = r.course_id
      WHERE b.status = 'confirmed'
        AND r.session_date >= TO_DATE(:today, 'YYYY-MM-DD')
        AND r.session_date <= TO_DATE(:today, 'YYYY-MM-DD') + 2`,
    { today: todayStr }
  );

  for (const row of res.rows) {
    const slotStart = parseSlotDateTime(row.SESSION_DATE, row.START_TIME);
    if (!slotStart) continue;
    const diffMs = slotStart.getTime() - now.getTime();
    if (diffMs <= 0) continue; // Presentation already started or ended

    // Fetch verified group members for this booking (if group)
    const membersRes = await conn.execute(
      `SELECT s.student_id FROM booking_members bm
         JOIN students s ON s.student_code = bm.student_code
        WHERE bm.booking_id = :bid`,
      { bid: row.BOOKING_ID }
    );
    const memberIds = membersRes.rows.map((m) => m.STUDENT_ID);

    // 1. 24-hour presentation reminder (0 < diffMs <= 24h)
    if (diffMs <= 24 * 60 * 60 * 1000) {
      if (!(await hasReminder(conn, 'booking', row.BOOKING_ID, 'presentation_24h'))) {
        if (await logReminder(conn, 'booking', row.BOOKING_ID, 'presentation_24h')) {
          // Notify student leader
          await notifyUser(
            conn,
            row.STUDENT_ID,
            'presentation_reminder_24h',
            `Reminder: Presentation for ${row.COURSE_NAME} (Room ${row.ROOM_NUMBER}, Token ${row.TOKEN}) starts at ${row.START_TIME} tomorrow.`,
            '/student/bookings.html'
          );
          // Notify group members
          for (const mId of memberIds) {
            await notifyUser(
              conn,
              mId,
              'presentation_reminder_24h',
              `Reminder: Group presentation for ${row.COURSE_NAME} (Room ${row.ROOM_NUMBER}, Token ${row.TOKEN}) starts at ${row.START_TIME} tomorrow.`,
              '/student/bookings.html'
            );
          }
          // Notify session teacher
          await notifyUser(
            conn,
            row.TEACHER_ID,
            'presentation_reminder_24h',
            `Upcoming presentation session tomorrow: ${row.COURSE_NAME} in Room ${row.ROOM_NUMBER} at ${row.START_TIME}.`,
            '/teacher/bookings.html'
          );
        }
      }
    }

    // 2. 1-hour presentation reminder (0 < diffMs <= 1h)
    if (diffMs <= 60 * 60 * 1000) {
      if (!(await hasReminder(conn, 'booking', row.BOOKING_ID, 'presentation_1h'))) {
        if (await logReminder(conn, 'booking', row.BOOKING_ID, 'presentation_1h')) {
          // Notify student leader
          await notifyUser(
            conn,
            row.STUDENT_ID,
            'presentation_reminder_1h',
            `Starting soon: Presentation for ${row.COURSE_NAME} (Room ${row.ROOM_NUMBER}) starts in less than 1 hour at ${row.START_TIME}! Token: ${row.TOKEN}.`,
            '/student/bookings.html'
          );
          // Notify group members
          for (const mId of memberIds) {
            await notifyUser(
              conn,
              mId,
              'presentation_reminder_1h',
              `Starting soon: Group presentation for ${row.COURSE_NAME} (Room ${row.ROOM_NUMBER}) starts in less than 1 hour at ${row.START_TIME}! Token: ${row.TOKEN}.`,
              '/student/bookings.html'
            );
          }
          // Notify session teacher
          await notifyUser(
            conn,
            row.TEACHER_ID,
            'presentation_reminder_1h',
            `Presentation session starting in less than 1 hour: Room ${row.ROOM_NUMBER} (${row.COURSE_NAME}) at ${row.START_TIME}.`,
            '/teacher/bookings.html'
          );
        }
      }
    }
  }
}

/**
 * Submission deadline warnings: 24h before submission deadline.
 * Idempotent via REMINDER_LOG.
 */
async function processDeadlineWarnings(conn) {
  const now = getDhakaNow();

  const res = await conn.execute(
    `SELECT b.booking_id, b.student_id, b.token,
            r.room_number, r.submission_deadline,
            c.course_name,
            ps.submission_id, ps.is_draft
       FROM bookings b
       JOIN slots s ON s.slot_id = b.slot_id
       JOIN rooms r ON r.room_id = s.room_id
       JOIN courses c ON c.course_id = r.course_id
  LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
      WHERE b.status IN ('confirmed', 'attended')
        AND r.submission_deadline IS NOT NULL
        AND r.submission_deadline > SYSTIMESTAMP
        AND r.submission_deadline <= SYSTIMESTAMP + INTERVAL '1' DAY`
  );

  for (const row of res.rows) {
    // If student has already finalized submission (not draft), no deadline warning needed
    if (row.SUBMISSION_ID && Number(row.IS_DRAFT) === 0) continue;

    const deadlineDate = new Date(row.SUBMISSION_DEADLINE);
    const diffMs = deadlineDate.getTime() - now.getTime();
    if (diffMs <= 0 || diffMs > 24 * 60 * 60 * 1000) continue;

    if (!(await hasReminder(conn, 'booking', row.BOOKING_ID, 'submission_deadline_24h'))) {
      if (await logReminder(conn, 'booking', row.BOOKING_ID, 'submission_deadline_24h')) {
        // Notify student leader
        await notifyUser(
          conn,
          row.STUDENT_ID,
          'deadline_warning_24h',
          `Submission Deadline Warning: Deliverables for ${row.COURSE_NAME} (Room ${row.ROOM_NUMBER}) are due in less than 24 hours!`,
          `/student/submit.html?bookingId=${row.BOOKING_ID}`
        );

        // Notify group members
        const membersRes = await conn.execute(
          `SELECT s.student_id FROM booking_members bm
             JOIN students s ON s.student_code = bm.student_code
            WHERE bm.booking_id = :bid`,
          { bid: row.BOOKING_ID }
        );
        for (const m of membersRes.rows) {
          await notifyUser(
            conn,
            m.STUDENT_ID,
            'deadline_warning_24h',
            `Submission Deadline Warning: Group deliverables for ${row.COURSE_NAME} (Room ${row.ROOM_NUMBER}) are due in less than 24 hours!`,
            `/student/submit.html?bookingId=${row.BOOKING_ID}`
          );
        }
      }
    }
  }
}

/**
 * Counselling reminders: 24h and 1h before session start.
 * Idempotent via REMINDER_LOG. (Hook for S6)
 */
async function processCounselingReminders(conn) {
  const now = getDhakaNow();
  const todayStr = fmtDate(now);

  const res = await conn.execute(
    `SELECT cs.session_id, cs.title, cs.topic_category, cs.session_date, cs.session_time,
            th.student_id, th.teacher_id,
            tu.full_name AS teacher_name, su.full_name AS student_name, st.student_code
       FROM counseling_sessions cs
       JOIN counseling_threads th ON th.thread_id = cs.thread_id
       JOIN teachers t ON t.teacher_id = th.teacher_id
       JOIN users tu ON tu.user_id = t.teacher_id
       JOIN students st ON st.student_id = th.student_id
       JOIN users su ON su.user_id = st.student_id
      WHERE cs.status IN ('scheduled', 'confirmed')
        AND cs.session_date >= TO_DATE(:today, 'YYYY-MM-DD')
        AND cs.session_date <= TO_DATE(:today, 'YYYY-MM-DD') + 2`,
    { today: todayStr }
  );

  for (const cs of res.rows) {
    const sessionStart = parseSlotDateTime(cs.SESSION_DATE, cs.SESSION_TIME);
    if (!sessionStart) continue;
    const diffMs = sessionStart.getTime() - now.getTime();
    if (diffMs <= 0) continue;

    // 1. 24-hour counselling reminder
    if (diffMs <= 24 * 60 * 60 * 1000) {
      if (!(await hasReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_24h'))) {
        if (await logReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_24h')) {
          await notifyUser(
            conn,
            cs.STUDENT_ID,
            'counseling_24h',
            `Upcoming counselling session with ${cs.TEACHER_NAME} tomorrow at ${cs.SESSION_TIME}.`,
            '/student/counseling.html'
          );
          await notifyUser(
            conn,
            cs.TEACHER_ID,
            'counseling_24h',
            `Upcoming counselling session with ${cs.STUDENT_NAME} (${cs.STUDENT_CODE}) tomorrow at ${cs.SESSION_TIME}.`,
            '/teacher/counseling.html'
          );
        }
      }
    }

    // 2. 1-hour counselling reminder
    if (diffMs <= 60 * 60 * 1000) {
      if (!(await hasReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_1h'))) {
        if (await logReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_1h')) {
          await notifyUser(
            conn,
            cs.STUDENT_ID,
            'counseling_1h',
            `Counselling session starting in less than 1 hour with ${cs.TEACHER_NAME} at ${cs.SESSION_TIME}.`,
            '/student/counseling.html'
          );
          await notifyUser(
            conn,
            cs.TEACHER_ID,
            'counseling_1h',
            `Counselling session starting in less than 1 hour with ${cs.STUDENT_NAME} (${cs.STUDENT_CODE}) at ${cs.SESSION_TIME}.`,
            '/teacher/counseling.html'
          );
        }
      }
    }
  }
}

/**
 * Follow-up due today and overdue notifications (Hook for S7).
 * Note: Derived states (expired, overdue) are computed dynamically in queries, NEVER stored in columns.
 */
async function processFollowUpNotifications(conn) {
  const overdueDays = Number(getSetting('FOLLOWUP_OVERDUE_DAYS') || 7);
  const { today: todayStr } = require('./deadline').getDhakaDateAndTime();

  const res = await conn.execute(
    `SELECT cs.session_id, cs.title, cs.topic_category, cs.session_date, cs.follow_up_due_date,
            th.teacher_id, tu.full_name AS teacher_name, su.full_name AS student_name, st.student_code
       FROM counseling_sessions cs
       JOIN counseling_threads th ON th.thread_id = cs.thread_id
       JOIN teachers t ON t.teacher_id = th.teacher_id
       JOIN users tu ON tu.user_id = t.teacher_id
       JOIN students st ON st.student_id = th.student_id
       JOIN users su ON su.user_id = st.student_id
      WHERE cs.follow_up_needed = 1
        AND cs.status <> 'completed'`
  );

  for (const cs of res.rows) {
    let dueDateStr;
    if (cs.FOLLOW_UP_DUE_DATE) {
      dueDateStr = fmtDate(cs.FOLLOW_UP_DUE_DATE);
    } else {
      const d = new Date(cs.SESSION_DATE);
      d.setDate(d.getDate() + overdueDays);
      dueDateStr = fmtDate(d);
    }

    // 1. Follow-up Due Today
    if (dueDateStr === todayStr) {
      if (!(await hasReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_followup_due_today'))) {
        if (await logReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_followup_due_today')) {
          await notifyUser(
            conn,
            cs.TEACHER_ID,
            'counseling_followup_due_today',
            `Follow-up Due Today: Session #${cs.SESSION_ID} with ${cs.STUDENT_NAME} (${cs.STUDENT_CODE}) is due today.`,
            '/teacher/counseling.html'
          );
        }
      }
    }
    // 2. Follow-up Overdue
    else if (dueDateStr < todayStr) {
      if (!(await hasReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_followup_overdue'))) {
        if (await logReminder(conn, 'counseling_session', cs.SESSION_ID, 'counseling_followup_overdue')) {
          await notifyUser(
            conn,
            cs.TEACHER_ID,
            'counseling_followup_overdue',
            `Overdue Follow-up Alert: Session #${cs.SESSION_ID} with ${cs.STUDENT_NAME} (${cs.STUDENT_CODE}) requires resolution.`,
            '/teacher/counseling.html'
          );
        }
      }
    }
  }

  // Check new FOLLOW_UPS table entries
  const fuRes = await conn.execute(
    `SELECT fu.followup_id, fu.session_id, fu.student_id, fu.teacher_id,
            fu.subject, fu.due_date,
            tu.full_name AS teacher_name, su.full_name AS student_name, st.student_code
       FROM follow_ups fu
       JOIN teachers t ON t.teacher_id = fu.teacher_id
       JOIN users tu ON tu.user_id = t.teacher_id
       JOIN students st ON st.student_id = fu.student_id
       JOIN users su ON su.user_id = st.student_id
      WHERE fu.status = 'pending'`
  );

  for (const fu of fuRes.rows) {
    const dueDateStr = fmtDate(fu.DUE_DATE);
    if (dueDateStr === todayStr) {
      if (!(await hasReminder(conn, 'follow_up', fu.FOLLOWUP_ID, 'followup_due_today'))) {
        if (await logReminder(conn, 'follow_up', fu.FOLLOWUP_ID, 'followup_due_today')) {
          await notifyUser(
            conn,
            fu.TEACHER_ID,
            'counseling_followup_due_today',
            `Follow-up Due Today: "${fu.SUBJECT}" for ${fu.STUDENT_NAME} (${fu.STUDENT_CODE}) is due today.`,
            '/teacher/dashboard.html'
          );
          await notifyUser(
            conn,
            fu.STUDENT_ID,
            'counseling_followup_due_today',
            `Action Item Due Today: "${fu.SUBJECT}" assigned by ${fu.TEACHER_NAME} is due today.`,
            '/student/counseling.html'
          );
        }
      }
    } else if (dueDateStr < todayStr) {
      if (!(await hasReminder(conn, 'follow_up', fu.FOLLOWUP_ID, 'followup_overdue'))) {
        if (await logReminder(conn, 'follow_up', fu.FOLLOWUP_ID, 'followup_overdue')) {
          await notifyUser(
            conn,
            fu.TEACHER_ID,
            'counseling_followup_overdue',
            `Overdue Follow-up Alert: "${fu.SUBJECT}" for ${fu.STUDENT_NAME} (${fu.STUDENT_CODE}) is overdue!`,
            '/teacher/dashboard.html'
          );
          await notifyUser(
            conn,
            fu.STUDENT_ID,
            'counseling_followup_overdue',
            `Overdue Action Item Alert: "${fu.SUBJECT}" assigned by ${fu.TEACHER_NAME} is overdue.`,
            '/student/counseling.html'
          );
        }
      }
    }
  }
}

/**
 * Auto-Absent: for confirmed/active bookings whose room submission_deadline < NOW
 * and with NO submission, upsert attendance status to 'absent'.
 */
async function processAutoAbsent(conn) {
  const res = await conn.execute(
    `SELECT b.booking_id
       FROM bookings b
       JOIN slots s ON s.slot_id = b.slot_id
       JOIN rooms r ON r.room_id = s.room_id
  LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
      WHERE b.status IN ('confirmed', 'attended')
        AND r.submission_deadline IS NOT NULL
        AND r.submission_deadline < SYSTIMESTAMP
        AND ps.submission_id IS NULL`
  );
  for (const row of res.rows) {
    const bid = row.BOOKING_ID;
    try {
      const att = await conn.execute(`SELECT attendance_id FROM attendance WHERE booking_id = :id`, { id: bid });
      if (att.rows.length > 0) {
        await conn.execute(
          `UPDATE attendance SET status = 'absent', marked_at = SYSTIMESTAMP WHERE booking_id = :id`,
          { id: bid }
        );
      } else {
        await conn.execute(
          `UPDATE bookings SET status = 'no_show' WHERE booking_id = :id`,
          { id: bid }
        );
      }
    } catch (e) {
      console.error('[Auto-Absent]', e.message);
    }
  }
}

/**
 * Single scheduler execution tick with in-process overlap guard.
 * Each job is isolated in try/catch so one job failure never kills the scheduler.
 */
async function tick() {
  if (isRunning) return;
  isRunning = true;
  try {
    await withConnection(async (conn) => {
      try {
        await processWaitlistExpiries(conn);
      } catch (e) {
        console.error('[Scheduler: Waitlist]', e.message);
      }

      try {
        await processPresentationReminders(conn);
      } catch (e) {
        console.error('[Scheduler: Presentation Reminders]', e.message);
      }

      try {
        await processDeadlineWarnings(conn);
      } catch (e) {
        console.error('[Scheduler: Deadline Warnings]', e.message);
      }

      try {
        await processCounselingReminders(conn);
      } catch (e) {
        console.error('[Scheduler: Counselling Reminders]', e.message);
      }

      try {
        await processFollowUpNotifications(conn);
      } catch (e) {
        console.error('[Scheduler: Follow-up Alerts]', e.message);
      }

      try {
        await processAutoAbsent(conn);
      } catch (e) {
        console.error('[Scheduler: Auto-Absent]', e.message);
      }

      await conn.commit();
    });
  } catch (err) {
    console.error('[Scheduler Main Loop Error]:', err.message);
  } finally {
    isRunning = false;
  }
}

function startScheduler(intervalMs = 60000) {
  if (timer) return;
  console.log(`[Scheduler] Background daemon started (interval: ${intervalMs / 1000}s, timezone: Asia/Dhaka)`);
  // Fire initial check
  tick();
  timer = setInterval(tick, intervalMs);
}

function stopScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
    console.log('[Scheduler] Background daemon stopped.');
  }
}

module.exports = {
  startScheduler,
  stopScheduler,
  tick,
  hasReminder,
  logReminder,
  processAutoAbsent,
  processWaitlistExpiries,
  processPresentationReminders,
  processDeadlineWarnings,
  processCounselingReminders,
  processFollowUpNotifications,
  promoteNextWaitlistStudent,
  parseSlotDateTime,
  getDhakaNow,
};
