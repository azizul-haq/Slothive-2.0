const fs = require('fs');
const path = require('path');
const oracledb = require('oracledb');
const ExcelJS = require('exceljs');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireAuth, requireRole } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');
const { notifyUser } = require('../lib/notify');
const {
  validateVideoUrl,
  sanitizeForExcel,
} = require('../lib/fileValidation');
const {
  saveUploadedFile,
  getFilePath,
  deleteStoredFile,
} = require('../lib/submissionStorage');
const { bookingToken } = require('../lib/token');
const {
  getNow,
  isDeadlinePassed,
  isPresentationStarted,
  isSlotEnded,
  getRemainingMs,
  formatRemainingTime,
  deriveStatus,
  mapPresentationTab,
} = require('../lib/deadline');
const { getSetting } = require('../lib/settings');

// Helper to format ISO/Timestamp to standard readable display
function fmtTimestamp(ts) {
  if (!ts) return '';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (isNaN(d.getTime())) return String(ts);
  return d.toISOString().replace('T', ' ').substring(0, 19);
}

// Detect video platform from a URL host
function detectVideoPlatform(urlStr) {
  if (!urlStr) return 'OTHER';
  let hostname;
  try {
    hostname = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return 'OTHER';
  }
  if (hostname === 'youtu.be' || hostname.endsWith('youtube.com')) return 'YOUTUBE';
  if (hostname === 'drive.google.com' || hostname.endsWith('.drive.google.com')) return 'GDRIVE';
  if (
    hostname === 'facebook.com' ||
    hostname === 'www.facebook.com' ||
    hostname === 'm.facebook.com' ||
    hostname === 'fb.watch' ||
    hostname.endsWith('.facebook.com')
  ) {
    return 'FACEBOOK';
  }
  if (
    hostname === 'onedrive.live.com' ||
    hostname.endsWith('.onedrive.live.com') ||
    hostname === '1drv.ms' ||
    hostname.endsWith('.1drv.ms')
  ) {
    return 'ONEDRIVE';
  }
  return 'OTHER';
}

// Validate video URL (http or https) and detect platform
function validateVideoLink(urlStr) {
  if (!urlStr || typeof urlStr !== 'string')
    return { valid: false, message: 'Video URL is required.', url: '', platform: 'OTHER' };
  const trimmed = urlStr.trim();
  if (!trimmed) return { valid: false, message: 'Video URL cannot be empty.', url: '', platform: 'OTHER' };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, message: 'Invalid URL format.', url: '', platform: 'OTHER' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, message: 'Video link must use HTTP or HTTPS protocol.', url: '', platform: 'OTHER' };
  }
  return { valid: true, url: trimmed, platform: detectVideoPlatform(trimmed) };
}

// -------------------------------------------------------------
// 1. GET /api/student/presentations
// Returns all presentations belonging to the logged-in student
// (individual bookings or group bookings where they are leader/member).
// Also lazily checks and generates 24-hour deadline reminders.
// -------------------------------------------------------------
router.get('/api/student/presentations', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;

  const result = await withConnection(async (conn) => {
    // 1. Get logged in student's student_code
    const stRow = await conn.execute(
      `SELECT student_code FROM students WHERE student_id = :id`,
      { id: req.user.id }
    );
    const myCode = stRow.rows[0]?.STUDENT_CODE;

    // 2. Fetch all bookings where student is leader or member
    const query = `
      SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.topic, b.token, b.status AS booking_status,
             r.room_id, r.room_number, r.session_date, r.submission_deadline,
             s.slot_id, s.start_time, s.end_time,
             c.course_id, c.course_name, c.course_code,
             tu.full_name AS teacher_name,
             lu.full_name AS leader_name,
              ps.submission_id, ps.is_draft, COALESCE(ps.video_url, ps.video_link) AS video_link, ps.video_platform, ps.submitted_at, ps.updated_at,
             ps.status AS sub_status, ps.revision_instructions, ps.marks, ps.marks_status,
             (SELECT MAX(rb.total_marks) FROM rubrics rb WHERE rb.course_id = c.course_id AND rb.is_active = 1) AS rubric_total_marks,
             att.status AS attendance_status, att.marked_at AS attendance_marked_at
        FROM bookings b
        JOIN slots s ON s.slot_id = b.slot_id
        JOIN rooms r ON r.room_id = s.room_id
        JOIN courses c ON c.course_id = r.course_id
        JOIN teachers t ON t.teacher_id = r.teacher_id
        JOIN users tu ON tu.user_id = t.teacher_id
        JOIN users lu ON lu.user_id = b.student_id
   LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
   LEFT JOIN attendance att ON att.booking_id = b.booking_id
       WHERE b.student_id = :myId
          OR (
            :myCode IS NOT NULL AND b.booking_id IN (
              SELECT bm.booking_id FROM booking_members bm WHERE bm.student_code = :myCode
            )
          )
       ORDER BY r.session_date DESC, s.start_time DESC
    `;

    const rows = await conn.execute(query, { myId: req.user.id, myCode: myCode || '' });

    // Group members lookup for group bookings
    const groupBookingIds = rows.rows.filter((r) => r.BOOKING_TYPE === 'group').map((r) => r.BOOKING_ID);
    const membersByBooking = {};
    if (groupBookingIds.length > 0) {
      const placeholders = groupBookingIds.map((_, i) => `:bid${i}`).join(',');
      const mBinds = {};
      groupBookingIds.forEach((id, i) => { mBinds[`bid${i}`] = id; });
      const memRes = await conn.execute(
        `SELECT booking_id, student_code, student_name FROM booking_members WHERE booking_id IN (${placeholders})`,
        mBinds
      );
      for (const m of memRes.rows) {
        (membersByBooking[m.BOOKING_ID] ||= []).push({ code: m.STUDENT_CODE, name: m.STUDENT_NAME });
      }
    }

    const presentations = [];
    const now = getNow();

    for (const r of rows.rows) {
      const deadline = r.SUBMISSION_DEADLINE;
      const isPassed = isDeadlinePassed(deadline);
      const isStarted = isPresentationStarted(r.SESSION_DATE, r.START_TIME);
      const remainingMs = getRemainingMs(deadline);
      const submissionStatus = deriveStatus(r, deadline);
      const isLeader = r.LEADER_USER_ID === req.user.id;

      // Lazy 24-hour reminder check if Not Submitted and within 24 hours
      if (
        submissionStatus === 'Not Submitted' &&
        remainingMs > 0 &&
        remainingMs <= 24 * 3600 * 1000 &&
        r.BOOKING_STATUS === 'confirmed'
      ) {
        try {
          const alreadyNotified = await conn.execute(
            `SELECT notification_id FROM notifications
              WHERE user_id = :userId AND type = 'deadline_reminder'
                AND message LIKE '%' || :token || '%'`,
            { userId: req.user.id, token: r.TOKEN }
          );
          if (alreadyNotified.rows.length === 0) {
            await notifyUser(
              conn,
              req.user.id,
              'deadline_reminder',
              `Reminder: Submission deadline for ${r.COURSE_NAME} (${r.TOKEN}) is closing soon (${formatRemainingTime(remainingMs)}).`
            );
            await conn.commit();
          }
        } catch {
          // non-critical
        }
      }

      presentations.push({
        bookingId: r.BOOKING_ID,
        bookingType: r.BOOKING_TYPE,
        topic: r.TOPIC,
        token: r.TOKEN,
        bookingStatus: r.BOOKING_STATUS,
        attendanceStatus: r.ATTENDANCE_STATUS || (r.BOOKING_STATUS === 'no_show' ? 'absent' : (r.BOOKING_STATUS === 'attended' ? 'present' : null)),
        attendanceMarkedAt: r.ATTENDANCE_MARKED_AT ? new Date(r.ATTENDANCE_MARKED_AT).toISOString() : null,
        roomId: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        sessionDate: fmtDate(r.SESSION_DATE),
        startTime: fmtTime(r.START_TIME),
        endTime: fmtTime(r.END_TIME),
        courseId: r.COURSE_ID,
        courseName: r.COURSE_NAME,
        courseCode: r.COURSE_CODE,
        teacherName: r.TEACHER_NAME,
        leaderName: r.LEADER_NAME,
        isLeader,
        groupMembers: membersByBooking[r.BOOKING_ID] || [],
        deadline: r.SUBMISSION_DEADLINE ? new Date(r.SUBMISSION_DEADLINE).toISOString() : null,
        isDeadlinePassed: isPassed,
        isPresentationStarted: isStarted,
        remainingMs,
        remainingFormatted: formatRemainingTime(remainingMs),
        submissionStatus,
        headerStatus: r.SUB_STATUS || (r.SUBMISSION_ID ? (r.IS_DRAFT === 1 ? 'not_submitted' : 'submitted') : 'not_submitted'),
        revisionInstructions: r.REVISION_INSTRUCTIONS || null,
        mappedTab: mapPresentationTab({
          bookingStatus: r.BOOKING_STATUS,
          sessionDate: r.SESSION_DATE,
          endTime: r.END_TIME,
          submissionStatus: r.SUB_STATUS || submissionStatus,
          deadline,
        }),
        submissionId: r.SUBMISSION_ID || null,
        isDraft: r.IS_DRAFT === 1,
        videoLink: r.VIDEO_LINK || '',
        videoPlatform: r.VIDEO_PLATFORM || '',
        marks: r.MARKS !== null && r.MARKS !== undefined ? Number(r.MARKS) : null,
        marksStatus: r.MARKS_STATUS || null,
        totalMarks: r.RUBRIC_TOTAL_MARKS !== null && r.RUBRIC_TOTAL_MARKS !== undefined ? Number(r.RUBRIC_TOTAL_MARKS) : 100,
        submittedAt: fmtTimestamp(r.SUBMITTED_AT),
        updatedAt: fmtTimestamp(r.UPDATED_AT),
      });
    }

    return presentations;
  });

  // Calculate summary counts
  const summary = {
    total: result.length,
    upcoming: result.filter((p) => p.bookingStatus === 'confirmed' && !p.isPresentationStarted).length,
    submitted: result.filter((p) => p.submissionStatus === 'Submitted').length,
    notSubmitted: result.filter((p) => p.submissionStatus === 'Not Submitted').length,
    completed: result.filter((p) => p.bookingStatus === 'completed' || p.submissionStatus === 'Submitted').length,
    missed: result.filter((p) => p.submissionStatus === 'Missed').length,
  };

  sendJson(res, 200, { summary, presentations: result });
}, 'Failed to load presentations.'));

// -------------------------------------------------------------
// 2. GET /api/submissions/booking/:bookingId
// Read-only info + existing submission for modal/page
// -------------------------------------------------------------
router.get('/api/submissions/booking/:bookingId', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;

  const data = await withConnection(async (conn) => {
    // 1. Fetch booking info
    const bResult = await conn.execute(
      `SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.topic, b.token, b.status AS booking_status,
              r.room_id, r.room_number, r.session_date, r.submission_deadline, r.teacher_id,
              s.slot_id, s.start_time, s.end_time,
              c.course_id, c.course_name, c.course_code,
              tu.full_name AS teacher_name,
              lu.full_name AS leader_name,
              st.student_code AS leader_student_code
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN teachers t ON t.teacher_id = r.teacher_id
         JOIN users tu ON tu.user_id = t.teacher_id
         JOIN users lu ON lu.user_id = b.student_id
         JOIN students st ON st.student_id = b.student_id
        WHERE b.booking_id = :id`,
      { id: req.params.bookingId }
    );
    if (bResult.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = bResult.rows[0];

    // Group members
    const membersRes = await conn.execute(
      `SELECT student_code, student_name FROM booking_members WHERE booking_id = :id ORDER BY student_code`,
      { id: req.params.bookingId }
    );
    const members = membersRes.rows.map((m) => ({ code: m.STUDENT_CODE, name: m.STUDENT_NAME }));

    // Authorization check:
    // If student: must be leader OR in group members
    let isLeader = false;
    let isMember = false;
    if (req.user.role === 'student') {
      const myStudent = await conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: req.user.id });
      const myCode = myStudent.rows[0]?.STUDENT_CODE;
      isLeader = b.LEADER_USER_ID === req.user.id;
      isMember = members.some((m) => m.code === myCode);
      if (!isLeader && !isMember) {
        throw httpError(403, 'Forbidden. You are not part of this presentation booking.');
      }
    } else if (req.user.role === 'teacher') {
      if (b.TEACHER_ID !== req.user.id) {
        throw httpError(403, 'Forbidden. You are not the teacher for this room.');
      }
    } // admin is allowed

    // 2. Fetch submission if exists
    const subResult = await conn.execute(
      `SELECT ps.submission_id, ps.booking_id, ps.submitted_by, COALESCE(ps.video_url, ps.video_link) AS video_link, ps.video_platform, ps.notes, ps.is_draft,
              ps.status, ps.revision_instructions, ps.feedback_strengths, ps.feedback_weaknesses,
              ps.feedback_improvements, ps.feedback_corrections, ps.feedback_comments,
              ps.submitted_at, ps.updated_at
         FROM presentation_submissions ps
        WHERE ps.booking_id = :id`,
      { id: req.params.bookingId }
    );

    let submission = null;
    let files = [];
    let versionCount = 0;

    const verCountRes = await conn.execute(
      `SELECT COUNT(*) AS c FROM submission_versions WHERE booking_id = :id`,
      { id: req.params.bookingId }
    );
    versionCount = Number(verCountRes.rows[0]?.C || 0);

    if (subResult.rows.length > 0) {
      const sub = subResult.rows[0];
      const filesRes = await conn.execute(
        `SELECT file_id, original_name, file_size, mime_type, uploaded_at
           FROM submission_files
          WHERE submission_id = :subId
          ORDER BY file_id`,
        { subId: sub.SUBMISSION_ID }
      );
      files = filesRes.rows.map((f) => ({
        fileId: f.FILE_ID,
        name: f.ORIGINAL_NAME,
        size: f.FILE_SIZE,
        mimeType: f.MIME_TYPE,
        uploadedAt: fmtTimestamp(f.UPLOADED_AT),
      }));

      submission = {
        submissionId: sub.SUBMISSION_ID,
        videoLink: sub.VIDEO_LINK || '',
        videoPlatform: sub.VIDEO_PLATFORM || null,
        notes: sub.NOTES || '',
        isDraft: sub.IS_DRAFT === 1,
        status: sub.STATUS || (sub.IS_DRAFT === 1 ? 'not_submitted' : 'submitted'),
        revisionInstructions: sub.REVISION_INSTRUCTIONS || null,
        feedbackStrengths: sub.FEEDBACK_STRENGTHS || null,
        feedbackWeaknesses: sub.FEEDBACK_WEAKNESSES || null,
        feedbackImprovements: sub.FEEDBACK_IMPROVEMENTS || null,
        feedbackCorrections: sub.FEEDBACK_CORRECTIONS || null,
        feedbackComments: sub.FEEDBACK_COMMENTS || null,
        submittedAt: fmtTimestamp(sub.SUBMITTED_AT),
        updatedAt: fmtTimestamp(sub.UPDATED_AT),
        versionCount,
        files,
      };
    }

    const deadline = b.SUBMISSION_DEADLINE;
    const isPassed = isDeadlinePassed(deadline);
    const isStarted = isPresentationStarted(b.SESSION_DATE, b.START_TIME);
    const isEnded = isSlotEnded(b.SESSION_DATE, b.END_TIME);
    const remainingMs = getRemainingMs(deadline);
    const submissionStatus = deriveStatus(submission, deadline);
    const maxRevisions = getSetting('MAX_REVISIONS', 3);
    const allowLate = getSetting('ALLOW_LATE_SUBMISSIONS', 0) === 1;
    const isRevisionReq = submission && submission.status === 'revision_required';
    const canSubmitOrEdit = req.user.role === 'student' &&
      (isLeader || isMember) &&
      (!isPassed || isRevisionReq || allowLate) &&
      isEnded &&
      (versionCount < maxRevisions);

    return {
      booking: {
        id: b.BOOKING_ID,
        type: b.BOOKING_TYPE,
        topic: b.TOPIC,
        token: b.TOKEN,
        status: b.BOOKING_STATUS,
        roomId: b.ROOM_ID,
        roomNumber: b.ROOM_NUMBER,
        sessionDate: fmtDate(b.SESSION_DATE),
        startTime: fmtTime(b.START_TIME),
        endTime: fmtTime(b.END_TIME),
        courseId: b.COURSE_ID,
        courseName: b.COURSE_NAME,
        courseCode: b.COURSE_CODE,
        teacherName: b.TEACHER_NAME,
        leaderName: b.LEADER_NAME,
        leaderStudentCode: b.LEADER_STUDENT_CODE,
        groupMembers: members,
        deadline: deadline ? new Date(deadline).toISOString() : null,
      },
      submission,
      status: {
        submissionStatus,
        isDeadlinePassed: isPassed,
        isPresentationStarted: isStarted,
        isSlotEnded: isEnded,
        remainingMs,
        remainingFormatted: formatRemainingTime(remainingMs),
        canSubmitOrEdit,
        maxRevisions,
        versionCount,
        isLeader,
        isMember,
      },
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load presentation submission.'));

// -------------------------------------------------------------
// 3. POST /api/submissions
// Create new submission (or submit draft)
// -------------------------------------------------------------
router.post('/api/submissions', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;

  const { bookingId, roomId, isDraft, videoLink, videoUrl, video_url, notes, files } = await readJsonBody(req);
  if (!bookingId && !roomId) return sendError(res, 400, 'bookingId or roomId is required.');

  const fileList = Array.isArray(files) ? files : [];
  const rawVideo = videoUrl || video_url || videoLink;
  const cleanLink = typeof rawVideo === 'string' ? rawVideo.trim() : '';
  const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
  let videoPlatform = 'OTHER';

  // Validate video URL if provided (http or https) and detect platform
  if (cleanLink) {
    const vCheck = validateVideoLink(cleanLink);
    if (!vCheck.valid) return sendError(res, 400, vCheck.message);
    videoPlatform = vCheck.platform;
  }

  // If submitting (not draft), require at least one file or one video link
  if (!isDraft && fileList.length === 0 && !cleanLink) {
    return sendError(res, 400, 'At least one file or one video link is required to submit.');
  }

  if (fileList.length > 5) {
    return sendError(res, 400, 'You can upload a maximum of 5 files.');
  }

  const result = await withConnection(async (conn) => {
    // 1. Resolve booking id: direct VIDEO_ONLY room submission or existing bookingId
    let isVideoOnlyRoom = false;
    if (roomId && !bookingId) {
      const roomRes = await conn.execute(
        `SELECT r.room_id, r.room_number, r.session_date, r.start_time, r.end_time, r.submission_deadline,
                r.teacher_id, r.course_id, r.presentation_mode, c.course_name
           FROM rooms r
           JOIN courses c ON c.course_id = r.course_id
          WHERE r.room_id = :rid FOR UPDATE`,
        { rid: roomId }
      );
      if (roomRes.rows.length === 0) throw httpError(404, 'Room not found.');
      const room = roomRes.rows[0];
      if (room.PRESENTATION_MODE !== 'VIDEO_ONLY') {
        throw httpError(400, 'Direct room submission is only allowed for VIDEO_ONLY rooms.');
      }
      isVideoOnlyRoom = true;

      // Reuse an existing booking for this student in this room, else create one cleanly (no duplicates).
      const existingBooking = await conn.execute(
        `SELECT b.booking_id
           FROM bookings b
           JOIN slots s ON s.slot_id = b.slot_id
          WHERE s.room_id = :rid AND b.student_id = :sid`,
        { rid: roomId, sid: req.user.id }
      );
      if (existingBooking.rows.length > 0) {
        bookingId = existingBooking.rows[0].BOOKING_ID;
      } else {
        // Create a slot and a confirmed booking for this student (no pre-booked physical slot).
        const slotIns = await conn.execute(
          `INSERT INTO slots (slot_id, room_id, start_time, end_time, status)
           VALUES (seq_slots.NEXTVAL, :rid, :st, :en, 'booked')
           RETURNING slot_id INTO :outId`,
          {
            rid: roomId,
            st: room.START_TIME || '00:00',
            en: room.END_TIME || '23:59',
            outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          }
        );
        const slotId = slotIns.outBinds.outId[0];
        let token;
        let bookingInserted = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          token = `SH-${Array.from({ length: 4 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 36)]).join('')}`;
          try {
            const bookIns = await conn.execute(
              `INSERT INTO bookings (booking_id, slot_id, student_id, booking_type, topic, token, status)
               VALUES (seq_bookings.NEXTVAL, :slotId, :sid, 'individual', :topic, :token, 'confirmed')
               RETURNING booking_id INTO :outId`,
              {
                slotId,
                sid: req.user.id,
                topic: room.COURSE_NAME || 'Video Submission',
                token,
                outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
              }
            );
            bookingId = bookIns.outBinds.outId[0];
            bookingInserted = true;
            break;
          } catch (err) {
            if (err.errorNum === 1 && attempt < 4) continue;
            throw err;
          }
        }
        if (!bookingInserted) throw httpError(500, 'Could not create booking for video-only room.');
      }
    }

    // 2. Fetch booking info
    const forUpdate = isVideoOnlyRoom ? '' : 'FOR UPDATE';
    const bRes = await conn.execute(
      `SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.token, b.status AS booking_status,
              r.room_number, r.session_date, r.submission_deadline, r.teacher_id,
              s.start_time, s.end_time, c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.booking_id = :id ${forUpdate}`,
      { id: bookingId }
    );
    if (bRes.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = bRes.rows[0];

    // Any verified group member (or leader) may submit (Decision #4)
    const myStudent = await conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: req.user.id });
    const myCode = myStudent.rows[0]?.STUDENT_CODE;
    const isLeader = b.LEADER_USER_ID === req.user.id;
    let isMember = false;
    if (!isLeader && b.BOOKING_TYPE === 'group' && myCode) {
      const memCheck = await conn.execute(
        `SELECT student_code FROM booking_members WHERE booking_id = :id AND student_code = :code`,
        { id: bookingId, code: myCode }
      );
      isMember = memCheck.rows.length > 0;
    }
    if (!isLeader && !isMember) {
      throw httpError(403, 'Only the booking leader or verified group members can submit deliverables.');
    }

    if (b.BOOKING_STATUS === 'cancelled') {
      throw httpError(409, 'Cannot submit for a cancelled booking.');
    }

    // Presentation must have happened (slot ended) — skipped for VIDEO_ONLY rooms (no physical slot)
    if (!isVideoOnlyRoom && !isSlotEnded(b.SESSION_DATE, b.END_TIME)) {
      throw httpError(400, 'Submissions can only be made after the presentation slot has ended.');
    }

    // Deadline check — VIDEO_ONLY direct submissions are always accepted and marked PRESENT/LATE on submit
    if (!isVideoOnlyRoom) {
      const isPassed = isDeadlinePassed(b.SUBMISSION_DEADLINE);
      const allowLate = getSetting('ALLOW_LATE_SUBMISSIONS', 0) === 1;
      if (isPassed && !allowLate) {
        throw httpError(403, 'The submission deadline has passed. Submissions are now locked.');
      }
    }

    // Check if submission already exists
    const existing = await conn.execute(
      `SELECT submission_id, submitted_at, status FROM presentation_submissions WHERE booking_id = :id`,
      { id: bookingId }
    );

    let submissionId;
    const isDraftFlag = isDraft ? 1 : 0;
    const headerStatus = isDraftFlag ? 'not_submitted' : 'submitted';
    const now = new Date();

    if (existing.rows.length > 0) {
      // Update existing
      submissionId = existing.rows[0].SUBMISSION_ID;
      const initialSubmittedAt = existing.rows[0].SUBMITTED_AT;
      const targetSubmittedAt = initialSubmittedAt || (!isDraftFlag ? now : null);

      await conn.execute(
        `UPDATE presentation_submissions
            SET video_link = :vLink, video_url = :vUrl, video_platform = :vPlatform, notes = :notes, is_draft = :draft,
                status = :st, submitted_at = :subAt, updated_at = :upAt
          WHERE submission_id = :subId`,
        {
          vLink: cleanLink || null,
          vUrl: cleanLink || null,
          vPlatform: cleanLink ? videoPlatform : null,
          notes: cleanNotes || null,
          draft: isDraftFlag,
          st: headerStatus,
          subAt: targetSubmittedAt,
          upAt: now,
          subId: submissionId,
        }
      );
    } else {
      // Create new
      const targetSubmittedAt = !isDraftFlag ? now : null;
      const insert = await conn.execute(
        `INSERT INTO presentation_submissions (booking_id, submitted_by, video_link, video_url, video_platform, notes, is_draft, status, submitted_at, updated_at)
         VALUES (:bid, :userId, :vLink, :vUrl, :vPlatform, :notes, :draft, :st, :subAt, :upAt)
         RETURNING submission_id INTO :outId`,
        {
          bid: bookingId,
          userId: req.user.id,
          vLink: cleanLink || null,
          vUrl: cleanLink || null,
          vPlatform: cleanLink ? videoPlatform : null,
          notes: cleanNotes || null,
          draft: isDraftFlag,
          st: headerStatus,
          subAt: targetSubmittedAt,
          upAt: now,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      submissionId = insert.outBinds.outId[0];
    }

    // 100% Automatic Attendance on Submit:
    // submitted_at (now) <= submission_deadline -> PRESENT; otherwise -> LATE (overrides ABSENT if already marked)
    if (!isDraftFlag) {
      const submitNow = new Date();
      const deadline = b.SUBMISSION_DEADLINE ? new Date(b.SUBMISSION_DEADLINE) : null;
      const isAttLate = deadline ? submitNow.getTime() > deadline.getTime() : false;
      const attStatus = isAttLate ? 'late' : 'present';

      const attExisting = await conn.execute(
        `SELECT attendance_id FROM attendance WHERE booking_id = :id`,
        { id: bookingId }
      );
      if (attExisting.rows.length > 0) {
        await conn.execute(
          `UPDATE attendance SET status = :st, marked_by = :mb, marked_at = SYSTIMESTAMP WHERE booking_id = :id`,
          { st: attStatus, mb: req.user.id, id: bookingId }
        );
      } else {
        await conn.execute(
          `INSERT INTO attendance (booking_id, status, marked_by, marked_at) VALUES (:id, :st, :mb, SYSTIMESTAMP)`,
          { id: bookingId, st: attStatus, mb: req.user.id }
        );
      }
      await conn.execute(`UPDATE bookings SET status = 'attended' WHERE booking_id = :id`, { id: bookingId });
    }

    // Process file uploads
    const savedFiles = [];
    for (const f of fileList) {
      const saved = saveUploadedFile(f);
      const fInsert = await conn.execute(
        `INSERT INTO submission_files (submission_id, original_name, stored_name, file_size, mime_type)
         VALUES (:subId, :origName, :storedName, :fSize, :mime)
         RETURNING file_id INTO :fOutId`,
        {
          subId: submissionId,
          origName: saved.originalName,
          storedName: saved.storedName,
          fSize: saved.fileSize,
          mime: saved.mimeType,
          fOutId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      savedFiles.push({ fileId: fInsert.outBinds.fOutId[0], name: saved.originalName, size: saved.fileSize, storedName: saved.storedName, mimeType: saved.mimeType });
    }

    // Record immutable version in submission_versions (Decision #4, M-10)
    const maxVerRes = await conn.execute(
      `SELECT NVL(MAX(version_number), 0) AS max_v FROM submission_versions WHERE booking_id = :bid`,
      { bid: bookingId }
    );
    const nextVer = Number(maxVerRes.rows[0].MAX_V) + 1;
    const isLate = isDeadlinePassed(b.SUBMISSION_DEADLINE) ? 1 : 0;

    const verIns = await conn.execute(
      `INSERT INTO submission_versions (
         booking_id, submission_id, version_number, version_no, submitted_by, video_link, notes, is_draft, is_late, submitted_at
       ) VALUES (
         :bid, :sid, :vnum, :vnum, :userId, :vlink, :notes, :isDraft, :isLate, SYSTIMESTAMP
       ) RETURNING version_id INTO :outId`,
      {
        bid: bookingId,
        sid: submissionId,
        vnum: nextVer,
        userId: req.user.id,
        vlink: cleanLink || null,
        notes: cleanNotes || null,
        isDraft: isDraftFlag,
        isLate,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const newVersionId = verIns.outBinds.outId[0];

    for (const sf of savedFiles) {
      await conn.execute(
        `INSERT INTO submission_version_files (
           version_id, original_filename, stored_filename, file_path, file_size_bytes, mime_type
         ) VALUES (
           :verId, :orig, :stored, :fpath, :fsize, :mime
         )`,
        {
          verId: newVersionId,
          orig: sf.name,
          stored: sf.storedName,
          fpath: sf.storedName,
          fsize: sf.size,
          mime: sf.mimeType,
        }
      );
    }

    // Notifications (only if actually submitted, not draft)
    if (!isDraftFlag) {
      // Notify student
      await notifyUser(
        conn,
        req.user.id,
        'submission_received',
        `Presentation submitted successfully for ${b.COURSE_NAME} (Token: ${b.TOKEN}).`
      );

      // If group booking, notify all members
      if (b.BOOKING_TYPE === 'group') {
        const mems = await conn.execute(
          `SELECT s.student_id FROM booking_members bm
             JOIN students s ON s.student_code = bm.student_code
            WHERE bm.booking_id = :bid AND s.student_id != :leaderId`,
          { bid: bookingId, leaderId: req.user.id }
        );
        for (const m of mems.rows) {
          await notifyUser(
            conn,
            m.STUDENT_ID,
            'submission_received',
            `Your group presentation for ${b.COURSE_NAME} (Token: ${b.TOKEN}) has been submitted.`
          );
        }
      }

      // Notify teacher
      await notifyUser(
        conn,
        b.TEACHER_ID,
        'submission_received',
        `New submission received for ${b.COURSE_NAME} (${b.TOKEN}).`
      );
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: isDraftFlag ? 'Submission Draft Saved' : 'Presentation Submitted',
      action: `${isDraftFlag ? 'Saved draft for' : 'Submitted'} presentation (${b.TOKEN}) — ${b.COURSE_NAME}`,
      entityType: 'submission',
      entityId: submissionId,
    });

    await conn.commit();
    return { submissionId, isDraft: Boolean(isDraftFlag), fileCount: savedFiles.length };
  });

  sendJson(res, 201, result);
}, 'Failed to submit presentation.'));

// -------------------------------------------------------------
// 4. PUT /api/submissions/:id
// Edit / Resubmit presentation (before deadline only)
// -------------------------------------------------------------
router.put('/api/submissions/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;

  const submissionId = req.params.id;
  const { isDraft, videoLink, videoUrl, video_url, notes, files, keepFileIds } = await readJsonBody(req);

  const rawVideo = videoUrl || video_url || videoLink;
  const cleanLink = typeof rawVideo === 'string' ? rawVideo.trim() : '';
  const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
  const newFiles = Array.isArray(files) ? files : [];
  const keepIds = Array.isArray(keepFileIds) ? keepFileIds.map(Number) : [];
  let videoPlatform = 'OTHER';

  if (cleanLink) {
    const vCheck = validateVideoLink(cleanLink);
    if (!vCheck.valid) return sendError(res, 400, vCheck.message);
    videoPlatform = vCheck.platform;
  }

  const result = await withConnection(async (conn) => {
    // 1. Fetch submission and booking details
    const subRes = await conn.execute(
      `SELECT ps.submission_id, ps.booking_id, ps.submitted_by, ps.is_draft, ps.submitted_at, ps.status,
              b.student_id AS leader_user_id, b.booking_type, b.token, b.status AS booking_status,
              r.room_number, r.session_date, r.submission_deadline, r.teacher_id,
              s.start_time, s.end_time, c.course_name
         FROM presentation_submissions ps
         JOIN bookings b ON b.booking_id = ps.booking_id
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE ps.submission_id = :id FOR UPDATE`,
      { id: submissionId }
    );
    if (subRes.rows.length === 0) throw httpError(404, 'Submission not found.');
    const s = subRes.rows[0];

    // Any verified group member (or leader) may edit/resubmit (Decision #4)
    const myStudent = await conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: req.user.id });
    const myCode = myStudent.rows[0]?.STUDENT_CODE;
    const isLeader = s.LEADER_USER_ID === req.user.id;
    let isMember = false;
    if (!isLeader && s.BOOKING_TYPE === 'group' && myCode) {
      const memCheck = await conn.execute(
        `SELECT student_code FROM booking_members WHERE booking_id = :id AND student_code = :code`,
        { id: s.BOOKING_ID, code: myCode }
      );
      isMember = memCheck.rows.length > 0;
    }
    if (!isLeader && !isMember) {
      throw httpError(403, 'Only the booking leader or verified group members can edit the presentation.');
    }

    // Presentation must have happened (slot ended)
    if (!isSlotEnded(s.SESSION_DATE, s.END_TIME)) {
      throw httpError(400, 'Submissions can only be made after the presentation slot has ended.');
    }

    // Check MAX_REVISIONS limit
    const maxRevisions = getSetting('MAX_REVISIONS', 3);
    const verCountRes = await conn.execute(
      `SELECT COUNT(*) AS c FROM submission_versions WHERE booking_id = :bid`,
      { bid: s.BOOKING_ID }
    );
    const currentVerCount = Number(verCountRes.rows[0]?.C || 0);
    if (currentVerCount >= maxRevisions) {
      throw httpError(400, `Maximum allowed revisions (${maxRevisions}) reached.`);
    }

    // Deadline check (allow resubmit if revision_required or late submissions allowed)
    const isPassed = isDeadlinePassed(s.SUBMISSION_DEADLINE);
    const allowLate = getSetting('ALLOW_LATE_SUBMISSIONS', 0) === 1;
    const isRevisionRequired = s.STATUS === 'revision_required';
    if (isPassed && !isRevisionRequired && !allowLate) {
      throw httpError(403, 'The submission deadline has passed. Edits are locked.');
    }

    // Existing files
    const existingFilesRes = await conn.execute(
      `SELECT file_id, stored_name FROM submission_files WHERE submission_id = :id`,
      { id: submissionId }
    );

    // Remove files from active list that user didn't keep (NEVER delete physical stored files from disk, preserving historical version snapshots)
    const filesToDelete = existingFilesRes.rows.filter((f) => !keepIds.includes(f.FILE_ID));
    for (const f of filesToDelete) {
      await conn.execute(`DELETE FROM submission_files WHERE file_id = :fid`, { fid: f.FILE_ID });
    }

    const remainingCount = existingFilesRes.rows.length - filesToDelete.length;
    if (remainingCount + newFiles.length > 5) {
      throw httpError(400, 'Total files cannot exceed 5.');
    }

    // If submitting (not draft), require at least 1 file or 1 video link
    const isDraftFlag = isDraft ? 1 : 0;
    if (!isDraftFlag && remainingCount + newFiles.length === 0 && !cleanLink) {
      throw httpError(400, 'At least one file or one video link is required to submit.');
    }

    // Save new files
    for (const f of newFiles) {
      const saved = saveUploadedFile(f);
      await conn.execute(
        `INSERT INTO submission_files (submission_id, original_name, stored_name, file_size, mime_type)
         VALUES (:subId, :origName, :storedName, :fSize, :mime)`,
        {
          subId: submissionId,
          origName: saved.originalName,
          storedName: saved.storedName,
          fSize: saved.fileSize,
          mime: saved.mimeType,
        }
      );
    }

    const now = new Date();
    // Preserve initial submitted_at, only set if it was never set before!
    const targetSubmittedAt = s.SUBMITTED_AT || (!isDraftFlag ? now : null);
    const newHeaderStatus = isDraftFlag
      ? 'not_submitted'
      : (isRevisionRequired ? 'resubmitted' : (s.STATUS === 'submitted' || !s.STATUS ? 'submitted' : s.STATUS));

    await conn.execute(
      `UPDATE presentation_submissions
          SET video_link = :vLink, video_url = :vUrl, video_platform = :vPlatform, notes = :notes, is_draft = :draft,
              status = :st, submitted_at = :subAt, updated_at = :upAt
        WHERE submission_id = :id`,
      {
        vLink: cleanLink || null,
        vUrl: cleanLink || null,
        vPlatform: cleanLink ? videoPlatform : null,
        notes: cleanNotes || null,
        draft: isDraftFlag,
        st: newHeaderStatus,
        subAt: targetSubmittedAt,
        upAt: now,
        id: submissionId,
      }
    );

    // 100% Automatic Attendance on Submit (resubmit): PRESENT if on/before deadline, else LATE (overrides ABSENT)
    if (!isDraftFlag) {
      const submitNow = new Date();
      const deadline = s.SUBMISSION_DEADLINE ? new Date(s.SUBMISSION_DEADLINE) : null;
      const isAttLate = deadline ? submitNow.getTime() > deadline.getTime() : false;
      const attStatus = isAttLate ? 'late' : 'present';

      const attExisting = await conn.execute(
        `SELECT attendance_id FROM attendance WHERE booking_id = :id`,
        { id: s.BOOKING_ID }
      );
      if (attExisting.rows.length > 0) {
        await conn.execute(
          `UPDATE attendance SET status = :st, marked_by = :mb, marked_at = SYSTIMESTAMP WHERE booking_id = :id`,
          { st: attStatus, mb: req.user.id, id: s.BOOKING_ID }
        );
      } else {
        await conn.execute(
          `INSERT INTO attendance (booking_id, status, marked_by, marked_at) VALUES (:id, :st, :mb, SYSTIMESTAMP)`,
          { id: s.BOOKING_ID, st: attStatus, mb: req.user.id }
        );
      }
      await conn.execute(`UPDATE bookings SET status = 'attended' WHERE booking_id = :id`, { id: s.BOOKING_ID });
    }

    // Record immutable version in submission_versions (Decision #4, M-10)
    const maxVerRes = await conn.execute(
      `SELECT NVL(MAX(version_number), 0) AS max_v FROM submission_versions WHERE booking_id = :bid`,
      { bid: s.BOOKING_ID }
    );
    const nextVer = Number(maxVerRes.rows[0].MAX_V) + 1;
    const isLate = isPassed ? 1 : 0;

    const verIns = await conn.execute(
      `INSERT INTO submission_versions (
         booking_id, submission_id, version_number, version_no, submitted_by, video_link, notes, is_draft, is_late, submitted_at
       ) VALUES (
         :bid, :sid, :vnum, :vnum, :userId, :vlink, :notes, :isDraft, :isLate, SYSTIMESTAMP
       ) RETURNING version_id INTO :outId`,
      {
        bid: s.BOOKING_ID,
        sid: submissionId,
        vnum: nextVer,
        userId: req.user.id,
        vlink: cleanLink || null,
        notes: cleanNotes || null,
        isDraft: isDraftFlag,
        isLate,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const newVersionId = verIns.outBinds.outId[0];

    const currentFilesRes = await conn.execute(
      `SELECT original_name, stored_name, file_size, mime_type FROM submission_files WHERE submission_id = :id`,
      { id: submissionId }
    );
    for (const cf of currentFilesRes.rows) {
      await conn.execute(
        `INSERT INTO submission_version_files (
           version_id, original_filename, stored_filename, file_path, file_size_bytes, mime_type
         ) VALUES (
           :verId, :orig, :stored, :fpath, :fsize, :mime
         )`,
        {
          verId: newVersionId,
          orig: cf.ORIGINAL_NAME,
          stored: cf.STORED_NAME,
          fpath: cf.STORED_NAME,
          fsize: cf.FILE_SIZE,
          mime: cf.MIME_TYPE,
        }
      );
    }

    // If transitioned to submitted (or resubmitted)
    if (!isDraftFlag) {
      await notifyUser(
        conn,
        req.user.id,
        'submission_received',
        `Presentation update received for ${s.COURSE_NAME} (Token: ${s.TOKEN}).`
      );

      if (s.BOOKING_TYPE === 'group') {
        const mems = await conn.execute(
          `SELECT st.student_id FROM booking_members bm
             JOIN students st ON st.student_code = bm.student_code
            WHERE bm.booking_id = :bid AND st.student_id != :leaderId`,
          { bid: s.BOOKING_ID, leaderId: req.user.id }
        );
        for (const m of mems.rows) {
          await notifyUser(
            conn,
            m.STUDENT_ID,
            'submission_received',
            `Your group presentation for ${s.COURSE_NAME} (Token: ${s.TOKEN}) was updated.`
          );
        }
      }
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: isDraftFlag ? 'Submission Draft Updated' : 'Presentation Resubmitted',
      action: `${isDraftFlag ? 'Updated draft for' : 'Resubmitted'} presentation (${s.TOKEN}) — ${s.COURSE_NAME}`,
      entityType: 'submission',
      entityId: submissionId,
    });

    await conn.commit();
    return { submissionId, isDraft: Boolean(isDraftFlag) };
  });

  sendJson(res, 200, result);
}, 'Failed to update presentation submission.'));

// -------------------------------------------------------------
// POST /api/submissions/:id/request-revision
// Teacher requests revision with instructions and structured feedback
// -------------------------------------------------------------
router.post('/api/submissions/:id/request-revision', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const submissionId = Number(req.params.id);
  const { instructions, strengths, weaknesses, improvements, corrections, comments } = await readJsonBody(req);

  const cleanInstructions = typeof instructions === 'string' ? instructions.trim() : '';
  if (!cleanInstructions) {
    return sendError(res, 400, 'Revision instructions are required.');
  }

  const result = await withConnection(async (conn) => {
    const sRes = await conn.execute(
      `SELECT ps.submission_id, ps.booking_id, ps.status, b.student_id AS leader_user_id,
              b.booking_type, b.token, r.teacher_id, c.course_name
         FROM presentation_submissions ps
         JOIN bookings b ON b.booking_id = ps.booking_id
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE ps.submission_id = :id FOR UPDATE`,
      { id: submissionId }
    );
    if (sRes.rows.length === 0) throw httpError(404, 'Submission not found.');
    const s = sRes.rows[0];

    if (req.user.role === 'teacher' && s.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Forbidden. You are not the teacher for this presentation.');
    }

    await conn.execute(
      `UPDATE presentation_submissions
          SET status = 'revision_required',
              revision_instructions = :inst,
              feedback_strengths = :str,
              feedback_weaknesses = :weak,
              feedback_improvements = :imp,
              feedback_corrections = :corr,
              feedback_comments = :comm,
              updated_at = SYSTIMESTAMP
        WHERE submission_id = :id`,
      {
        id: submissionId,
        inst: cleanInstructions,
        str: strengths ? String(strengths).trim() : null,
        weak: weaknesses ? String(weaknesses).trim() : null,
        imp: improvements ? String(improvements).trim() : null,
        corr: corrections ? String(corrections).trim() : null,
        comm: comments ? String(comments).trim() : null,
      }
    );

    // Notify student leader and group members
    await notifyUser(
      conn,
      s.LEADER_USER_ID,
      'submission_revision_required',
      `Revision requested for ${s.COURSE_NAME} (${s.TOKEN}): ${cleanInstructions.substring(0, 100)}`
    );

    if (s.BOOKING_TYPE === 'group') {
      const mems = await conn.execute(
        `SELECT st.student_id FROM booking_members bm
           JOIN students st ON st.student_code = bm.student_code
          WHERE bm.booking_id = :bid AND st.student_id != :leaderId`,
        { bid: s.BOOKING_ID, leaderId: s.LEADER_USER_ID }
      );
      for (const m of mems.rows) {
        await notifyUser(
          conn,
          m.STUDENT_ID,
          'submission_revision_required',
          `Revision requested for group presentation in ${s.COURSE_NAME} (${s.TOKEN}).`
        );
      }
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Submission Revision Requested',
      action: `Requested revision with instructions for presentation ${s.TOKEN}`,
      entityType: 'submission',
      entityId: submissionId,
    });

    await conn.commit();
    return { submissionId, status: 'revision_required', revisionInstructions: cleanInstructions };
  });

  sendJson(res, 200, result);
}, 'Failed to request revision.'));

// -------------------------------------------------------------
// PATCH /api/submissions/:id/status
// Teacher updates review lifecycle status (under_review, reviewed, completed)
// -------------------------------------------------------------
router.patch('/api/submissions/:id/status', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const submissionId = Number(req.params.id);
  const { status, strengths, weaknesses, improvements, corrections, comments } = await readJsonBody(req);

  const allowedStatuses = ['under_review', 'reviewed', 'completed'];
  if (!status || !allowedStatuses.includes(status)) {
    return sendError(res, 400, `Invalid status. Must be one of: ${allowedStatuses.join(', ')}.`);
  }

  const result = await withConnection(async (conn) => {
    const sRes = await conn.execute(
      `SELECT ps.submission_id, ps.booking_id, ps.status, b.student_id AS leader_user_id,
              b.booking_type, b.token, r.teacher_id, c.course_name
         FROM presentation_submissions ps
         JOIN bookings b ON b.booking_id = ps.booking_id
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE ps.submission_id = :id FOR UPDATE`,
      { id: submissionId }
    );
    if (sRes.rows.length === 0) throw httpError(404, 'Submission not found.');
    const s = sRes.rows[0];

    if (req.user.role === 'teacher' && s.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Forbidden. You are not the teacher for this presentation.');
    }

    await conn.execute(
      `UPDATE presentation_submissions
          SET status = :st,
              feedback_strengths = COALESCE(:str, feedback_strengths),
              feedback_weaknesses = COALESCE(:weak, feedback_weaknesses),
              feedback_improvements = COALESCE(:imp, feedback_improvements),
              feedback_corrections = COALESCE(:corr, feedback_corrections),
              feedback_comments = COALESCE(:comm, feedback_comments),
              updated_at = SYSTIMESTAMP
        WHERE submission_id = :id`,
      {
        id: submissionId,
        st: status,
        str: strengths ? String(strengths).trim() : null,
        weak: weaknesses ? String(weaknesses).trim() : null,
        imp: improvements ? String(improvements).trim() : null,
        corr: corrections ? String(corrections).trim() : null,
        comm: comments ? String(comments).trim() : null,
      }
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Submission Status Updated',
      action: `Marked submission #${submissionId} as ${status} for presentation ${s.TOKEN}`,
      entityType: 'submission',
      entityId: submissionId,
    });

    await conn.commit();
    return { submissionId, status };
  });

  sendJson(res, 200, result);
}, 'Failed to update submission status.'));

// -------------------------------------------------------------
// 5. GET /api/submissions/files/:fileId/download & /versions/files/:fileId/download
// Stream file with strict authorization
// -------------------------------------------------------------
const handleDownloadFile = handle(async (req, res) => {
  if (!requireAuth(req, res)) return;

  const isVersionUrl = req.url && req.url.includes('/versions/');

  const fileInfo = await withConnection(async (conn) => {
    let file = null;

    if (isVersionUrl) {
      const vfRes = await conn.execute(
        `SELECT svf.file_id, svf.original_filename AS original_name, svf.stored_filename AS stored_name,
                svf.file_size_bytes AS file_size, svf.mime_type,
                sv.booking_id, b.student_id AS leader_user_id, r.teacher_id, b.booking_type
           FROM submission_version_files svf
           JOIN submission_versions sv ON sv.version_id = svf.version_id
           JOIN bookings b ON b.booking_id = sv.booking_id
           JOIN slots s ON s.slot_id = b.slot_id
           JOIN rooms r ON r.room_id = s.room_id
          WHERE svf.file_id = :id`,
        { id: req.params.fileId }
      );
      if (vfRes.rows.length > 0) {
        file = vfRes.rows[0];
      }
    }

    if (!file) {
      const fRes = await conn.execute(
        `SELECT sf.file_id, sf.original_name, sf.stored_name, sf.file_size, sf.mime_type,
                ps.booking_id, b.student_id AS leader_user_id, r.teacher_id, b.booking_type
           FROM submission_files sf
           JOIN presentation_submissions ps ON ps.submission_id = sf.submission_id
           JOIN bookings b ON b.booking_id = ps.booking_id
           JOIN slots s ON s.slot_id = b.slot_id
           JOIN rooms r ON r.room_id = s.room_id
          WHERE sf.file_id = :id`,
        { id: req.params.fileId }
      );
      file = fRes.rows[0];
    }

    // Fallback: check historical submission_version_files if not already checked
    if (!file && !isVersionUrl) {
      const vfRes = await conn.execute(
        `SELECT svf.file_id, svf.original_filename AS original_name, svf.stored_filename AS stored_name,
                svf.file_size_bytes AS file_size, svf.mime_type,
                sv.booking_id, b.student_id AS leader_user_id, r.teacher_id, b.booking_type
           FROM submission_version_files svf
           JOIN submission_versions sv ON sv.version_id = svf.version_id
           JOIN bookings b ON b.booking_id = sv.booking_id
           JOIN slots s ON s.slot_id = b.slot_id
           JOIN rooms r ON r.room_id = s.room_id
          WHERE svf.file_id = :id`,
        { id: req.params.fileId }
      );
      if (vfRes.rows.length === 0) throw httpError(404, 'File not found.');
      file = vfRes.rows[0];
    }

    if (!file) throw httpError(404, 'File not found.');

    // Authorization
    if (req.user.role === 'student') {
      const isLeader = file.LEADER_USER_ID === req.user.id;
      let isMember = false;
      if (!isLeader) {
        const myStudent = await conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: req.user.id });
        const myCode = myStudent.rows[0]?.STUDENT_CODE;
        if (myCode) {
          const memCheck = await conn.execute(
            `SELECT student_code FROM booking_members WHERE booking_id = :bid AND student_code = :code`,
            { bid: file.BOOKING_ID, code: myCode }
          );
          isMember = memCheck.rows.length > 0;
        }
      }
      if (!isLeader && !isMember) throw httpError(403, 'Forbidden.');
    } else if (req.user.role === 'teacher') {
      if (file.TEACHER_ID !== req.user.id) throw httpError(403, 'Forbidden.');
    } // admin allowed

    return {
      storedName: file.STORED_NAME,
      originalName: file.ORIGINAL_NAME,
      fileSize: file.FILE_SIZE,
      mimeType: file.MIME_TYPE,
    };
  });

  const fullPath = getFilePath(fileInfo.storedName);
  if (!fs.existsSync(fullPath)) {
    return sendError(res, 404, 'File not found on storage.');
  }

  // Safe header filename
  const safeFilename = encodeURIComponent(fileInfo.originalName);
  res.writeHead(200, {
    'Content-Type': fileInfo.mimeType || 'application/octet-stream',
    'Content-Length': fileInfo.fileSize,
    'Content-Disposition': `attachment; filename="${fileInfo.originalName.replace(/"/g, '')}"; filename*=UTF-8''${safeFilename}`,
    'X-Content-Type-Options': 'nosniff',
  });

  const readStream = fs.createReadStream(fullPath);
  readStream.pipe(res);
}, 'Failed to download file.');

router.get('/api/submissions/files/:fileId/download', handleDownloadFile);
router.get('/api/submissions/versions/files/:fileId/download', handleDownloadFile);

// -------------------------------------------------------------
// 6. GET /api/teacher/course-submissions
// Course-wise submission summary for teacher
// -------------------------------------------------------------
router.get('/api/teacher/course-submissions', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const courses = await withConnection(async (conn) => {
    // 1. Get courses taught by or assigned to this teacher
    let coursesSql = `
      SELECT DISTINCT c.course_id, c.course_name, c.course_code, c.department
        FROM courses c
        JOIN rooms r ON r.course_id = c.course_id
       WHERE c.is_deleted = 0
    `;
    const binds = {};
    if (req.user.role === 'teacher') {
      coursesSql += ` AND r.teacher_id = :tId`;
      binds.tId = req.user.id;
    }
    coursesSql += ` ORDER BY c.course_code`;

    const coursesRes = await conn.execute(coursesSql, binds);
    if (coursesRes.rows.length === 0) return [];

    const summaries = [];

    for (const c of coursesRes.rows) {
      // Fetch bookings for this course under this teacher
      let bSql = `
        SELECT b.booking_id, b.status AS booking_status, r.submission_deadline,
               ps.submission_id, ps.is_draft
          FROM bookings b
          JOIN slots s ON s.slot_id = b.slot_id
          JOIN rooms r ON r.room_id = s.room_id
     LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
         WHERE r.course_id = :courseId
           AND b.status IN ('confirmed', 'completed')
      `;
      const bBinds = { courseId: c.COURSE_ID };
      if (req.user.role === 'teacher') {
        bSql += ` AND r.teacher_id = :teacherId`;
        bBinds.teacherId = req.user.id;
      }

      const bRes = await conn.execute(bSql, bBinds);
      const totalBookings = bRes.rows.length;

      let submittedCount = 0;
      let notSubmittedCount = 0;
      let missedCount = 0;

      for (const row of bRes.rows) {
        const st = deriveStatus(row, row.SUBMISSION_DEADLINE);
        if (st === 'Submitted') submittedCount++;
        else if (st === 'Missed') missedCount++;
        else notSubmittedCount++;
      }

      const progress = totalBookings > 0 ? Math.round((submittedCount / totalBookings) * 100) : 0;

      summaries.push({
        courseId: c.COURSE_ID,
        courseName: c.COURSE_NAME,
        courseCode: c.COURSE_CODE,
        department: c.DEPARTMENT,
        totalBookings,
        submitted: submittedCount,
        notSubmitted: notSubmittedCount,
        missed: missedCount,
        progress,
      });
    }

    return summaries;
  });

  sendJson(res, 200, { courses });
}, 'Failed to load course submissions.'));

// -------------------------------------------------------------
// 7. GET /api/teacher/courses/:courseId/submissions
// Detailed submissions for a specific course
// -------------------------------------------------------------
router.get('/api/teacher/courses/:courseId/submissions', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const courseId = Number(req.params.courseId);
  const { page = 1, limit = 15, search = '', status = 'all', date = '', type = '' } = req.query;

  const data = await withConnection(async (conn) => {
    // 1. Verify course
    const cRes = await conn.execute(
      `SELECT course_id, course_name, course_code, department FROM courses WHERE course_id = :id`,
      { id: courseId }
    );
    if (cRes.rows.length === 0) throw httpError(404, 'Course not found.');
    const course = cRes.rows[0];

    // 2. Fetch all bookings for this course under this teacher
    let sql = `
      SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.topic, b.token, b.status AS booking_status,
             r.room_id, r.room_number, r.session_date, r.submission_deadline,
             s.start_time, s.end_time,
             u.full_name AS student_name, u.email AS student_email,
             st.student_code,
              ps.submission_id, ps.is_draft, COALESCE(ps.video_url, ps.video_link) AS video_link, ps.video_platform, ps.notes, ps.submitted_at, ps.updated_at
        FROM bookings b
        JOIN slots s ON s.slot_id = b.slot_id
        JOIN rooms r ON r.room_id = s.room_id
        JOIN users u ON u.user_id = b.student_id
        JOIN students st ON st.student_id = b.student_id
   LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
       WHERE r.course_id = :courseId
    `;
    const binds = { courseId };
    if (req.user.role === 'teacher') {
      sql += ` AND r.teacher_id = :teacherId`;
      binds.teacherId = req.user.id;
    }
    sql += ` ORDER BY r.session_date DESC, s.start_time ASC`;

    const allBookingsRes = await conn.execute(sql, binds);

    // Group members for group bookings
    const groupIds = allBookingsRes.rows.filter((r) => r.BOOKING_TYPE === 'group').map((r) => r.BOOKING_ID);
    const membersByBooking = {};
    if (groupIds.length > 0) {
      const placeholders = groupIds.map((_, i) => `:gid${i}`).join(',');
      const gBinds = {};
      groupIds.forEach((id, i) => { gBinds[`gid${i}`] = id; });
      const mRes = await conn.execute(
        `SELECT booking_id, student_code, student_name FROM booking_members WHERE booking_id IN (${placeholders})`,
        gBinds
      );
      for (const m of mRes.rows) {
        (membersByBooking[m.BOOKING_ID] ||= []).push({ code: m.STUDENT_CODE, name: m.STUDENT_NAME });
      }
    }

    // Submission files lookup
    const subIds = allBookingsRes.rows.filter((r) => r.SUBMISSION_ID).map((r) => r.SUBMISSION_ID);
    const filesBySub = {};
    if (subIds.length > 0) {
      const placeholders = subIds.map((_, i) => `:sid${i}`).join(',');
      const sBinds = {};
      subIds.forEach((id, i) => { sBinds[`sid${i}`] = id; });
      const fRes = await conn.execute(
        `SELECT file_id, submission_id, original_name, file_size, mime_type FROM submission_files WHERE submission_id IN (${placeholders})`,
        sBinds
      );
      for (const f of fRes.rows) {
        (filesBySub[f.SUBMISSION_ID] ||= []).push({
          fileId: f.FILE_ID,
          name: f.ORIGINAL_NAME,
          size: f.FILE_SIZE,
          mimeType: f.MIME_TYPE,
        });
      }
    }

    // Process all items and compute statuses
    const allItems = allBookingsRes.rows.map((r) => {
      const deadline = r.SUBMISSION_DEADLINE;
      const subStatus = deriveStatus(r, deadline);
      const isPassed = isDeadlinePassed(deadline);
      const mems = membersByBooking[r.BOOKING_ID] || [];

      // Display name for group: "Leader Name +N"
      const displayName = r.BOOKING_TYPE === 'group' && mems.length > 0
        ? `${r.STUDENT_NAME} +${mems.length}`
        : r.STUDENT_NAME;

      return {
        bookingId: r.BOOKING_ID,
        bookingType: r.BOOKING_TYPE,
        topic: r.TOPIC,
        token: r.TOKEN,
        bookingStatus: r.BOOKING_STATUS,
        attendanceStatus: r.ATTENDANCE_STATUS || (r.BOOKING_STATUS === 'no_show' ? 'absent' : (r.BOOKING_STATUS === 'attended' ? 'present' : null)),
        attendanceMarkedAt: r.ATTENDANCE_MARKED_AT ? new Date(r.ATTENDANCE_MARKED_AT).toISOString() : null,
        roomId: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        sessionDate: fmtDate(r.SESSION_DATE),
        startTime: fmtTime(r.START_TIME),
        endTime: fmtTime(r.END_TIME),
        studentName: r.STUDENT_NAME,
        studentEmail: r.STUDENT_EMAIL,
        studentCode: r.STUDENT_CODE,
        displayName,
        groupMembers: mems,
        deadline: deadline ? new Date(deadline).toISOString() : null,
        isDeadlinePassed: isPassed,
        submissionStatus: subStatus,
        submissionId: r.SUBMISSION_ID || null,
        isDraft: r.IS_DRAFT === 1,
        videoLink: r.VIDEO_LINK || '',
        videoPlatform: r.VIDEO_PLATFORM || '',
        notes: r.NOTES || '',
        submittedAt: fmtTimestamp(r.SUBMITTED_AT),
        updatedAt: fmtTimestamp(r.UPDATED_AT),
        files: filesBySub[r.SUBMISSION_ID] || [],
      };
    });

    // Summary counts (before client-level search/filtering)
    const summary = {
      total: allItems.filter((i) => i.bookingStatus !== 'cancelled').length,
      submitted: allItems.filter((i) => i.submissionStatus === 'Submitted').length,
      notSubmitted: allItems.filter((i) => i.submissionStatus === 'Not Submitted').length,
      missed: allItems.filter((i) => i.submissionStatus === 'Missed').length,
    };

    // Filter items
    let filtered = allItems;
    if (status && status !== 'all') {
      const target = status.toLowerCase().replace('_', ' ');
      filtered = filtered.filter((i) => i.submissionStatus.toLowerCase() === target);
    }
    if (type && (type === 'individual' || type === 'group')) {
      filtered = filtered.filter((i) => i.bookingType === type);
    }
    if (date) {
      filtered = filtered.filter((i) => i.sessionDate === date);
    }
    if (search) {
      const q = search.toLowerCase();
      filtered = filtered.filter((i) =>
        i.studentName.toLowerCase().includes(q) ||
        i.studentCode.toLowerCase().includes(q) ||
        i.token.toLowerCase().includes(q) ||
        i.topic.toLowerCase().includes(q) ||
        i.groupMembers.some((m) => m.name.toLowerCase().includes(q) || m.code.toLowerCase().includes(q))
      );
    }

    // Server-side pagination
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 15);
    const totalCount = filtered.length;
    const totalPages = Math.ceil(totalCount / limitNum) || 1;
    const paginatedItems = filtered.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    return {
      course: {
        id: course.COURSE_ID,
        name: course.COURSE_NAME,
        code: course.COURSE_CODE,
        department: course.DEPARTMENT,
      },
      summary,
      pagination: {
        page: pageNum,
        limit: limitNum,
        totalCount,
        totalPages,
      },
      items: paginatedItems,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load course submissions.'));

// -------------------------------------------------------------
// 8. GET /api/teacher/courses/:courseId/submissions/export
// Download genuine .xlsx spreadsheet with styling and anti-formula injection
// -------------------------------------------------------------
router.get('/api/teacher/courses/:courseId/submissions/export', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const courseId = Number(req.params.courseId);
  const { search = '', status = 'all', date = '', type = '' } = req.query;

  const exportData = await withConnection(async (conn) => {
    const cRes = await conn.execute(
      `SELECT course_id, course_name, course_code, department FROM courses WHERE course_id = :id`,
      { id: courseId }
    );
    if (cRes.rows.length === 0) throw httpError(404, 'Course not found.');
    const course = cRes.rows[0];

    let sql = `
      SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.topic, b.token, b.status AS booking_status,
             r.room_number, r.session_date, r.submission_deadline,
             s.start_time, s.end_time,
             u.full_name AS student_name, u.email AS student_email,
             st.student_code,
              ps.submission_id, ps.is_draft, COALESCE(ps.video_url, ps.video_link) AS video_link, ps.video_platform, ps.notes, ps.submitted_at, ps.updated_at
        FROM bookings b
        JOIN slots s ON s.slot_id = b.slot_id
        JOIN rooms r ON r.room_id = s.room_id
        JOIN users u ON u.user_id = b.student_id
        JOIN students st ON st.student_id = b.student_id
   LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
       WHERE r.course_id = :courseId
    `;
    const binds = { courseId };
    if (req.user.role === 'teacher') {
      sql += ` AND r.teacher_id = :teacherId`;
      binds.teacherId = req.user.id;
    }
    sql += ` ORDER BY r.session_date ASC, s.start_time ASC`;

    const allBookingsRes = await conn.execute(sql, binds);

    // Group members
    const groupIds = allBookingsRes.rows.filter((r) => r.BOOKING_TYPE === 'group').map((r) => r.BOOKING_ID);
    const membersByBooking = {};
    if (groupIds.length > 0) {
      const placeholders = groupIds.map((_, i) => `:gid${i}`).join(',');
      const gBinds = {};
      groupIds.forEach((id, i) => { gBinds[`gid${i}`] = id; });
      const mRes = await conn.execute(
        `SELECT booking_id, student_code, student_name FROM booking_members WHERE booking_id IN (${placeholders})`,
        gBinds
      );
      for (const m of mRes.rows) {
        (membersByBooking[m.BOOKING_ID] ||= []).push({ code: m.STUDENT_CODE, name: m.STUDENT_NAME });
      }
    }

    // Files
    const subIds = allBookingsRes.rows.filter((r) => r.SUBMISSION_ID).map((r) => r.SUBMISSION_ID);
    const filesBySub = {};
    if (subIds.length > 0) {
      const placeholders = subIds.map((_, i) => `:sid${i}`).join(',');
      const sBinds = {};
      subIds.forEach((id, i) => { sBinds[`sid${i}`] = id; });
      const fRes = await conn.execute(
        `SELECT submission_id, original_name FROM submission_files WHERE submission_id IN (${placeholders})`,
        sBinds
      );
      for (const f of fRes.rows) {
        (filesBySub[f.SUBMISSION_ID] ||= []).push(f.ORIGINAL_NAME);
      }
    }

    let items = allBookingsRes.rows.map((r) => {
      const deadline = r.SUBMISSION_DEADLINE;
      const subStatus = deriveStatus(r, deadline);
      const mems = membersByBooking[r.BOOKING_ID] || [];

      return {
        bookingId: r.BOOKING_ID,
        bookingType: r.BOOKING_TYPE,
        topic: r.TOPIC,
        token: r.TOKEN,
        bookingStatus: r.BOOKING_STATUS,
        attendanceStatus: r.ATTENDANCE_STATUS || (r.BOOKING_STATUS === 'no_show' ? 'absent' : (r.BOOKING_STATUS === 'attended' ? 'present' : null)),
        attendanceMarkedAt: r.ATTENDANCE_MARKED_AT ? new Date(r.ATTENDANCE_MARKED_AT).toISOString() : null,
        roomNumber: r.ROOM_NUMBER,
        sessionDate: fmtDate(r.SESSION_DATE),
        startTime: fmtTime(r.START_TIME),
        endTime: fmtTime(r.END_TIME),
        studentName: r.STUDENT_NAME,
        studentCode: r.STUDENT_CODE,
        groupMembers: mems,
        deadline: deadline ? fmtTimestamp(deadline) : '',
        submissionStatus: subStatus,
        videoLink: r.VIDEO_LINK || '',
        videoPlatform: r.VIDEO_PLATFORM || '',
        notes: r.NOTES || '',
        submittedAt: fmtTimestamp(r.SUBMITTED_AT),
        updatedAt: fmtTimestamp(r.UPDATED_AT),
        fileNames: (filesBySub[r.SUBMISSION_ID] || []).join(', '),
      };
    });

    // Apply active filters
    if (status && status !== 'all') {
      const target = status.toLowerCase().replace('_', ' ');
      items = items.filter((i) => i.submissionStatus.toLowerCase() === target);
    }
    if (type && (type === 'individual' || type === 'group')) {
      items = items.filter((i) => i.bookingType === type);
    }
    if (date) {
      items = items.filter((i) => i.sessionDate === date);
    }
    if (search) {
      const q = search.toLowerCase();
      items = items.filter((i) =>
        i.studentName.toLowerCase().includes(q) ||
        i.studentCode.toLowerCase().includes(q) ||
        i.token.toLowerCase().includes(q) ||
        i.topic.toLowerCase().includes(q)
      );
    }

    return { course, items };
  });

  const { course, items } = exportData;

  // Build Excel Workbook using ExcelJS
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'SlotHive 2.0';
  workbook.lastModifiedBy = 'SlotHive 2.0';
  workbook.created = new Date();
  workbook.modified = new Date();

  const worksheet = workbook.addWorksheet('Submissions', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }],
  });

  // Define columns matching specification
  worksheet.columns = [
    { header: 'Serial No', key: 'serial', width: 10 },
    { header: 'Course Name', key: 'courseName', width: 25 },
    { header: 'Course Code', key: 'courseCode', width: 14 },
    { header: 'Booking ID', key: 'bookingId', width: 12 },
    { header: 'Student Name', key: 'studentName', width: 22 },
    { header: 'Student ID', key: 'studentCode', width: 16 },
    { header: 'Booking Type', key: 'bookingType', width: 14 },
    { header: 'Group Leader', key: 'groupLeader', width: 20 },
    { header: 'Group Member Names', key: 'memberNames', width: 28 },
    { header: 'Group Member IDs', key: 'memberIds', width: 22 },
    { header: 'Topic', key: 'topic', width: 28 },
    { header: 'Room', key: 'room', width: 12 },
    { header: 'Presentation Date', key: 'presentationDate', width: 18 },
    { header: 'Start Time', key: 'startTime', width: 12 },
    { header: 'End Time', key: 'endTime', width: 12 },
    { header: 'Token', key: 'token', width: 14 },
    { header: 'Booking Status', key: 'bookingStatus', width: 15 },
    { header: 'Submission Status', key: 'submissionStatus', width: 18 },
    { header: 'Submitted At', key: 'submittedAt', width: 20 },
    { header: 'Last Updated At', key: 'updatedAt', width: 20 },
    { header: 'Submission Deadline', key: 'deadline', width: 20 },
    { header: 'File Names', key: 'fileNames', width: 30 },
    { header: 'Video Link', key: 'videoLink', width: 32 },
    { header: 'Video Platform', key: 'videoPlatform', width: 16 },
    { header: 'Student Notes', key: 'notes', width: 35 },
  ];

  // Header styling: Purple background #6D5EF0, bold white text
  const headerRow = worksheet.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF6D5EF0' },
    };
    cell.font = {
      name: 'Segoe UI',
      size: 11,
      bold: true,
      color: { argb: 'FFFFFFFF' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
  });

  // Add data rows with anti-formula injection sanitization
  items.forEach((item, index) => {
    const isGroup = item.bookingType === 'group';
    const leader = isGroup ? item.studentName : '';
    const memberNames = isGroup ? item.groupMembers.map((m) => m.name).join('; ') : '';
    const memberIds = isGroup ? item.groupMembers.map((m) => m.code).join('; ') : '';

    const row = worksheet.addRow({
      serial: index + 1,
      courseName: sanitizeForExcel(course.COURSE_NAME),
      courseCode: sanitizeForExcel(course.COURSE_CODE),
      bookingId: item.bookingId,
      studentName: sanitizeForExcel(item.studentName),
      studentCode: sanitizeForExcel(item.studentCode),
      bookingType: item.bookingType ? item.bookingType.toUpperCase() : '',
      groupLeader: sanitizeForExcel(leader),
      memberNames: sanitizeForExcel(memberNames),
      memberIds: sanitizeForExcel(memberIds),
      topic: sanitizeForExcel(item.topic),
      room: sanitizeForExcel(item.roomNumber),
      presentationDate: item.sessionDate,
      startTime: item.startTime,
      endTime: item.endTime,
      token: sanitizeForExcel(item.token),
      bookingStatus: sanitizeForExcel(item.bookingStatus),
      submissionStatus: item.submissionStatus,
      submittedAt: item.submittedAt,
      updatedAt: item.updatedAt,
      deadline: item.deadline,
      fileNames: sanitizeForExcel(item.fileNames),
      videoLink: item.videoLink ? { text: item.videoLink, hyperlink: item.videoLink } : '',
      videoPlatform: sanitizeForExcel(item.videoPlatform || ''),
      notes: sanitizeForExcel(item.notes),
    });

    row.height = 22;
    row.alignment = { vertical: 'middle' };

    // Format serial number and dates
    row.getCell('serial').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('bookingId').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('token').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('bookingType').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('submissionStatus').alignment = { vertical: 'middle', horizontal: 'center' };

    // Status font color
    const statusCell = row.getCell('submissionStatus');
    if (item.submissionStatus === 'Submitted') {
      statusCell.font = { color: { argb: 'FF10B981' }, bold: true };
    } else if (item.submissionStatus === 'Missed') {
      statusCell.font = { color: { argb: 'FFEF4444' }, bold: true };
    } else {
      statusCell.font = { color: { argb: 'FFF59E0B' }, bold: true };
    }
  });

  // Enable auto-filter
  worksheet.autoFilter = {
    from: 'A1',
    to: `Y${Math.max(1, items.length + 1)}`,
  };

  const safeCode = course.COURSE_CODE.replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `${safeCode}_Submissions_${fmtDate(new Date())}.xlsx`;

  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}"`,
  });

  await workbook.xlsx.write(res);
  res.end();
}, 'Failed to export course submissions.'));

// -------------------------------------------------------------
// 9. GET /api/submissions/booking/:bookingId/versions
// Returns immutable submission version history (Decision #4, M-10)
// -------------------------------------------------------------
router.get('/api/submissions/booking/:bookingId/versions', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;

  const bookingId = Number(req.params.bookingId);
  const data = await withConnection(async (conn) => {
    // Check booking & authorization
    const bRes = await conn.execute(
      `SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type,
              r.teacher_id, c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.booking_id = :bid`,
      { bid: bookingId }
    );
    if (bRes.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = bRes.rows[0];

    if (req.user.role === 'student') {
      const isLeader = b.LEADER_USER_ID === req.user.id;
      let isMember = false;
      if (!isLeader) {
        const myStudent = await conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: req.user.id });
        const myCode = myStudent.rows[0]?.STUDENT_CODE;
        if (myCode) {
          const mCheck = await conn.execute(
            `SELECT student_code FROM booking_members WHERE booking_id = :bid AND student_code = :code`,
            { bid: bookingId, code: myCode }
          );
          isMember = mCheck.rows.length > 0;
        }
      }
      if (!isLeader && !isMember) throw httpError(403, 'Forbidden. You are not part of this booking.');
    } else if (req.user.role === 'teacher') {
      if (b.TEACHER_ID !== req.user.id) throw httpError(403, 'Forbidden. You are not the teacher for this session.');
    }

    const versionsRes = await conn.execute(
      `SELECT sv.version_id, sv.version_number, sv.submitted_by, sv.video_link,
              sv.notes, sv.is_draft, sv.is_late, sv.submitted_at,
              u.full_name AS submitted_by_name
         FROM submission_versions sv
         JOIN users u ON u.user_id = sv.submitted_by
        WHERE sv.booking_id = :bid
        ORDER BY sv.version_number DESC`,
      { bid: bookingId }
    );

    const versionIds = versionsRes.rows.map((v) => v.VERSION_ID);
    const filesByVersion = {};
    if (versionIds.length > 0) {
      const placeholders = versionIds.map((_, i) => `:vid${i}`).join(',');
      const vBinds = {};
      versionIds.forEach((id, i) => { vBinds[`vid${i}`] = id; });
      const fRes = await conn.execute(
        `SELECT file_id, version_id, original_filename, stored_filename, file_size_bytes, mime_type, created_at
           FROM submission_version_files
          WHERE version_id IN (${placeholders})
          ORDER BY file_id ASC`,
        vBinds
      );
      for (const f of fRes.rows) {
        (filesByVersion[f.VERSION_ID] ||= []).push({
          fileId: f.FILE_ID,
          originalFilename: f.ORIGINAL_FILENAME,
          storedFilename: f.STORED_FILENAME,
          fileSize: f.FILE_SIZE_BYTES,
          mimeType: f.MIME_TYPE,
          createdAt: fmtTimestamp(f.CREATED_AT),
        });
      }
    }

    const versions = versionsRes.rows.map((v) => ({
      versionId: v.VERSION_ID,
      versionNumber: v.VERSION_NUMBER,
      versionNo: v.VERSION_NUMBER,
      submittedBy: {
        id: v.SUBMITTED_BY,
        name: v.SUBMITTED_BY_NAME,
      },
      videoLink: v.VIDEO_LINK || '',
      notes: v.NOTES || '',
      isDraft: v.IS_DRAFT === 1,
      isLate: v.IS_LATE === 1,
      submittedAt: fmtTimestamp(v.SUBMITTED_AT),
      files: filesByVersion[v.VERSION_ID] || [],
    }));

    return { bookingId, courseName: b.COURSE_NAME, versions };
  });

  sendJson(res, 200, data);
}, 'Failed to load submission versions.'));

// Alias: GET /api/submissions/:id/versions (by submissionId)
router.get('/api/submissions/:id/versions', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const sid = Number(req.params.id);
  const bRow = await withConnection(async (conn) => {
    const r = await conn.execute(`SELECT booking_id FROM presentation_submissions WHERE submission_id = :id`, { id: sid });
    return r.rows[0];
  });
  if (!bRow) return sendError(res, 404, 'Submission not found.');
  req.params.bookingId = bRow.BOOKING_ID;

  // Delegate by re-calling internal logic
  const bookingId = bRow.BOOKING_ID;
  const data = await withConnection(async (conn) => {
    const bRes = await conn.execute(
      `SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type,
              r.teacher_id, c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.booking_id = :bid`,
      { bid: bookingId }
    );
    if (bRes.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = bRes.rows[0];

    if (req.user.role === 'student') {
      const isLeader = b.LEADER_USER_ID === req.user.id;
      let isMember = false;
      if (!isLeader) {
        const myStudent = await conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: req.user.id });
        const myCode = myStudent.rows[0]?.STUDENT_CODE;
        if (myCode) {
          const mCheck = await conn.execute(
            `SELECT student_code FROM booking_members WHERE booking_id = :bid AND student_code = :code`,
            { bid: bookingId, code: myCode }
          );
          isMember = mCheck.rows.length > 0;
        }
      }
      if (!isLeader && !isMember) throw httpError(403, 'Forbidden. You are not part of this booking.');
    } else if (req.user.role === 'teacher') {
      if (b.TEACHER_ID !== req.user.id) throw httpError(403, 'Forbidden. You are not the teacher for this session.');
    }

    const versionsRes = await conn.execute(
      `SELECT sv.version_id, sv.version_number, sv.submitted_by, sv.video_link,
              sv.notes, sv.is_draft, sv.is_late, sv.submitted_at,
              u.full_name AS submitted_by_name
         FROM submission_versions sv
         JOIN users u ON u.user_id = sv.submitted_by
        WHERE sv.booking_id = :bid
        ORDER BY sv.version_number DESC`,
      { bid: bookingId }
    );

    const versionIds = versionsRes.rows.map((v) => v.VERSION_ID);
    const filesByVersion = {};
    if (versionIds.length > 0) {
      const placeholders = versionIds.map((_, i) => `:vid${i}`).join(',');
      const vBinds = {};
      versionIds.forEach((id, i) => { vBinds[`vid${i}`] = id; });
      const fRes = await conn.execute(
        `SELECT file_id, version_id, original_filename, stored_filename, file_size_bytes, mime_type, created_at
           FROM submission_version_files
          WHERE version_id IN (${placeholders})
          ORDER BY file_id ASC`,
        vBinds
      );
      for (const f of fRes.rows) {
        (filesByVersion[f.VERSION_ID] ||= []).push({
          fileId: f.FILE_ID,
          originalFilename: f.ORIGINAL_FILENAME,
          storedFilename: f.STORED_FILENAME,
          fileSize: f.FILE_SIZE_BYTES,
          mimeType: f.MIME_TYPE,
          createdAt: fmtTimestamp(f.CREATED_AT),
        });
      }
    }

    const versions = versionsRes.rows.map((v) => ({
      versionId: v.VERSION_ID,
      versionNumber: v.VERSION_NUMBER,
      versionNo: v.VERSION_NUMBER,
      submittedBy: {
        id: v.SUBMITTED_BY,
        name: v.SUBMITTED_BY_NAME,
      },
      videoLink: v.VIDEO_LINK || '',
      notes: v.NOTES || '',
      isDraft: v.IS_DRAFT === 1,
      isLate: v.IS_LATE === 1,
      submittedAt: fmtTimestamp(v.SUBMITTED_AT),
      files: filesByVersion[v.VERSION_ID] || [],
    }));

    return { bookingId, submissionId: sid, courseName: b.COURSE_NAME, versions };
  });

  sendJson(res, 200, data);
}, 'Failed to load submission versions.'));

// -------------------------------------------------------------
// 10. GET /api/courses/:courseId/rubric
// Active rubric and its criteria for a course
// -------------------------------------------------------------
router.get('/api/courses/:courseId/rubric', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;

  const courseId = Number(req.params.courseId);
  const data = await withConnection(async (conn) => {
    const rubRes = await conn.execute(
      `SELECT r.rubric_id, r.course_id, r.title, r.total_marks, r.is_active,
              r.created_by, r.created_at, u.full_name AS creator_name
         FROM rubrics r
         JOIN users u ON u.user_id = r.created_by
        WHERE r.course_id = :cid AND r.is_active = 1`,
      { cid: courseId }
    );
    if (rubRes.rows.length === 0) {
      return {
        rubric: {
          rubricId: null,
          courseId,
          title: 'Standard Presentation Rubric',
          totalMarks: 100,
          isActive: true,
          isDefault: true,
          criteria: [
            { criterionId: null, title: 'Content', description: 'Depth of research, topic coverage, and relevance', maxScore: 30, displayOrder: 1 },
            { criterionId: null, title: 'Technical', description: 'Accuracy of technical concepts, methodology, and implementation', maxScore: 25, displayOrder: 2 },
            { criterionId: null, title: 'Delivery', description: 'Clarity of speech, pacing, engagement, and team coordination', maxScore: 20, displayOrder: 3 },
            { criterionId: null, title: 'Slide Design', description: 'Visual appeal, structure, readability, and visual aids', maxScore: 15, displayOrder: 4 },
            { criterionId: null, title: 'Q&A', description: 'Ability to defend decisions, respond accurately, and address inquiries', maxScore: 10, displayOrder: 5 },
          ],
        },
      };
    }
    const rub = rubRes.rows[0];

    const critRes = await conn.execute(
      `SELECT criterion_id, rubric_id, title, description, max_score, display_order
         FROM rubric_criteria
        WHERE rubric_id = :rid
        ORDER BY display_order ASC, criterion_id ASC`,
      { rid: rub.RUBRIC_ID }
    );

    return {
      rubric: {
        rubricId: rub.RUBRIC_ID,
        courseId: rub.COURSE_ID,
        title: rub.TITLE,
        totalMarks: Number(rub.TOTAL_MARKS),
        isActive: rub.IS_ACTIVE === 1,
        createdBy: { id: rub.CREATED_BY, name: rub.CREATOR_NAME },
        createdAt: fmtTimestamp(rub.CREATED_AT),
        criteria: critRes.rows.map((c) => ({
          criterionId: c.CRITERION_ID,
          title: c.TITLE,
          description: c.DESCRIPTION || '',
          maxScore: Number(c.MAX_SCORE),
          displayOrder: c.DISPLAY_ORDER,
        })),
      },
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load rubric.'));

// -------------------------------------------------------------
// 11. POST /api/courses/:courseId/rubric
// Create or replace active rubric for a course
// -------------------------------------------------------------
router.post('/api/courses/:courseId/rubric', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const courseId = Number(req.params.courseId);
  const { title, criteria } = await readJsonBody(req);

  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (!cleanTitle) return sendError(res, 400, 'Rubric title is required.');
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return sendError(res, 400, 'At least one rubric criterion is required.');
  }

  for (let i = 0; i < criteria.length; i++) {
    const c = criteria[i];
    if (!c.title || typeof c.title !== 'string' || !c.title.trim()) {
      return sendError(res, 400, `Criterion #${i + 1} title is required.`);
    }
    const maxScore = Number(c.maxScore);
    if (isNaN(maxScore) || maxScore <= 0) {
      return sendError(res, 400, `Criterion #${i + 1} maxScore must be a positive number.`);
    }
  }

  const result = await withConnection(async (conn) => {
    // Teacher permission check: must teach course or have room for course
    if (req.user.role === 'teacher') {
      const cCheck = await conn.execute(
        `SELECT course_id FROM courses
          WHERE course_id = :cid
            AND (course_id IN (SELECT course_id FROM teacher_courses WHERE teacher_id = :userId)
                 OR course_id IN (SELECT course_id FROM rooms WHERE teacher_id = :userId))`,
        { cid: courseId, userId: req.user.id }
      );
      if (cCheck.rows.length === 0) {
        throw httpError(403, 'Forbidden. You do not teach or manage rooms for this course.');
      }
    }

    // Deactivate existing active rubrics
    await conn.execute(
      `UPDATE rubrics SET is_active = 0 WHERE course_id = :cid AND is_active = 1`,
      { cid: courseId }
    );

    const totalMarks = criteria.reduce((sum, c) => sum + Number(c.maxScore), 0);

    const rubIns = await conn.execute(
      `INSERT INTO rubrics (course_id, title, total_marks, is_active, created_by, created_at)
       VALUES (:cid, :title, :totalMarks, 1, :userId, SYSTIMESTAMP)
       RETURNING rubric_id INTO :outId`,
      {
        cid: courseId,
        title: cleanTitle,
        totalMarks,
        userId: req.user.id,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const rubricId = rubIns.outBinds.outId[0];

    for (let i = 0; i < criteria.length; i++) {
      const c = criteria[i];
      await conn.execute(
        `INSERT INTO rubric_criteria (rubric_id, title, description, max_score, display_order)
         VALUES (:rid, :critTitle, :critDesc, :maxScore, :ord)`,
        {
          rid: rubricId,
          critTitle: c.title.trim(),
          critDesc: c.description ? c.description.trim() : null,
          maxScore: Number(c.maxScore),
          ord: c.displayOrder || i + 1,
        }
      );
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Rubric Created',
      action: `Created rubric "${cleanTitle}" for course #${courseId} (${totalMarks} marks, ${criteria.length} criteria)`,
      entityType: 'rubric',
      entityId: rubricId,
    });

    await conn.commit();
    return { rubricId, courseId, title: cleanTitle, totalMarks, criteriaCount: criteria.length };
  });

  sendJson(res, 201, result);
}, 'Failed to create rubric.'));

// -------------------------------------------------------------
// 12. PUT /api/courses/:courseId/rubric/:rubricId
// Update rubric title and/or criteria
// -------------------------------------------------------------
router.put('/api/courses/:courseId/rubric/:rubricId', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const courseId = Number(req.params.courseId);
  const rubricId = Number(req.params.rubricId);
  const { title, criteria } = await readJsonBody(req);

  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (!cleanTitle) return sendError(res, 400, 'Rubric title is required.');
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return sendError(res, 400, 'At least one rubric criterion is required.');
  }

  for (let i = 0; i < criteria.length; i++) {
    const c = criteria[i];
    if (!c.title || typeof c.title !== 'string' || !c.title.trim()) {
      return sendError(res, 400, `Criterion #${i + 1} title is required.`);
    }
    const maxScore = Number(c.maxScore);
    if (isNaN(maxScore) || maxScore <= 0) {
      return sendError(res, 400, `Criterion #${i + 1} maxScore must be a positive number.`);
    }
  }

  const result = await withConnection(async (conn) => {
    if (req.user.role === 'teacher') {
      const cCheck = await conn.execute(
        `SELECT course_id FROM courses
          WHERE course_id = :cid
            AND (course_id IN (SELECT course_id FROM teacher_courses WHERE teacher_id = :userId)
                 OR course_id IN (SELECT course_id FROM rooms WHERE teacher_id = :userId))`,
        { cid: courseId, userId: req.user.id }
      );
      if (cCheck.rows.length === 0) {
        throw httpError(403, 'Forbidden. You do not teach or manage rooms for this course.');
      }
    }

    const rubRes = await conn.execute(
      `SELECT rubric_id, course_id FROM rubrics WHERE rubric_id = :rid AND course_id = :cid`,
      { rid: rubricId, cid: courseId }
    );
    if (rubRes.rows.length === 0) throw httpError(404, 'Rubric not found for this course.');

    // Check if marks have already been entered referencing criteria of this rubric
    const markCheck = await conn.execute(
      `SELECT COUNT(*) AS mark_count
         FROM submission_marks sm
         JOIN rubric_criteria rc ON rc.criterion_id = sm.criterion_id
        WHERE rc.rubric_id = :rid`,
      { rid: rubricId }
    );
    const hasMarks = Number(markCheck.rows[0].MARK_COUNT) > 0;

    const totalMarks = criteria.reduce((sum, c) => sum + Number(c.maxScore), 0);

    if (hasMarks) {
      // Deactivate old rubric and create new version to preserve existing mark integrity!
      await conn.execute(`UPDATE rubrics SET is_active = 0 WHERE rubric_id = :rid`, { rid: rubricId });
      const newRubIns = await conn.execute(
        `INSERT INTO rubrics (course_id, title, total_marks, is_active, created_by, created_at)
         VALUES (:cid, :title, :totalMarks, 1, :userId, SYSTIMESTAMP)
         RETURNING rubric_id INTO :outId`,
        {
          cid: courseId,
          title: cleanTitle,
          totalMarks,
          userId: req.user.id,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      const newRubricId = newRubIns.outBinds.outId[0];
      for (let i = 0; i < criteria.length; i++) {
        const c = criteria[i];
        await conn.execute(
          `INSERT INTO rubric_criteria (rubric_id, title, description, max_score, display_order)
           VALUES (:rid, :critTitle, :critDesc, :maxScore, :ord)`,
          {
            rid: newRubricId,
            critTitle: c.title.trim(),
            critDesc: c.description ? c.description.trim() : null,
            maxScore: Number(c.maxScore),
            ord: c.displayOrder || i + 1,
          }
        );
      }
      await conn.commit();
      return { rubricId: newRubricId, updated: true, newVersion: true, totalMarks };
    } else {
      // In-place update: delete old criteria and insert new criteria
      await conn.execute(`DELETE FROM rubric_criteria WHERE rubric_id = :rid`, { rid: rubricId });
      await conn.execute(
        `UPDATE rubrics SET title = :title, total_marks = :totalMarks WHERE rubric_id = :rid`,
        { title: cleanTitle, totalMarks, rid: rubricId }
      );
      for (let i = 0; i < criteria.length; i++) {
        const c = criteria[i];
        await conn.execute(
          `INSERT INTO rubric_criteria (rubric_id, title, description, max_score, display_order)
           VALUES (:rid, :critTitle, :critDesc, :maxScore, :ord)`,
          {
            rid: rubricId,
            critTitle: c.title.trim(),
            critDesc: c.description ? c.description.trim() : null,
            maxScore: Number(c.maxScore),
            ord: c.displayOrder || i + 1,
          }
        );
      }
      await conn.commit();
      return { rubricId, updated: true, newVersion: false, totalMarks };
    }
  });

  sendJson(res, 200, result);
}, 'Failed to update rubric.'));

// -------------------------------------------------------------
// 13. GET /api/submissions/booking/:bookingId/rubric-evaluation
// Retrieve rubric evaluation for a booking (student marks visibility enforced)
// -------------------------------------------------------------
router.get('/api/submissions/booking/:bookingId/rubric-evaluation', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;

  const bookingId = Number(req.params.bookingId);
  const data = await withConnection(async (conn) => {
    const bRes = await conn.execute(
      `SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.token,
              r.room_id, r.teacher_id, r.course_id, c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.booking_id = :bid`,
      { bid: bookingId }
    );
    if (bRes.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = bRes.rows[0];

    // Authorization
    if (req.user.role === 'student') {
      const isLeader = b.LEADER_USER_ID === req.user.id;
      let isMember = false;
      if (!isLeader) {
        const myStudent = await conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: req.user.id });
        const myCode = myStudent.rows[0]?.STUDENT_CODE;
        if (myCode) {
          const mCheck = await conn.execute(
            `SELECT student_code FROM booking_members WHERE booking_id = :bid AND student_code = :code`,
            { bid: bookingId, code: myCode }
          );
          isMember = mCheck.rows.length > 0;
        }
      }
      if (!isLeader && !isMember) throw httpError(403, 'Forbidden.');
    } else if (req.user.role === 'teacher') {
      if (b.TEACHER_ID !== req.user.id) throw httpError(403, 'Forbidden.');
    }

    // Active rubric for course
    const rubRes = await conn.execute(
      `SELECT rubric_id, title, total_marks FROM rubrics WHERE course_id = :cid AND is_active = 1`,
      { cid: b.COURSE_ID }
    );
    if (rubRes.rows.length === 0) {
      return { hasRubric: false, message: 'No rubric defined for this course.' };
    }
    const rub = rubRes.rows[0];

    // Rubric criteria
    const critRes = await conn.execute(
      `SELECT criterion_id, title, description, max_score, display_order
         FROM rubric_criteria
        WHERE rubric_id = :rid
        ORDER BY display_order ASC, criterion_id ASC`,
      { rid: rub.RUBRIC_ID }
    );

    // Submission marks & feedback
    const subRes = await conn.execute(
      `SELECT marks, feedback, marks_status FROM presentation_submissions WHERE booking_id = :bid`,
      { bid: bookingId }
    );
    const sub = subRes.rows[0] || {};
    const marksStatus = sub.MARKS_STATUS || 'draft';
    const isPublished = marksStatus === 'published';

    // If caller is student and NOT published, hide draft marks & feedback!
    if (req.user.role === 'student' && !isPublished) {
      return {
        hasRubric: true,
        rubric: {
          rubricId: rub.RUBRIC_ID,
          title: rub.TITLE,
          totalMarks: Number(rub.TOTAL_MARKS),
          criteria: critRes.rows.map((c) => ({
            criterionId: c.CRITERION_ID,
            title: c.TITLE,
            description: c.DESCRIPTION || '',
            maxScore: Number(c.MAX_SCORE),
            displayOrder: c.DISPLAY_ORDER,
          })),
        },
        evaluation: null,
        totalScore: null,
        overallFeedback: null,
        status: marksStatus,
        isPublished: false,
      };
    }

    // Otherwise, fetch awarded marks per criterion
    const marksRes = await conn.execute(
      `SELECT mark_id, criterion_id, score, status, feedback, graded_at
         FROM submission_marks
        WHERE booking_id = :bid`,
      { bid: bookingId }
    );
    const marksMap = {};
    for (const m of marksRes.rows) {
      marksMap[m.CRITERION_ID] = {
        markId: m.MARK_ID,
        score: Number(m.SCORE),
        status: m.STATUS,
        feedback: m.FEEDBACK || '',
        gradedAt: fmtTimestamp(m.GRADED_AT),
      };
    }

    const evaluation = critRes.rows.map((c) => ({
      criterionId: c.CRITERION_ID,
      title: c.TITLE,
      description: c.DESCRIPTION || '',
      maxScore: Number(c.MAX_SCORE),
      displayOrder: c.DISPLAY_ORDER,
      awardedScore: marksMap[c.CRITERION_ID]?.score ?? null,
      feedback: marksMap[c.CRITERION_ID]?.feedback ?? '',
    }));

    return {
      hasRubric: true,
      rubric: {
        rubricId: rub.RUBRIC_ID,
        title: rub.TITLE,
        totalMarks: Number(rub.TOTAL_MARKS),
      },
      evaluation,
      totalScore: sub.MARKS !== undefined && sub.MARKS !== null ? Number(sub.MARKS) : null,
      overallFeedback: sub.FEEDBACK || '',
      status: marksStatus,
      isPublished,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load rubric evaluation.'));

// -------------------------------------------------------------
// 14. POST /api/submissions/booking/:bookingId/rubric-evaluation
// Grade presentation using rubric criteria (draft vs published)
// -------------------------------------------------------------
router.post('/api/submissions/booking/:bookingId/rubric-evaluation', handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const bookingId = Number(req.params.bookingId);
  const { criteriaScores, status } = await readJsonBody(req);

  const cleanStatus = status === 'published' ? 'published' : 'draft';

  if (!Array.isArray(criteriaScores) || criteriaScores.length === 0) {
    return sendError(res, 400, 'criteriaScores array is required.');
  }

  const result = await withConnection(async (conn) => {
    // 1. Fetch booking details
    const bRes = await conn.execute(
      `SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.token,
              r.room_id, r.teacher_id, r.course_id, c.course_name
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
        WHERE b.booking_id = :bid`,
      { bid: bookingId }
    );
    if (bRes.rows.length === 0) throw httpError(404, 'Booking not found.');
    const b = bRes.rows[0];

    if (req.user.role === 'teacher' && b.TEACHER_ID !== req.user.id) {
      throw httpError(403, 'Forbidden. You are not the teacher for this presentation.');
    }

    // 2. Fetch active rubric criteria
    const critRes = await conn.execute(
      `SELECT rc.criterion_id, rc.title, rc.max_score, r.total_marks
         FROM rubric_criteria rc
         JOIN rubrics r ON r.rubric_id = rc.rubric_id
        WHERE r.course_id = :cid AND r.is_active = 1`,
      { cid: b.COURSE_ID }
    );
    if (critRes.rows.length === 0) {
      throw httpError(400, 'No active rubric configured for this course.');
    }

    const critMap = {};
    let totalRubricMarks = Number(critRes.rows[0].TOTAL_MARKS);
    for (const c of critRes.rows) {
      critMap[c.CRITERION_ID] = Number(c.MAX_SCORE);
    }

    let calculatedTotal = 0;
    for (const cs of criteriaScores) {
      const cid = Number(cs.criterionId);
      const maxScore = critMap[cid];
      if (maxScore === undefined) {
        throw httpError(400, `Criterion ID ${cid} is not part of the active rubric.`);
      }
      const score = Number(cs.score);
      if (isNaN(score) || score < 0 || score > maxScore) {
        throw httpError(400, `Score for criterion ${cid} must be between 0 and ${maxScore}.`);
      }
      calculatedTotal += score;
    }

    // 3. Upsert criteria marks (marks only — no feedback)
    for (const cs of criteriaScores) {
      const cid = Number(cs.criterionId);
      const score = Number(cs.score);

      await conn.execute(
        `MERGE INTO submission_marks sm
         USING (SELECT :bid AS b_id, :cid AS c_id FROM dual) src
         ON (sm.booking_id = src.b_id AND sm.criterion_id = src.c_id)
         WHEN MATCHED THEN
           UPDATE SET score = :score, graded_by = :userId, status = :st, graded_at = SYSTIMESTAMP
         WHEN NOT MATCHED THEN
           INSERT (booking_id, criterion_id, score, graded_by, status, graded_at)
           VALUES (src.b_id, src.c_id, :score, :userId, :st, SYSTIMESTAMP)`,
        {
          bid: bookingId,
          cid,
          score,
          userId: req.user.id,
          st: cleanStatus,
        }
      );
    }

    // Check if previously published
    const prevMarks = await conn.execute(
      `SELECT marks_status FROM presentation_submissions WHERE booking_id = :bid`,
      { bid: bookingId }
    );
    const wasPublished = prevMarks.rows[0]?.MARKS_STATUS === 'published';
    const isEditAfterPublish = wasPublished && cleanStatus === 'published';

    // 4. Update or Insert into presentation_submissions
    const subCheck = await conn.execute(
      `SELECT submission_id, status FROM presentation_submissions WHERE booking_id = :bid`,
      { bid: bookingId }
    );
    const newSubStatus = cleanStatus === 'published' ? 'reviewed' : (subCheck.rows[0]?.STATUS || 'submitted');

    if (subCheck.rows.length > 0) {
      await conn.execute(
        `UPDATE presentation_submissions
            SET marks = :totalScore, marks_status = :st, status = :subSt, updated_at = SYSTIMESTAMP
          WHERE booking_id = :bid`,
        {
          totalScore: calculatedTotal,
          st: cleanStatus,
          subSt: newSubStatus,
          bid: bookingId,
        }
      );
    } else {
      await conn.execute(
        `INSERT INTO presentation_submissions (
           booking_id, submitted_by, is_draft, status, marks, marks_status, submitted_at, updated_at
         ) VALUES (
           :bid, :userId, 0, :subSt, :totalScore, :st, SYSTIMESTAMP, SYSTIMESTAMP
         )`,
        {
          bid: bookingId,
          userId: req.user.id,
          subSt: newSubStatus,
          totalScore: calculatedTotal,
          st: cleanStatus,
        }
      );
    }

    // Sync into rubric_evaluations
    const evalRes = await conn.execute(
      `SELECT evaluation_id FROM rubric_evaluations WHERE booking_id = :bid`,
      { bid: bookingId }
    );
    let evalId;
    if (evalRes.rows.length > 0) {
      evalId = evalRes.rows[0].EVALUATION_ID;
      await conn.execute(
        `UPDATE rubric_evaluations
            SET total_score = :tot, status = :st, graded_by = :userId, graded_at = SYSTIMESTAMP,
                updated_at = SYSTIMESTAMP
          WHERE evaluation_id = :eid`,
        { tot: calculatedTotal, st: cleanStatus, userId: req.user.id, eid: evalId }
      );
    } else {
      const insEval = await conn.execute(
        `INSERT INTO rubric_evaluations (booking_id, submission_id, rubric_id, total_score, status, graded_by, graded_at)
         VALUES (:bid, :sid, :rid, :tot, :st, :userId, SYSTIMESTAMP)
         RETURNING evaluation_id INTO :outId`,
        {
          bid: bookingId,
          sid: subCheck.rows[0]?.SUBMISSION_ID || null,
          rid: critRes.rows[0]?.RUBRIC_ID || null,
          tot: calculatedTotal,
          st: cleanStatus,
          userId: req.user.id,
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      evalId = insEval.outBinds.outId[0];
    }

    // Sync into rubric_scores (marks only — no feedback)
    for (const cs of criteriaScores) {
      const cid = Number(cs.criterionId);
      const score = Number(cs.score);

      await conn.execute(
        `MERGE INTO rubric_scores rs
         USING (SELECT :eid AS e_id, :cid AS c_id FROM dual) src
         ON (rs.evaluation_id = src.e_id AND rs.criterion_id = src.c_id)
         WHEN MATCHED THEN
           UPDATE SET score = :score
         WHEN NOT MATCHED THEN
           INSERT (evaluation_id, criterion_id, score)
           VALUES (src.e_id, src.c_id, :score)`,
        { eid: evalId, cid, score }
      );
    }

    // 5. If published, notify student(s)
    if (cleanStatus === 'published') {
      await notifyUser(
        conn,
        b.LEADER_USER_ID,
        'marks_published',
        `Marks published for presentation in ${b.COURSE_NAME} (Token: ${b.TOKEN}): ${calculatedTotal}/${totalRubricMarks} marks.`
      );
      if (b.BOOKING_TYPE === 'group') {
        const mems = await conn.execute(
          `SELECT s.student_id FROM booking_members bm
             JOIN students s ON s.student_code = bm.student_code
            WHERE bm.booking_id = :bid AND s.student_id != :leaderId`,
          { bid: bookingId, leaderId: b.LEADER_USER_ID }
        );
        for (const m of mems.rows) {
          await notifyUser(
            conn,
            m.STUDENT_ID,
            'marks_published',
            `Marks published for your group presentation in ${b.COURSE_NAME} (Token: ${b.TOKEN}): ${calculatedTotal}/${totalRubricMarks} marks.`
          );
        }
      }
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: isEditAfterPublish ? 'Marks Edited After Publish' : (cleanStatus === 'published' ? 'Marks Published' : 'Marks Saved (Draft)'),
      action: `${isEditAfterPublish ? 'Edited published marks for' : (cleanStatus === 'published' ? 'Published marks for' : 'Saved draft marks for')} presentation ${b.TOKEN} — ${calculatedTotal}/${totalRubricMarks} pts`,
      entityType: 'submission_marks',
      entityId: bookingId,
    });

    await conn.commit();
    return {
      bookingId,
      totalScore: calculatedTotal,
      totalRubricMarks,
      status: cleanStatus,
      isPublished: cleanStatus === 'published',
    };
  });

  sendJson(res, 200, result);
}, 'Failed to save rubric evaluation.'));

// -------------------------------------------------------------
// 15. GET /api/student/timeline
// Unified chronological timeline for student (TASK S9)
// -------------------------------------------------------------
router.get('/api/student/timeline', handle(async (req, res) => {
  if (!requireRole(req, res, ['student'])) return;

  // Caller ID from the session only — reject if requesting another student's id
  const reqStudentId = req.query.studentId || req.query.userId || req.query.id;
  if (reqStudentId && Number(reqStudentId) !== Number(req.user.id)) {
    throw httpError(403, 'Students can only access their own timeline.');
  }

  const { from, to, type, semester, exam_type, page = 1, limit = 50, order = 'desc' } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));

  const data = await withConnection(async (conn) => {
    // 1. Get student code
    const stRow = await conn.execute(
      `SELECT student_code FROM students WHERE student_id = :myId`,
      { myId: req.user.id }
    );
    const myCode = stRow.rows[0]?.STUDENT_CODE;

    // 2. Fetch presentations & submission deadlines & published marks
    const presFilters = [];
    const presBinds = { myId: req.user.id, myCode: myCode || '' };
    if (semester) {
      presFilters.push(`AND r.semester = :semester`);
      presBinds.semester = semester;
    }
    if (exam_type) {
      presFilters.push(`AND r.exam_type = :exam_type`);
      presBinds.exam_type = exam_type;
    }

    const presQuery = `
      SELECT b.booking_id, b.token, b.topic, b.status AS booking_status, b.booking_type,
             r.room_number, r.session_date, r.semester, r.exam_type, s.start_time, s.end_time,
             c.course_name, c.course_code, tu.full_name AS teacher_name,
             r.submission_deadline, ps.submission_id, ps.status AS sub_header_status,
             ps.is_draft, ps.submitted_at, ps.updated_at,
             ps.marks, ps.marks_status
        FROM bookings b
        JOIN slots s ON s.slot_id = b.slot_id
        JOIN rooms r ON r.room_id = s.room_id
        JOIN courses c ON c.course_id = r.course_id
        JOIN teachers t ON t.teacher_id = r.teacher_id
        JOIN users tu ON tu.user_id = t.teacher_id
   LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
       WHERE (
             b.student_id = :myId
          OR (
            :myCode IS NOT NULL AND b.booking_id IN (
              SELECT bm.booking_id FROM booking_members bm WHERE bm.student_code = :myCode
            )
          )
       )
       ${presFilters.join(' ')}
       ORDER BY r.session_date DESC, s.start_time DESC
    `;
    const presRes = await conn.execute(presQuery, presBinds);

    // 3. Fetch counselling sessions (Metadata only — note columns never selected)
    const counselQuery = `
      SELECT cs.session_id, cs.session_date, cs.session_time,
             cs.appointment_date, cs.start_time, cs.status,
             cs.topic_category, cs.category, cs.title, cs.subject,
             tu.full_name AS teacher_name, cs.created_at, cs.follow_up_needed
        FROM counseling_sessions cs
        JOIN counseling_threads th ON th.thread_id = cs.thread_id
   LEFT JOIN teachers t ON t.teacher_id = th.teacher_id
   LEFT JOIN users tu ON tu.user_id = th.teacher_id
       WHERE th.student_id = :myId
       ORDER BY cs.session_date DESC, cs.session_time DESC
    `;
    const counselRes = await conn.execute(counselQuery, { myId: req.user.id });

    // 4. Fetch follow-up due dates
    let followUpRows = [];
    try {
      const followUpRes = await conn.execute(
        `SELECT fu.followup_id, fu.session_id, fu.subject, fu.description,
                fu.due_date, fu.priority, fu.status, fu.resolved_at,
                tu.full_name AS teacher_name
           FROM follow_ups fu
      LEFT JOIN users tu ON tu.user_id = fu.teacher_id
          WHERE fu.student_id = :myId
          ORDER BY fu.due_date ASC`,
        { myId: req.user.id }
      );
      followUpRows = followUpRes.rows;
    } catch (_) {}

    const { today: todayStr } = require('../lib/deadline').getDhakaDateAndTime();
    const allEvents = [];

    // Map presentations, deadlines, and published marks
    for (const r of presRes.rows) {
      const sDate = fmtDate(r.SESSION_DATE);
      const sStart = fmtTime(r.START_TIME);
      const sEnd = fmtTime(r.END_TIME);
      const presIso = `${sDate}T${(r.START_TIME || '09:00').padStart(5, '0')}:00`;

      // 1. Presentation event
      allEvents.push({
        id: `pres_${r.BOOKING_ID}`,
        type: 'presentation',
        title: `Presentation: ${r.COURSE_CODE} — ${r.TOPIC || r.COURSE_NAME}`,
        course: r.COURSE_CODE,
        date: sDate,
        time: `${sStart} - ${sEnd}`,
        datetime: presIso,
        timestamp: `${sDate} ${sStart}`,
        status: r.BOOKING_STATUS,
        semester: r.SEMESTER || null,
        examType: r.EXAM_TYPE || null,
        link_url: '/student/bookings.html',
        details: {
          token: r.TOKEN,
          room: r.ROOM_NUMBER,
          teacher: r.TEACHER_NAME,
          topic: r.TOPIC,
          type: r.BOOKING_TYPE,
          marks: r.MARKS_STATUS === 'published' && r.MARKS !== null ? Number(r.MARKS) : null,
        },
        badgeColor: r.BOOKING_STATUS === 'completed' || r.BOOKING_STATUS === 'attended'
          ? 'emerald'
          : r.BOOKING_STATUS === 'cancelled' || r.BOOKING_STATUS === 'no_show'
            ? 'rose'
            : 'blue',
      });

      // 2. Submission Deadline event
      if (r.SUBMISSION_DEADLINE) {
        const dDate = fmtDate(r.SUBMISSION_DEADLINE);
        const dTime = fmtTime(r.SUBMISSION_DEADLINE);
        const deadlineIso = new Date(r.SUBMISSION_DEADLINE).toISOString();
        const deadlinePassed = isDeadlinePassed(r.SUBMISSION_DEADLINE);
        const hasSubmitted = r.SUBMITTED_AT && r.IS_DRAFT !== 1;

        let subStatus = 'Not Submitted';
        let badgeColor = 'amber';
        if (r.SUB_HEADER_STATUS === 'revision_required') {
          subStatus = 'Revision Required';
          badgeColor = 'amber';
        } else if (hasSubmitted || r.SUB_HEADER_STATUS === 'submitted' || r.SUB_HEADER_STATUS === 'resubmitted') {
          subStatus = 'Submitted';
          badgeColor = 'emerald';
        } else if (r.SUB_HEADER_STATUS === 'under_review') {
          subStatus = 'Under Review';
          badgeColor = 'blue';
        } else if (r.SUB_HEADER_STATUS === 'reviewed' || r.SUB_HEADER_STATUS === 'completed') {
          subStatus = 'Completed';
          badgeColor = 'emerald';
        } else if (deadlinePassed) {
          subStatus = 'Missed';
          badgeColor = 'rose';
        } else {
          subStatus = 'Pending';
          badgeColor = 'amber';
        }

        allEvents.push({
          id: `deadline_${r.BOOKING_ID}`,
          type: 'submission_deadline',
          title: `Submission Deadline: ${r.COURSE_CODE} — ${r.COURSE_NAME}`,
          course: r.COURSE_CODE,
          date: dDate,
          time: dTime,
          datetime: deadlineIso,
          timestamp: `${dDate} ${dTime}`,
          status: subStatus,
          semester: r.SEMESTER || null,
          examType: r.EXAM_TYPE || null,
          link_url: '/student/bookings.html',
          details: {
            token: r.TOKEN,
            submittedAt: r.SUBMITTED_AT ? fmtTimestamp(r.SUBMITTED_AT) : null,
            isPassed: deadlinePassed,
          },
          badgeColor,
        });
      }

      // 3. Published Marks event
      if (r.MARKS_STATUS === 'published' && r.MARKS !== null) {
        const markDateVal = r.UPDATED_AT || r.SUBMITTED_AT || r.SESSION_DATE;
        const markIso = markDateVal ? new Date(markDateVal).toISOString() : presIso;
        const markDate = fmtDate(markDateVal);
        const markTime = fmtTime(markDateVal);

        allEvents.push({
          id: `marks_${r.BOOKING_ID}`,
          type: 'marks_published',
          title: `Marks Published: ${r.COURSE_CODE} (${r.MARKS}/100)`,
          course: r.COURSE_CODE,
          date: markDate,
          time: markTime,
          datetime: markIso,
          timestamp: `${markDate} ${markTime}`,
          status: 'Published',
          semester: r.SEMESTER || null,
          examType: r.EXAM_TYPE || null,
          link_url: '/student/history.html',
          details: {
            token: r.TOKEN,
            courseName: r.COURSE_NAME,
            marks: Number(r.MARKS),
            teacher: r.TEACHER_NAME,
          },
          badgeColor: 'emerald',
        });
      }
    }

    // 4. Counselling sessions
    for (const cs of counselRes.rows) {
      const cDateVal = cs.APPOINTMENT_DATE || cs.SESSION_DATE;
      const cTimeVal = cs.START_TIME || cs.SESSION_TIME || '10:00';
      const cDate = fmtDate(cDateVal);
      const cTime = fmtTime(cTimeVal);
      const cIso = `${cDate}T${cTimeVal.padStart(5, '0')}:00`;

      const rawCat = cs.TOPIC_CATEGORY || cs.CATEGORY;
      const cat = rawCat ? (rawCat.toLowerCase() === 'career guidance' ? 'Career Guidance' : rawCat) : '';
      const subj = cs.SUBJECT || cs.TITLE;
      let topicText = 'General Consultation';
      if (cat && subj && !subj.toLowerCase().includes(cat.toLowerCase())) {
        topicText = `${cat} — ${subj}`;
      } else {
        topicText = cat || subj || 'General Consultation';
      }

      let cBadge = 'blue';
      if (cs.STATUS === 'completed') cBadge = 'emerald';
      else if (cs.STATUS === 'declined' || cs.STATUS === 'cancelled' || cs.STATUS === 'no_show') cBadge = 'rose';
      else if (cs.STATUS === 'requested') cBadge = 'amber';

      allEvents.push({
        id: `counsel_${cs.SESSION_ID}`,
        type: 'counselling',
        title: `Counselling: ${topicText}`,
        course: null,
        date: cDate,
        time: cTime,
        datetime: cIso,
        timestamp: `${cDate} ${cTimeVal}`,
        status: cs.STATUS,
        link_url: '/student/counseling.html',
        details: {
          teacher: cs.TEACHER_NAME,
          title: cs.TITLE || cs.SUBJECT,
          followUpNeeded: cs.FOLLOW_UP_NEEDED === 1,
        },
        badgeColor: cBadge,
      });
    }

    // 5. Follow-ups
    for (const fu of followUpRows) {
      const fDate = fmtDate(fu.DUE_DATE);
      const fIso = `${fDate}T23:59:00`;
      let derivedStatus = fu.STATUS;
      let fBadge = 'amber';

      if (fu.STATUS === 'completed') {
        derivedStatus = 'completed';
        fBadge = 'emerald';
      } else if (fDate === todayStr) {
        derivedStatus = 'due_today';
        fBadge = 'amber';
      } else if (fDate && fDate < todayStr) {
        derivedStatus = 'overdue';
        fBadge = 'rose';
      } else {
        derivedStatus = 'pending';
        fBadge = 'blue';
      }

      allEvents.push({
        id: `followup_${fu.FOLLOWUP_ID}`,
        type: 'follow_up',
        title: `Follow-up Due: ${fu.SUBJECT}`,
        course: null,
        date: fDate,
        time: 'Due EOD',
        datetime: fIso,
        timestamp: `${fDate} 23:59`,
        status: derivedStatus,
        link_url: '/student/counseling.html',
        details: {
          teacher: fu.TEACHER_NAME,
          priority: fu.PRIORITY,
          description: fu.DESCRIPTION,
          resolvedAt: fu.RESOLVED_AT ? fmtTimestamp(fu.RESOLVED_AT) : null,
        },
        badgeColor: fBadge,
      });
    }

    // Apply Filters (from, to, type)
    let filtered = allEvents;
    if (type) {
      const allowedTypes = String(type).split(',').map((t) => t.trim().toLowerCase());
      filtered = filtered.filter((e) => allowedTypes.includes(e.type.toLowerCase()));
    }
    if (from) {
      const fromStr = String(from).trim();
      filtered = filtered.filter((e) => e.date >= fromStr || (e.datetime && e.datetime >= fromStr));
    }
    if (to) {
      const toStr = String(to).trim();
      filtered = filtered.filter((e) => e.date <= toStr || (e.datetime && e.datetime <= toStr));
    }

    // Sort chronologically
    if (order === 'asc') {
      filtered.sort((a, b) => new Date(a.datetime).getTime() - new Date(b.datetime).getTime());
    } else {
      // Default descending
      filtered.sort((a, b) => new Date(b.datetime).getTime() - new Date(a.datetime).getTime());
    }

    const totalCount = filtered.length;
    const paginated = filtered.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    return {
      events: paginated,
      totalCount,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(totalCount / limitNum) || 1,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load student timeline.'));

// -------------------------------------------------------------
// 16. GET /api/teacher/students/:studentId/profile-360
// Teacher 360-degree holistic student profile (TASK S9)
// -------------------------------------------------------------
const studentProfileHandler = handle(async (req, res) => {
  if (!requireRole(req, res, ['teacher', 'admin'])) return;

  const targetStudentId = Number(req.params.studentId);
  const data = await withConnection(async (conn) => {
    // 1. Fetch student info
    const stRes = await conn.execute(
      `SELECT s.student_id, s.student_code, s.department,
              u.full_name, u.email, u.phone, u.created_at
         FROM students s
         JOIN users u ON u.user_id = s.student_id
        WHERE s.student_id = :sid`,
      { sid: targetStudentId }
    );
    if (stRes.rows.length === 0) throw httpError(404, 'Student not found.');
    const st = stRes.rows[0];

    // 2. Relationship Verification for Teachers (Admins have global oversight)
    if (req.user.role === 'teacher') {
      const relCheck = await conn.execute(
        `SELECT 1 FROM dual WHERE EXISTS (
           -- Presentation session with this teacher
           SELECT 1 FROM rooms r
             JOIN slots s ON s.room_id = r.room_id
             JOIN bookings b ON b.slot_id = s.slot_id
            WHERE r.teacher_id = :myTeacherId
              AND (
                b.student_id = :sid
                OR b.booking_id IN (
                  SELECT bm.booking_id FROM booking_members bm WHERE bm.student_code = :code
                )
              )
         ) OR EXISTS (
           -- Course taught by this teacher where student has booked
           SELECT 1 FROM teacher_courses tc
            WHERE tc.teacher_id = :myTeacherId
              AND tc.course_id IN (
                SELECT r2.course_id
                  FROM rooms r2
                  JOIN slots s2 ON s2.room_id = r2.room_id
                  JOIN bookings b2 ON b2.slot_id = s2.slot_id
                 WHERE b2.student_id = :sid
                    OR b2.booking_id IN (
                      SELECT bm2.booking_id FROM booking_members bm2 WHERE bm2.student_code = :code
                    )
              )
         ) OR EXISTS (
           -- Counselling thread or session with this teacher
           SELECT 1 FROM counseling_threads th
            WHERE th.teacher_id = :myTeacherId AND th.student_id = :sid
         ) OR EXISTS (
           SELECT 1 FROM counseling_sessions cs
            WHERE cs.teacher_id = :myTeacherId
              AND cs.thread_id IN (
                SELECT th2.thread_id FROM counseling_threads th2 WHERE th2.student_id = :sid
              )
         )`,
        { myTeacherId: req.user.id, sid: targetStudentId, code: st.STUDENT_CODE }
      );

      if (relCheck.rows.length === 0) {
        throw httpError(403, 'You do not have an active academic or counselling relationship with this student.');
      }
    }

    // 3. Presentations (as leader or group member)
    const presRes = await conn.execute(
      `SELECT b.booking_id, b.token, b.booking_type, b.topic, b.status AS booking_status,
              r.room_number, r.session_date, s.start_time, s.end_time, r.teacher_id,
              c.course_name, c.course_code, tu.full_name AS teacher_name,
              ps.submission_id, ps.status AS sub_header_status, ps.marks, ps.marks_status, ps.submitted_at
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN teachers t ON t.teacher_id = r.teacher_id
         JOIN users tu ON tu.user_id = t.teacher_id
    LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
        WHERE b.student_id = :sid
           OR b.booking_id IN (
             SELECT bm.booking_id FROM booking_members bm WHERE bm.student_code = :code
           )
        ORDER BY r.session_date DESC, s.start_time DESC`,
      { sid: targetStudentId, code: st.STUDENT_CODE }
    );

    // 4. Counselling appointments — METADATA ONLY (Note columns NEVER selected)
    const counselRes = await conn.execute(
      `SELECT cs.session_id, th.teacher_id, cs.session_date, cs.session_time,
              cs.appointment_date, cs.start_time, cs.status,
              cs.topic_category, cs.category, cs.title, cs.subject,
              cs.follow_up_needed, tu.full_name AS teacher_name
         FROM counseling_sessions cs
         JOIN counseling_threads th ON th.thread_id = cs.thread_id
    LEFT JOIN teachers t ON t.teacher_id = th.teacher_id
    LEFT JOIN users tu ON tu.user_id = th.teacher_id
        WHERE th.student_id = :sid
        ORDER BY cs.session_date DESC, cs.session_time DESC`,
      { sid: targetStudentId }
    );

    const presentations = presRes.rows.map((p) => {
      // Only show marks this teacher gave (or admin sees all published marks)
      const isMyPresentation = req.user.role === 'admin' || p.TEACHER_ID === req.user.id;
      const marksGiven = isMyPresentation && p.MARKS_STATUS === 'published' && p.MARKS !== null
        ? Number(p.MARKS)
        : null;

      let subStatus = 'Not Submitted';
      if (p.SUB_HEADER_STATUS) subStatus = p.SUB_HEADER_STATUS;
      else if (p.SUBMITTED_AT) subStatus = 'submitted';

      return {
        bookingId: p.BOOKING_ID,
        token: p.TOKEN,
        courseName: p.COURSE_NAME,
        courseCode: p.COURSE_CODE,
        bookingType: p.BOOKING_TYPE,
        topic: p.TOPIC,
        status: p.BOOKING_STATUS,
        submissionStatus: subStatus,
        sessionDate: fmtDate(p.SESSION_DATE),
        time: `${fmtTime(p.START_TIME)} - ${fmtTime(p.END_TIME)}`,
        roomNumber: p.ROOM_NUMBER,
        teacherId: p.TEACHER_ID,
        teacherName: p.TEACHER_NAME,
        isMyCourse: p.TEACHER_ID === req.user.id,
        marks: marksGiven,
        submitted: Boolean(p.SUBMITTED_AT),
      };
    });

    // Counselling metadata only — private notes of other teachers never included
    const counselling = counselRes.rows.map((c) => ({
      sessionId: c.SESSION_ID,
      teacherId: c.TEACHER_ID,
      teacherName: c.TEACHER_NAME,
      isMySession: c.TEACHER_ID === req.user.id,
      sessionDate: fmtDate(c.APPOINTMENT_DATE || c.SESSION_DATE),
      time: fmtTime(c.START_TIME || c.SESSION_TIME),
      status: c.STATUS,
      topicCategory: c.SUBJECT || c.CATEGORY || c.TOPIC_CATEGORY || 'General Consultation',
      title: c.TITLE || c.SUBJECT || '',
      note: null,
      privateNote: null, // Strictly null: private notes never shown
      followUpNeeded: Number(c.FOLLOW_UP_NEEDED) === 1,
    }));

    // Summary stats
    const totalPres = presentations.length;
    const completedPres = presentations.filter((p) => p.status === 'completed').length;
    const scoredPres = presentations.filter((p) => p.marks !== null);
    const avgMarks = scoredPres.length > 0
      ? Number((scoredPres.reduce((sum, p) => sum + p.marks, 0) / scoredPres.length).toFixed(2))
      : null;

    const totalCounsel = counselling.length;
    const completedCounsel = counselling.filter((c) => c.status === 'completed').length;
    const pendingFollowups = counselling.filter((c) => c.followUpNeeded).length;

    return {
      student: {
        id: st.STUDENT_ID,
        name: st.FULL_NAME,
        studentCode: st.STUDENT_CODE,
        department: st.DEPARTMENT,
        email: st.EMAIL,
        phone: st.PHONE,
        joinedAt: fmtTimestamp(st.CREATED_AT),
      },
      stats: {
        totalPresentations: totalPres,
        completedPresentations: completedPres,
        averageMarks: avgMarks,
        totalCounseling: totalCounsel,
        completedCounseling: completedCounsel,
        pendingFollowups,
      },
      presentations,
      counselling,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load student profile.');

router.get('/api/teacher/students/:studentId/profile-360', studentProfileHandler);
router.get('/api/teacher/students/:studentId/profile', studentProfileHandler);

