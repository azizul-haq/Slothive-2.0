const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const oracledb = require('oracledb');
const ExcelJS = require('exceljs');
const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle, fmtDate, fmtTime } = require('../lib/http');
const { requireRole } = require('../middleware/requireRole');
const { destroyAllSessionsForUser } = require('../middleware/session');
const { logActivity, verifyAuditChain, formatTarget } = require('../lib/activityLog');
const { sanitizeForExcel, validateMagicBytes } = require('../lib/fileValidation');
const { notifyUser } = require('../lib/notify');
const password = require('../lib/password');
const { SUBMISSION_DIR } = require('../lib/submissionStorage');
const { deriveStatus, isDeadlinePassed, parseDeadline } = require('../lib/deadline');

const UPLOAD_ROOT = path.resolve(path.join(__dirname, '..', '..', 'public', 'uploads'));

function generateTempPassword(length = 12) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '!@#$%^&*';
  const allChars = upper + lower + digits + special;

  const pwd = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    special[crypto.randomInt(special.length)],
  ];

  for (let i = 4; i < length; i++) {
    pwd.push(allChars[crypto.randomInt(allChars.length)]);
  }

  for (let i = pwd.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [pwd[i], pwd[j]] = [pwd[j], pwd[i]];
  }

  return pwd.join('');
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim());
}

const USER_SELECT = `
  SELECT u.user_id, u.role, u.full_name, u.email, u.status, u.reset_attempt_count, u.reset_locked_until, u.must_change_password, u.is_verified`;

function mapUser(row, role) {
  const isLocked = (row.RESET_ATTEMPT_COUNT >= 5) || (row.RESET_LOCKED_UNTIL && new Date(row.RESET_LOCKED_UNTIL) > new Date()) || (row.STATUS === 'deactivated');
  const isVerified = Number(row.IS_VERIFIED ?? (role === 'student' ? 0 : 1)) === 1;
  const base = {
    id: row.USER_ID,
    name: row.FULL_NAME,
    email: row.EMAIL,
    status: row.STATUS,
    role: row.ROLE || role,
    mustChangePassword: Number(row.MUST_CHANGE_PASSWORD) === 1,
    failedAttempts: Number(row.RESET_ATTEMPT_COUNT || 0),
    isLocked: !!isLocked,
    lockedUntil: row.RESET_LOCKED_UNTIL ? new Date(row.RESET_LOCKED_UNTIL).toISOString() : null,
    isVerified,
    is_verified: isVerified ? 1 : 0,
  };
  if (role === 'student') {
    const hasIdCard = !!row.ID_CARD_PATH;
    const vStatus = row.VERIFICATION_STATUS || (hasIdCard ? 'pending' : 'no_id');
    return {
      ...base,
      code: row.STUDENT_CODE,
      batch: row.BATCH,
      department: row.DEPARTMENT,
      hasIdCard,
      has_id_card: hasIdCard,
      verificationStatus: vStatus,
      verification_status: vStatus,
      verificationNote: row.VERIFICATION_NOTE || null,
      verification_note: row.VERIFICATION_NOTE || null,
      verifiedBy: row.VERIFIED_BY || null,
      verifiedAt: row.VERIFIED_AT ? new Date(row.VERIFIED_AT).toISOString() : null,
      idCardPath: row.ID_CARD_PATH || null,
      noShowCount: Number(row.NO_SHOW_COUNT || 0),
    };
  }
  if (role === 'teacher') {
    return {
      ...base,
      code: row.TEACHER_CODE,
      department: row.DEPARTMENT,
      designation: row.DESIGNATION,
      hasIdCard: false,
      has_id_card: false,
      verificationStatus: 'approved',
      verification_status: 'approved',
    };
  }
  return {
    ...base,
    code: `ADM-${row.USER_ID}`,
    department: 'Administration',
    designation: 'Administrator',
    hasIdCard: false,
    has_id_card: false,
    verificationStatus: 'approved',
    verification_status: 'approved',
  };
}

router.get('/api/admin/users', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { role, search, department, batch, filter } = req.query;
  const isPendingFilter = filter === 'pending';
  const isLockedFilter = filter === 'locked';
  const targetRole = isPendingFilter ? 'student' : (isLockedFilter ? 'locked' : (role === 'teacher' ? 'teacher' : (role === 'admin' ? 'admin' : 'student')));

  const result = await withConnection(async (conn) => {
    // Total pending count across all students with an uploaded ID card awaiting review
    const pendingCountRes = await conn.execute(
      `SELECT COUNT(*) AS cnt
         FROM students s
        WHERE s.id_card_path IS NOT NULL
          AND s.verification_status = 'pending'`
    );
    const pendingCount = Number(pendingCountRes.rows[0].CNT || 0);

    // Total locked accounts count across all users
    const lockedCountRes = await conn.execute(
      `SELECT COUNT(*) AS cnt
         FROM users u
        WHERE u.reset_attempt_count >= 5
           OR (u.reset_locked_until IS NOT NULL AND u.reset_locked_until > SYSTIMESTAMP)
           OR u.status = 'deactivated'`
    );
    const lockedCount = Number(lockedCountRes.rows[0].CNT || 0);

    const binds = { search: search || null, dept: department || null };
    let rows;

    if (isLockedFilter) {
      rows = await conn.execute(
        `${USER_SELECT}, s.student_code, s.batch, COALESCE(s.department, t.department) AS department,
               s.id_card_path, s.verification_status, s.verification_note, s.verified_by, s.verified_at,
               (SELECT COUNT(*) FROM bookings b WHERE b.student_id = u.user_id AND b.status = 'no_show') AS no_show_count,
               t.teacher_code, t.designation
           FROM users u
           LEFT JOIN students s ON s.student_id = u.user_id
           LEFT JOIN teachers t ON t.teacher_id = u.user_id
          WHERE (u.reset_attempt_count >= 5 OR (u.reset_locked_until IS NOT NULL AND u.reset_locked_until > SYSTIMESTAMP) OR u.status = 'deactivated')
            AND (:search IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:search)||'%' OR LOWER(s.student_code) LIKE '%'||LOWER(:search)||'%' OR LOWER(t.teacher_code) LIKE '%'||LOWER(:search)||'%' OR LOWER(u.email) LIKE '%'||LOWER(:search)||'%')
          ORDER BY u.full_name`,
        { search: search || null }
      );
    } else if (targetRole === 'student') {
      binds.batch = batch || null;
      binds.pendingOnly = isPendingFilter ? 1 : 0;
      rows = await conn.execute(
        `${USER_SELECT}, s.student_code, s.batch, s.department, s.id_card_path, s.verification_status, s.verification_note, s.verified_by, s.verified_at,
               (SELECT COUNT(*) FROM bookings b WHERE b.student_id = u.user_id AND b.status = 'no_show') AS no_show_count
           FROM users u JOIN students s ON s.student_id = u.user_id
          WHERE (:search IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:search)||'%' OR LOWER(s.student_code) LIKE '%'||LOWER(:search)||'%' OR LOWER(u.email) LIKE '%'||LOWER(:search)||'%')
            AND (:dept IS NULL OR s.department = :dept)
            AND (:batch IS NULL OR s.batch = :batch)
            AND (:pendingOnly = 0 OR (s.id_card_path IS NOT NULL AND s.verification_status = 'pending'))
          ORDER BY u.full_name`,
        binds
      );
    } else if (targetRole === 'teacher') {
      rows = await conn.execute(
        `${USER_SELECT}, t.teacher_code, t.department, t.designation
           FROM users u JOIN teachers t ON t.teacher_id = u.user_id
          WHERE (:search IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:search)||'%' OR LOWER(t.teacher_code) LIKE '%'||LOWER(:search)||'%' OR LOWER(u.email) LIKE '%'||LOWER(:search)||'%')
            AND (:dept IS NULL OR t.department = :dept)
          ORDER BY u.full_name`,
        binds
      );
    } else {
      rows = await conn.execute(
        `${USER_SELECT}
           FROM users u
          WHERE u.role = 'admin'
            AND (:search IS NULL OR LOWER(u.full_name) LIKE '%'||LOWER(:search)||'%' OR LOWER(u.email) LIKE '%'||LOWER(:search)||'%')
          ORDER BY u.full_name`,
        { search: search || null }
      );
    }

    return {
      rows: rows.rows,
      pendingCount,
      lockedCount,
    };
  });

  sendJson(res, 200, {
    role: targetRole,
    users: result.rows.map((r) => mapUser(r, r.ROLE || targetRole)),
    pendingCount: result.pendingCount,
    pending: result.pendingCount,
    lockedCount: result.lockedCount,
    locked: result.lockedCount,
  });
}, 'Failed to load users.'));

router.post('/api/admin/users/create', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const body = await readJsonBody(req);
  const { name, email, role, department, student_code, studentCode, batch, teacher_code, teacherCode, designation, status } = body;

  const normalizedRole = (role || '').trim().toLowerCase();
  if (!['student', 'teacher', 'admin'].includes(normalizedRole)) {
    return sendError(res, 400, 'Role must be student, teacher, or admin.');
  }

  if (!name || typeof name !== 'string' || !name.trim()) {
    return sendError(res, 400, 'Full name is required.');
  }

  const normalizedEmail = (email || '').trim().toLowerCase();
  if (!isValidEmail(normalizedEmail)) {
    return sendError(res, 400, 'Invalid email format.');
  }

  const sCode = (studentCode || student_code || '').trim();
  const tCode = (teacherCode || teacher_code || '').trim();
  const dept = (department || '').trim();

  if (normalizedRole === 'student') {
    if (!sCode) return sendError(res, 400, 'Student code / ID is required for student accounts.');
    if (!dept) return sendError(res, 400, 'Department is required for student accounts.');
  }

  if (normalizedRole === 'teacher') {
    if (!dept) return sendError(res, 400, 'Department is required for faculty accounts.');
  }

  const tempPassword = generateTempPassword(12);
  const passwordHash = password.hash(tempPassword);
  const dummyAnswerHash = password.hash(crypto.randomBytes(16).toString('hex'));
  const userStatus = status === 'deactivated' ? 'deactivated' : 'active';

  const newUserId = await withConnection(async (conn) => {
    const emailCheck = await conn.execute(
      `SELECT user_id FROM users WHERE LOWER(email) = LOWER(:em)`,
      { em: normalizedEmail }
    );
    if (emailCheck.rows.length > 0) {
      throw httpError(409, 'An account with this email already exists.');
    }

    if (normalizedRole === 'student') {
      const codeCheck = await conn.execute(
        `SELECT student_id FROM students WHERE LOWER(student_code) = LOWER(:sc)`,
        { sc: sCode }
      );
      if (codeCheck.rows.length > 0) {
        throw httpError(409, 'A student with this student ID already exists.');
      }
    }

    const isVerified = normalizedRole === 'student'
      ? (body.is_verified === 1 || body.is_verified === true || body.isVerified === true ? 1 : 0)
      : 1;

    const insertUser = await conn.execute(
      `INSERT INTO users (
         role, email, password_hash, full_name, status,
         security_question_id, security_answer_hash, must_change_password, is_verified
       ) VALUES (
         :role, :email, :passwordHash, :fullName, :status,
         1, :dummyAnswerHash, 1, :isVerified
       ) RETURNING user_id INTO :outId`,
      {
        role: normalizedRole,
        email: normalizedEmail,
        passwordHash,
        fullName: name.trim(),
        status: userStatus,
        dummyAnswerHash,
        isVerified,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );

    const uid = insertUser.outBinds.outId[0];

    if (normalizedRole === 'student') {
      await conn.execute(
        `INSERT INTO students (student_id, student_code, batch, department, verification_status)
         VALUES (:id, :code, :batch, :dept, :vStatus)`,
        { id: uid, code: sCode, batch: (batch || '1').trim(), dept, vStatus: isVerified ? 'approved' : 'pending' }
      );
    } else if (normalizedRole === 'teacher') {
      await conn.execute(
        `INSERT INTO teachers (teacher_id, teacher_code, department, designation)
         VALUES (:id, :code, :dept, :desig)`,
        { id: uid, code: tCode || `TCH-${uid}`, dept, desig: designation ? designation.trim() : null }
      );
    }

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'User Created',
      action: `Created ${normalizedRole} account for ${name.trim()} (${normalizedEmail})`,
      entityType: 'user',
      entityId: uid,
    });

    await conn.commit();
    return uid;
  });

  sendJson(res, 201, {
    message: 'User account created successfully.',
    userId: newUserId,
    temporaryPassword: tempPassword,
  });
}, 'Failed to create user account.'));

router.post('/api/admin/users/:id/reset-password', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const targetId = Number(req.params.id);
  if (isNaN(targetId)) return sendError(res, 400, 'Invalid user ID.');

  if (req.user.id === targetId) {
    return sendError(res, 400, 'Admins cannot reset their own password via this endpoint; please use your profile page.');
  }

  const tempPassword = generateTempPassword(12);
  const passwordHash = password.hash(tempPassword);

  await withConnection(async (conn) => {
    const userRes = await conn.execute(
      `SELECT user_id, email, full_name, role, status FROM users WHERE user_id = :id`,
      { id: targetId }
    );
    if (userRes.rows.length === 0) throw httpError(404, 'User not found.');
    const targetUser = userRes.rows[0];

    await conn.execute(
      `UPDATE users
          SET password_hash = :h,
              must_change_password = 1,
              reset_attempt_count = 0,
              reset_locked_until = NULL,
              status = 'active',
              updated_at = SYSTIMESTAMP
        WHERE user_id = :id`,
      { h: passwordHash, id: targetId }
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Password Reset',
      action: `Reset password for user #${targetId} (${targetUser.EMAIL})`,
      entityType: 'user',
      entityId: targetId,
    });

    await conn.commit();
  });

  await destroyAllSessionsForUser(targetId);

  sendJson(res, 200, {
    message: 'Password reset successfully.',
    userId: targetId,
    temporaryPassword: tempPassword,
  });
}, 'Failed to reset password.'));

router.post('/api/admin/users/:id/unlock', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const targetId = Number(req.params.id);
  if (isNaN(targetId)) return sendError(res, 400, 'Invalid user ID.');

  await withConnection(async (conn) => {
    const userRes = await conn.execute(
      `SELECT user_id, email, full_name, role, status FROM users WHERE user_id = :id`,
      { id: targetId }
    );
    if (userRes.rows.length === 0) throw httpError(404, 'User not found.');
    const targetUser = userRes.rows[0];

    await conn.execute(
      `UPDATE users
          SET reset_attempt_count = 0,
              reset_locked_until = NULL,
              status = 'active',
              updated_at = SYSTIMESTAMP
        WHERE user_id = :id`,
      { id: targetId }
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Account Unlocked',
      action: `Unlocked account for user #${targetId} (${targetUser.EMAIL})`,
      entityType: 'user',
      entityId: targetId,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Account unlocked successfully.' });
}, 'Failed to unlock account.'));

router.get('/api/admin/users/:id/id-card', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const targetId = parseInt(req.params.id, 10);
  if (isNaN(targetId) || targetId <= 0) return sendError(res, 400, 'Invalid user ID.');

  const student = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT u.user_id, u.full_name, u.email, s.student_code, s.id_card_path
         FROM users u
         JOIN students s ON s.student_id = u.user_id
        WHERE u.user_id = :id`,
      { id: targetId }
    );
    return q.rows[0];
  });

  if (!student) return sendError(res, 404, 'Student not found.');
  if (!student.ID_CARD_PATH) return sendError(res, 404, 'No ID card uploaded for this student.');

  const rawPath = String(student.ID_CARD_PATH).trim();

  // Strict path traversal check
  if (rawPath.includes('..') || rawPath.includes('\0')) {
    return sendError(res, 400, 'Invalid file path: path traversal detected.');
  }

  const relPath = rawPath.replace(/^\/?(uploads\/)?/, '');
  const resolvedPath = path.resolve(UPLOAD_ROOT, relPath);

  if (!resolvedPath.startsWith(UPLOAD_ROOT + path.sep) && resolvedPath !== UPLOAD_ROOT) {
    return sendError(res, 400, 'Invalid file path: path traversal detected.');
  }

  if (!fs.existsSync(resolvedPath) || fs.statSync(resolvedPath).isDirectory()) {
    return sendError(res, 404, 'ID card file not found on disk.');
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const buffer = fs.readFileSync(resolvedPath);

  if (!validateMagicBytes(buffer, ext)) {
    return sendError(res, 400, 'Invalid file format or corrupted file content.');
  }

  const mimeTypes = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
  };
  const contentType = mimeTypes[ext] || 'application/octet-stream';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Cache-Control': 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buffer);
}, 'Failed to stream student ID card.'));

router.patch('/api/admin/users/:id/verify', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const targetId = parseInt(req.params.id, 10);
  if (isNaN(targetId) || targetId <= 0) return sendError(res, 400, 'Invalid user ID.');

  const body = await readJsonBody(req);
  const action = (body.action || '').trim().toLowerCase();
  const note = typeof body.note === 'string' ? body.note.trim() : '';

  if (!['approve', 'reject'].includes(action)) {
    return sendError(res, 400, 'Action must be "approve" or "reject".');
  }

  if (action === 'reject' && !note) {
    return sendError(res, 400, 'A note explaining the rejection reason is required.');
  }

  const result = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT u.user_id, u.full_name, u.email, u.is_verified, s.student_code, s.id_card_path, s.verification_status
         FROM users u
         JOIN students s ON s.student_id = u.user_id
        WHERE u.user_id = :id`,
      { id: targetId }
    );
    const targetStudent = q.rows[0];
    if (!targetStudent) {
      throw httpError(404, 'Student not found.');
    }

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    const newIsVerified = action === 'approve' ? 1 : 0;

    await conn.execute(
      `UPDATE students
          SET verification_status = :vStatus,
              verification_note = :vNote,
              verified_by = :vBy,
              verified_at = SYSTIMESTAMP
        WHERE student_id = :id`,
      {
        vStatus: newStatus,
        vNote: note || null,
        vBy: req.user.id,
        id: targetId,
      }
    );

    await conn.execute(
      `UPDATE users
          SET is_verified = :isVerif,
              updated_at = SYSTIMESTAMP
        WHERE user_id = :id`,
      {
        isVerif: newIsVerified,
        id: targetId,
      }
    );

    const notifMsg = action === 'approve'
      ? 'Your student ID card has been verified and approved.'
      : `Your student ID card verification was rejected: ${note}`;
    await notifyUser(conn, targetId, action === 'approve' ? 'id_verified' : 'id_rejected', notifMsg);

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: action === 'approve' ? 'ID Card Approved' : 'ID Card Rejected',
      action: action === 'approve'
        ? `Approved ID card verification for student ${targetStudent.FULL_NAME} (${targetStudent.STUDENT_CODE || targetStudent.EMAIL})`
        : `Rejected ID card verification for student ${targetStudent.FULL_NAME} (${targetStudent.STUDENT_CODE || targetStudent.EMAIL}): ${note}`,
      entityType: 'user',
      entityId: targetId,
    });

    await conn.commit();

    return {
      userId: targetId,
      action,
      verificationStatus: newStatus,
      isVerified: newIsVerified === 1,
      note: note || null,
    };
  });

  sendJson(res, 200, {
    message: `Student ID card verification ${action === 'approve' ? 'approved' : 'rejected'} successfully.`,
    ...result,
  });
}, 'Failed to verify student ID card.'));

router.get('/api/admin/rooms', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { status, teacher, maintenance, from, to, search } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

  const result = await withConnection(async (conn) => {
    // 1. Fetch blackout dates to match rooms
    const blackoutsResult = await conn.execute(
      `SELECT blackout_id, start_date, end_date, reason, room_id FROM blackout_dates`
    );
    const blackouts = blackoutsResult.rows;

    let whereClause = `WHERE 1=1`;
    const binds = {};

    if (status && status !== 'all') {
      whereClause += ` AND r.status = :status`;
      binds.status = status;
    }

    if (teacher) {
      const teacherNum = parseInt(teacher, 10);
      if (!isNaN(teacherNum)) {
        whereClause += ` AND r.teacher_id = :teacherId`;
        binds.teacherId = teacherNum;
      } else {
        whereClause += ` AND LOWER(u.full_name) LIKE '%'||LOWER(:teacherName)||'%'`;
        binds.teacherName = teacher.trim();
      }
    }

    if (maintenance === 'true' || maintenance === '1') {
      whereClause += ` AND r.is_maintenance = 1`;
    } else if (maintenance === 'false' || maintenance === '0') {
      whereClause += ` AND r.is_maintenance = 0`;
    }

    if (from) {
      whereClause += ` AND r.session_date >= TO_DATE(:fromDate, 'YYYY-MM-DD')`;
      binds.fromDate = from;
    }

    if (to) {
      whereClause += ` AND r.session_date <= TO_DATE(:toDate, 'YYYY-MM-DD')`;
      binds.toDate = to;
    }

    if (search && search.trim()) {
      whereClause += ` AND (
        LOWER(r.room_number) LIKE '%'||LOWER(:srch)||'%' OR
        LOWER(u.full_name) LIKE '%'||LOWER(:srch)||'%' OR
        LOWER(c.course_name) LIKE '%'||LOWER(:srch)||'%' OR
        LOWER(c.course_code) LIKE '%'||LOWER(:srch)||'%'
      )`;
      binds.srch = search.trim();
    }

    // Total Count
    const countQuery = `
      SELECT COUNT(*) AS total_count
        FROM rooms r
        JOIN courses c ON c.course_id = r.course_id
        JOIN teachers t ON t.teacher_id = r.teacher_id
        JOIN users u ON u.user_id = t.teacher_id
      ${whereClause}
    `;
    const countRes = await conn.execute(countQuery, binds);
    const total = Number(countRes.rows[0].TOTAL_COUNT || 0);

    // Paginated Rooms Query using Oracle 11g ROWNUM pagination
    const maxRow = page * limit;
    const minRow = (page - 1) * limit;

    const pagedBinds = { ...binds, maxRow, minRow };
    const pagedSql = `
      SELECT * FROM (
        SELECT inner_query.*, ROWNUM rnum FROM (
          SELECT r.room_id, r.room_number, r.session_date, r.start_time, r.end_time, r.slot_duration_min,
                 r.status, r.is_maintenance, r.maintenance_note, r.submission_deadline, r.created_at,
                 t.teacher_id, u.full_name AS teacher_name, u.email AS teacher_email,
                 c.course_id, c.course_name, c.course_code, c.department,
                 (SELECT COUNT(*) FROM slots s WHERE s.room_id = r.room_id) AS total_slots,
                 (SELECT COUNT(*) FROM slots s WHERE s.room_id = r.room_id AND s.status = 'booked') AS booked_slots
            FROM rooms r
            JOIN courses c ON c.course_id = r.course_id
            JOIN teachers t ON t.teacher_id = r.teacher_id
            JOIN users u ON u.user_id = t.teacher_id
          ${whereClause}
           ORDER BY r.session_date DESC, r.created_at DESC, r.room_id DESC
        ) inner_query
        WHERE ROWNUM <= :maxRow
      ) WHERE rnum > :minRow
    `;

    const rowsRes = await conn.execute(pagedSql, pagedBinds);

    const rooms = rowsRes.rows.map((r) => {
      const rDate = fmtDate(r.SESSION_DATE);
      const isMaint = Number(r.IS_MAINTENANCE) === 1;
      const totalSlots = Number(r.TOTAL_SLOTS || 0);
      const bookedSlots = Number(r.BOOKED_SLOTS || 0);
      const utilization = totalSlots > 0 ? Math.round((bookedSlots / totalSlots) * 100) : 0;

      // Check for matching blackout
      const blackout = blackouts.find((b) => {
        const bStart = fmtDate(b.START_DATE);
        const bEnd = fmtDate(b.END_DATE);
        const roomMatches = b.ROOM_ID === null || Number(b.ROOM_ID) === Number(r.ROOM_ID);
        return roomMatches && rDate >= bStart && rDate <= bEnd;
      });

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
        isMaintenance: isMaint,
        maintenanceNote: r.MAINTENANCE_NOTE || null,
        isBlackout: !!blackout,
        blackoutReason: blackout ? blackout.REASON : null,
        submissionDeadline: r.SUBMISSION_DEADLINE ? new Date(r.SUBMISSION_DEADLINE).toISOString() : null,
        createdAt: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString() : null,
        teacher: {
          id: r.TEACHER_ID,
          name: r.TEACHER_NAME,
          email: r.TEACHER_EMAIL,
        },
        course: {
          id: r.COURSE_ID,
          name: r.COURSE_NAME,
          code: r.COURSE_CODE,
          department: r.DEPARTMENT,
        },
        totalSlots,
        bookedSlots,
        utilization,
      };
    });

    return {
      rooms,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    };
  });

  sendJson(res, 200, result);
}, 'Failed to load admin rooms.'));

router.patch('/api/admin/rooms/:id/override', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const roomId = parseInt(req.params.id, 10);
  if (isNaN(roomId) || roomId <= 0) return sendError(res, 400, 'Invalid room ID.');

  const body = await readJsonBody(req);
  const { roomNumber, maintenance, note, cancelBookings } = body;

  const result = await withConnection(async (conn) => {
    // 1. Lock and fetch target room
    const roomRes = await conn.execute(
      `SELECT r.room_id, r.room_number, r.session_date, r.start_time, r.end_time, r.teacher_id,
              r.is_maintenance, r.maintenance_note, c.course_name, c.course_code
         FROM rooms r
         JOIN courses c ON c.course_id = r.course_id
        WHERE r.room_id = :id FOR UPDATE`,
      { id: roomId }
    );
    if (roomRes.rows.length === 0) {
      throw httpError(404, 'Room not found.');
    }
    const currentRoom = roomRes.rows[0];

    const actionsTaken = [];

    // 2. Room number update if provided
    if (roomNumber !== undefined) {
      const newRoomNum = String(roomNumber).trim();
      if (!newRoomNum) throw httpError(400, 'Room number cannot be empty.');

      if (newRoomNum.toLowerCase() !== currentRoom.ROOM_NUMBER.toLowerCase()) {
        // Conflict check on same date and time
        const conflict = await conn.execute(
          `SELECT room_id FROM rooms
            WHERE LOWER(room_number) = LOWER(:rn)
              AND status = 'active'
              AND session_date = :sDate
              AND start_time < :en AND end_time > :st
              AND room_id != :id`,
          {
            rn: newRoomNum,
            sDate: currentRoom.SESSION_DATE,
            st: currentRoom.START_TIME,
            en: currentRoom.END_TIME,
            id: roomId,
          }
        );
        if (conflict.rows.length > 0) {
          throw httpError(409, `Room ${newRoomNum} is already scheduled for an overlapping time on this date.`);
        }

        await conn.execute(
          `UPDATE rooms SET room_number = :rn WHERE room_id = :id`,
          { rn: newRoomNum, id: roomId }
        );
        actionsTaken.push(`Renamed room from "${currentRoom.ROOM_NUMBER}" to "${newRoomNum}"`);
      }
    }

    let affectedBookingsCount = 0;

    // 3. Maintenance update if provided
    if (maintenance !== undefined) {
      const setMaint = !!maintenance;
      const maintNote = note ? String(note).trim() : null;

      if (setMaint) {
        await conn.execute(
          `UPDATE rooms SET is_maintenance = 1, maintenance_note = :note WHERE room_id = :id`,
          { note: maintNote, id: roomId }
        );

        // Find all active confirmed bookings in this room
        const activeBookings = await conn.execute(
          `SELECT b.booking_id, b.student_id, b.token, b.slot_id, u.full_name, u.email
             FROM bookings b
             JOIN slots s ON s.slot_id = b.slot_id
             JOIN users u ON u.user_id = b.student_id
            WHERE s.room_id = :id AND b.status = 'confirmed'`,
          { id: roomId }
        );
        affectedBookingsCount = activeBookings.rows.length;

        if (cancelBookings) {
          for (const b of activeBookings.rows) {
            await conn.execute(
              `UPDATE bookings SET status = 'cancelled' WHERE booking_id = :bid`,
              { bid: b.BOOKING_ID }
            );
            await conn.execute(
              `UPDATE slots SET status = 'open' WHERE slot_id = :sid`,
              { sid: b.SLOT_ID }
            );

            const notifMsg = `Your booking (${b.TOKEN}) in room ${currentRoom.ROOM_NUMBER} on ${fmtDate(currentRoom.SESSION_DATE)} was cancelled because the room was placed under maintenance${maintNote ? ': ' + maintNote : '.'}`;
            await notifyUser(conn, b.STUDENT_ID, 'booking_cancelled', notifMsg);
          }

          await notifyUser(
            conn,
            currentRoom.TEACHER_ID,
            'room_maintenance',
            `Room ${currentRoom.ROOM_NUMBER} (${currentRoom.COURSE_NAME}) on ${fmtDate(currentRoom.SESSION_DATE)} was placed under maintenance by admin. ${affectedBookingsCount} active booking(s) were cancelled.`
          );

          actionsTaken.push(`Enabled maintenance (cancelled ${affectedBookingsCount} active booking(s))`);
        } else {
          // Keep bookings active but notify students
          for (const b of activeBookings.rows) {
            const notifMsg = `Notice: Room ${currentRoom.ROOM_NUMBER} on ${fmtDate(currentRoom.SESSION_DATE)} for booking (${b.TOKEN}) has been marked for maintenance${maintNote ? ': ' + maintNote : '.'}`;
            await notifyUser(conn, b.STUDENT_ID, 'room_maintenance', notifMsg);
          }
          actionsTaken.push(`Enabled maintenance (${affectedBookingsCount} booking(s) kept active)`);
        }
      } else {
        await conn.execute(
          `UPDATE rooms SET is_maintenance = 0, maintenance_note = NULL WHERE room_id = :id`,
          { id: roomId }
        );
        actionsTaken.push(`Disabled maintenance`);
      }
    }

    if (actionsTaken.length === 0) {
      actionsTaken.push('No changes requested');
    }

    // 4. Activity log
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Room Override',
      action: `Admin override on room #${roomId} (${currentRoom.ROOM_NUMBER}): ${actionsTaken.join('; ')}`,
      entityType: 'room',
      entityId: roomId,
    });

    await conn.commit();

    return {
      roomId,
      actionsTaken,
      affectedBookings: affectedBookingsCount,
    };
  });

  sendJson(res, 200, {
    message: 'Room override applied successfully.',
    ...result,
  });
}, 'Failed to override room.'));

router.get('/api/admin/blackouts', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const rows = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT b.blackout_id, b.start_date, b.end_date, b.reason, b.room_id, b.created_at,
              u.full_name AS created_by_name,
              r.room_number, c.course_name
         FROM blackout_dates b
         JOIN users u ON u.user_id = b.created_by
    LEFT JOIN rooms r ON r.room_id = b.room_id
    LEFT JOIN courses c ON c.course_id = r.course_id
        ORDER BY b.start_date DESC, b.blackout_id DESC`
    );

    return q.rows.map((row) => ({
      id: row.BLACKOUT_ID,
      startDate: fmtDate(row.START_DATE),
      endDate: fmtDate(row.END_DATE),
      reason: row.REASON,
      roomId: row.ROOM_ID || null,
      roomNumber: row.ROOM_NUMBER || null,
      courseName: row.COURSE_NAME || null,
      scope: row.ROOM_ID ? `Room ${row.ROOM_NUMBER}` : 'All Rooms (Campus-wide)',
      createdByName: row.CREATED_BY_NAME,
      createdAt: row.CREATED_AT ? new Date(row.CREATED_AT).toISOString() : null,
    }));
  });

  sendJson(res, 200, { blackouts: rows });
}, 'Failed to load blackout dates.'));

router.post('/api/admin/blackouts', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const body = await readJsonBody(req);
  const { startDate, endDate, reason, roomId } = body;

  if (!startDate || !endDate || !reason) {
    return sendError(res, 400, 'startDate, endDate, and reason are required.');
  }

  const sDate = String(startDate).trim();
  const eDate = String(endDate).trim();
  const rsn = String(reason).trim();

  if (!/^\d{4}-\d{2}-\d{2}$/.test(sDate) || !/^\d{4}-\d{2}-\d{2}$/.test(eDate)) {
    return sendError(res, 400, 'Dates must be in YYYY-MM-DD format.');
  }

  if (eDate < sDate) {
    return sendError(res, 400, 'End date must be on or after start date.');
  }

  if (!rsn) {
    return sendError(res, 400, 'Reason is required.');
  }

  const targetRoomId = roomId ? parseInt(roomId, 10) : null;

  const createdId = await withConnection(async (conn) => {
    if (targetRoomId) {
      const roomCheck = await conn.execute(
        `SELECT room_id FROM rooms WHERE room_id = :id`,
        { id: targetRoomId }
      );
      if (roomCheck.rows.length === 0) {
        throw httpError(404, 'Specified room does not exist.');
      }
    }

    const ins = await conn.execute(
      `INSERT INTO blackout_dates (blackout_id, start_date, end_date, reason, room_id, created_by)
       VALUES (seq_blackout_dates.NEXTVAL, TO_DATE(:sDate, 'YYYY-MM-DD'), TO_DATE(:eDate, 'YYYY-MM-DD'), :rsn, :roomId, :userId)
       RETURNING blackout_id INTO :outId`,
      {
        sDate,
        eDate,
        rsn,
        roomId: targetRoomId,
        userId: req.user.id,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const id = ins.outBinds.outId[0];

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Blackout Created',
      action: `Created blackout date ${sDate} to ${eDate} (${targetRoomId ? `Room #${targetRoomId}` : 'All Rooms'}): ${rsn}`,
      entityType: 'blackout',
      entityId: id,
    });

    await conn.commit();
    return id;
  });

  sendJson(res, 201, {
    message: 'Blackout date created successfully.',
    blackout: {
      id: createdId,
      startDate: sDate,
      endDate: eDate,
      reason: rsn,
      roomId: targetRoomId,
    },
  });
}, 'Failed to create blackout date.'));

router.del('/api/admin/blackouts/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const blackoutId = parseInt(req.params.id, 10);
  if (isNaN(blackoutId) || blackoutId <= 0) return sendError(res, 400, 'Invalid blackout ID.');

  await withConnection(async (conn) => {
    const bCheck = await conn.execute(
      `SELECT blackout_id, reason, start_date, end_date FROM blackout_dates WHERE blackout_id = :id`,
      { id: blackoutId }
    );
    if (bCheck.rows.length === 0) {
      throw httpError(404, 'Blackout date not found.');
    }
    const b = bCheck.rows[0];

    await conn.execute(`DELETE FROM blackout_dates WHERE blackout_id = :id`, { id: blackoutId });

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Blackout Deleted',
      action: `Deleted blackout date #${blackoutId} (${fmtDate(b.START_DATE)} to ${fmtDate(b.END_DATE)}): ${b.REASON}`,
      entityType: 'blackout',
      entityId: blackoutId,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Blackout date removed successfully.' });
}, 'Failed to delete blackout date.'));

router.get('/api/admin/facets', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT department, NULL AS batch FROM (SELECT DISTINCT department FROM students WHERE department IS NOT NULL)
       UNION SELECT department, NULL FROM (SELECT DISTINCT department FROM teachers WHERE department IS NOT NULL)
       UNION SELECT NULL, batch FROM (SELECT DISTINCT batch FROM students WHERE batch IS NOT NULL)`
    )
  );
  const departments = [];
  const batches = [];
  for (const r of rows.rows) {
    if (r.DEPARTMENT && !departments.includes(r.DEPARTMENT)) departments.push(r.DEPARTMENT);
    if (r.BATCH && !batches.includes(r.BATCH)) batches.push(r.BATCH);
  }
  sendJson(res, 200, { departments: departments.sort(), batches: batches.sort() });
}, 'Failed to load facets.'));

router.patch('/api/admin/users/:id/status', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const targetId = Number(req.params.id);
  if (isNaN(targetId)) return sendError(res, 400, 'Invalid user ID.');

  const { status } = await readJsonBody(req);
  if (!['active', 'deactivated'].includes(status)) return sendError(res, 400, 'status must be active or deactivated.');

  if (status === 'deactivated' && req.user.id === targetId) {
    return sendError(res, 400, 'You cannot deactivate your own administrative account.');
  }

  await withConnection(async (conn) => {
    const targetUserRes = await conn.execute(
      `SELECT role, status FROM users WHERE user_id = :id`,
      { id: targetId }
    );
    if (targetUserRes.rows.length === 0) throw httpError(404, 'User not found.');
    const targetUser = targetUserRes.rows[0];

    if (status === 'deactivated' && targetUser.ROLE === 'admin') {
      const activeAdminCountRes = await conn.execute(
        `SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND status = 'active'`
      );
      const activeAdmins = Number(activeAdminCountRes.rows[0].C);
      if (activeAdmins <= 1) {
        throw httpError(409, 'Cannot deactivate the last remaining active administrator.');
      }
    }

    await conn.execute(`UPDATE users SET status = :status, updated_at = SYSTIMESTAMP WHERE user_id = :id`, { status, id: targetId });
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Profile Updated',
      action: `Set user #${targetId} status to ${status}`,
      entityType: 'user', entityId: targetId,
    });
    await conn.commit();
  });

  if (status === 'deactivated') await destroyAllSessionsForUser(targetId);
  sendJson(res, 200, { message: `User ${status}.` });
}, 'Failed to update user status.'));

router.patch('/api/admin/users/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const targetId = Number(req.params.id);
  if (isNaN(targetId)) return sendError(res, 400, 'Invalid user ID.');

  const { fullName, email, role, studentCode, batch, department, teacherCode, designation } = await readJsonBody(req);

  await withConnection(async (conn) => {
    const targetUserRes = await conn.execute(
      `SELECT role, status FROM users WHERE user_id = :id`,
      { id: targetId }
    );
    if (targetUserRes.rows.length === 0) throw httpError(404, 'User not found.');
    const targetUser = targetUserRes.rows[0];

    // Demotion guard rails
    if (role && role !== 'admin' && targetUser.ROLE === 'admin') {
      if (req.user.id === targetId) {
        throw httpError(400, 'You cannot demote your own administrative account.');
      }
      const activeAdminCountRes = await conn.execute(
        `SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND status = 'active'`
      );
      const activeAdmins = Number(activeAdminCountRes.rows[0].C);
      if (activeAdmins <= 1) {
        throw httpError(409, 'Cannot demote the last remaining active administrator.');
      }
    }

    if (fullName || email || (role && ['student', 'teacher', 'admin'].includes(role))) {
      await conn.execute(
        `UPDATE users
            SET full_name = COALESCE(:fn, full_name),
                email = COALESCE(:em, email),
                role = COALESCE(:rl, role),
                updated_at = SYSTIMESTAMP
          WHERE user_id = :id`,
        { fn: fullName || null, em: email || null, rl: role || null, id: targetId }
      );
    }
    if (studentCode || batch || department) {
      await conn.execute(
        `UPDATE students SET student_code = COALESCE(:code, student_code), batch = COALESCE(:batch, batch),
                department = COALESCE(:dept, department) WHERE student_id = :id`,
        { code: studentCode || null, batch: batch || null, dept: department || null, id: targetId }
      );
    }
    if (teacherCode || department || designation) {
      await conn.execute(
        `UPDATE teachers SET teacher_code = COALESCE(:code, teacher_code), department = COALESCE(:dept, department),
                designation = COALESCE(:desig, designation) WHERE teacher_id = :id`,
        { code: teacherCode || null, dept: department || null, desig: designation || null, id: targetId }
      );
    }
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Profile Updated',
      action: `Edited user #${targetId}`, entityType: 'user', entityId: targetId,
    });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'User updated.' });
}, 'Failed to update user.'));

router.get('/api/admin/teachers/:id/courses', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT c.course_id, c.course_code, c.course_name, c.department,
              CASE WHEN tc.teacher_id IS NULL THEN 0 ELSE 1 END AS assigned
         FROM courses c
         LEFT JOIN teacher_courses tc ON tc.course_id = c.course_id AND tc.teacher_id = :id
        WHERE c.is_deleted = 0
        ORDER BY c.course_name`,
      { id: req.params.id }
    )
  );
  sendJson(res, 200, { courses: rows.rows.map((r) => ({
    id: r.COURSE_ID, code: r.COURSE_CODE, name: r.COURSE_NAME, department: r.DEPARTMENT, assigned: !!r.ASSIGNED,
  })) });
}, 'Failed to load teacher courses.'));

router.post('/api/admin/teachers/:id/courses', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { courseId } = await readJsonBody(req);
  if (!courseId) return sendError(res, 400, 'courseId is required.');

  await withConnection(async (conn) => {
    const dupe = await conn.execute(
      `SELECT 1 FROM teacher_courses WHERE teacher_id = :tid AND course_id = :cid`,
      { tid: req.params.id, cid: courseId }
    );
    if (dupe.rows.length === 0) {
      await conn.execute(
        `INSERT INTO teacher_courses (teacher_id, course_id) VALUES (:tid, :cid)`,
        { tid: req.params.id, cid: courseId }
      );
      await logActivity(conn, {
        actorUserId: req.user.id, activityType: 'Course Assigned',
        action: `Assigned course #${courseId} to teacher #${req.params.id}`,
        entityType: 'course', entityId: Number(courseId),
      });
    }
    await conn.commit();
  });

  sendJson(res, 201, { message: 'Course assigned.' });
}, 'Failed to assign course.'));

router.del('/api/admin/teachers/:id/courses/:courseId', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  await withConnection(async (conn) => {
    await conn.execute(
      `DELETE FROM teacher_courses WHERE teacher_id = :tid AND course_id = :cid`,
      { tid: req.params.id, cid: req.params.courseId }
    );
    await logActivity(conn, {
      actorUserId: req.user.id, activityType: 'Course Unassigned',
      action: `Unassigned course #${req.params.courseId} from teacher #${req.params.id}`,
      entityType: 'course', entityId: Number(req.params.courseId),
    });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Course unassigned.' });
}, 'Failed to unassign course.'));

router.get('/api/admin/bookings', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { status, teacher, course, date, search } = req.query;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT b.booking_id, b.token, b.status, b.booking_type,
              su.full_name AS student_name, tu.full_name AS teacher_name,
              r.room_number, c.course_name, s.start_time, s.end_time, r.session_date
         FROM bookings b
         JOIN slots s ON s.slot_id = b.slot_id
         JOIN rooms r ON r.room_id = s.room_id
         JOIN courses c ON c.course_id = r.course_id
         JOIN users su ON su.user_id = b.student_id
         JOIN teachers t ON t.teacher_id = r.teacher_id
         JOIN users tu ON tu.user_id = t.teacher_id
        WHERE (:status IS NULL OR b.status = :status)
          AND (:teacher IS NULL OR t.teacher_id = :teacher)
          AND (:course IS NULL OR c.course_id = :course)
          AND (:dt IS NULL OR r.session_date = TO_DATE(:dt, 'YYYY-MM-DD'))
          AND (:q IS NULL OR LOWER(su.full_name) LIKE '%'||LOWER(:q)||'%'
                          OR LOWER(tu.full_name) LIKE '%'||LOWER(:q)||'%'
                          OR LOWER(b.token) LIKE '%'||LOWER(:q)||'%'
                          OR LOWER(r.room_number) LIKE '%'||LOWER(:q)||'%')
        ORDER BY r.session_date DESC, s.start_time DESC`,
      { status: status || null, teacher: teacher || null, course: course || null, dt: date || null, q: (search || '').trim() || null }
    )
  );
  sendJson(res, 200, { bookings: rows.rows.map((r) => ({
    id: r.BOOKING_ID, token: r.TOKEN, status: r.STATUS, type: r.BOOKING_TYPE,
    studentName: r.STUDENT_NAME, teacherName: r.TEACHER_NAME, roomNumber: r.ROOM_NUMBER,
    courseName: r.COURSE_NAME, date: fmtDate(r.SESSION_DATE), startTime: fmtTime(r.START_TIME), endTime: fmtTime(r.END_TIME),
  })) });
}, 'Failed to load bookings.'));

router.get('/api/admin/analytics/summary', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const summary = await withConnection(async (conn) => {
    const totals = await conn.execute(`
      SELECT
        (SELECT COUNT(DISTINCT student_id) FROM students) AS students,
        (SELECT COUNT(DISTINCT teacher_id) FROM teachers) AS teachers,
        (SELECT COUNT(DISTINCT room_id) FROM rooms WHERE status='active') AS activeRooms,
        (SELECT COUNT(DISTINCT course_id) FROM courses WHERE is_deleted=0) AS courses,
        (SELECT COUNT(DISTINCT booking_id) FROM bookings) AS bookings,
        (SELECT COUNT(DISTINCT booking_id) FROM bookings WHERE status='confirmed') AS confirmedBookings
      FROM dual`);
    const byStatus = await conn.execute(`SELECT status, COUNT(DISTINCT booking_id) AS cnt FROM bookings GROUP BY status`);
    const topRooms = await conn.execute(`
      SELECT r.room_number, COUNT(DISTINCT b.booking_id) AS cnt FROM rooms r
        LEFT JOIN slots s ON s.room_id = r.room_id
        LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
       GROUP BY r.room_number ORDER BY cnt DESC`);
    return {
      totals: totals.rows[0],
      byStatus: byStatus.rows.map((r) => ({ status: r.STATUS, count: r.CNT })),
      topRooms: topRooms.rows.slice(0, 10).map((r) => ({ room: r.ROOM_NUMBER, bookings: r.CNT })),
    };
  });
  sendJson(res, 200, summary);
}, 'Failed to load analytics.'));

// GET /api/admin/dashboard/alerts
const adminDashboardAlertsHandler = handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const todayStr = fmtDate(new Date());
  const cutoffDate = fmtDate(new Date(Date.now() - 7 * 86400000));
  const now = new Date();
  const in24h = new Date(Date.now() + 24 * 60 * 60 * 1000);

  // Run cheap COUNT(DISTINCT ...) queries in parallel across pool connections — no join inflation
  const [
    pendingRes,
    maintRes,
    sessionsRes,
    followupsRes,
    deadlinesRes,
    lockedRes,
    blackoutsRes,
  ] = await Promise.allSettled([
    // 1. Pending student ID card verifications (matches users.html?filter=pending)
    withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT COUNT(DISTINCT s.student_id) AS cnt
           FROM students s
           JOIN users u ON u.user_id = s.student_id
          WHERE s.id_card_path IS NOT NULL
            AND s.verification_status = 'pending'
            AND u.status != 'deactivated'`
      );
      return Number(r.rows[0]?.CNT || 0);
    }),

    // 2. Rooms currently under maintenance mode
    withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT COUNT(DISTINCT r.room_id) AS cnt
           FROM rooms r
          WHERE r.is_maintenance = 1`
      );
      return Number(r.rows[0]?.CNT || 0);
    }),

    // 3. Presentation rooms/sessions scheduled for today
    withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT COUNT(DISTINCT r.room_id) AS cnt
           FROM rooms r
          WHERE r.session_date = TO_DATE(:today, 'YYYY-MM-DD')
            AND r.status = 'active'`,
        { today: todayStr }
      );
      return Number(r.rows[0]?.CNT || 0);
    }),

    // 4. Overdue counseling follow-up requests (> 7 days unresolved, matches counseling.html?filter=overdue)
    withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT COUNT(DISTINCT cs.session_id) AS cnt
           FROM counseling_sessions cs
          WHERE cs.follow_up_needed = 1
            AND cs.status NOT IN ('completed', 'cancelled')
            AND (cs.session_date < TO_DATE(:cutoff, 'YYYY-MM-DD') OR (cs.session_date IS NULL AND cs.created_at < SYSTIMESTAMP - INTERVAL '7' DAY))`,
        { cutoff: cutoffDate }
      );
      return Number(r.rows[0]?.CNT || 0);
    }),

    // 5. Deliverables with submission deadline in next 24 hours
    withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT COUNT(DISTINCT b.booking_id) AS cnt
           FROM bookings b
           JOIN slots s ON s.slot_id = b.slot_id
           JOIN rooms r ON r.room_id = s.room_id
          WHERE b.status != :cancelledStatus
            AND r.submission_deadline >= :nowDate
            AND r.submission_deadline <= :in24hDate`,
        { cancelledStatus: 'cancelled', nowDate: now, in24hDate: in24h }
      );
      return Number(r.rows[0]?.CNT || 0);
    }),

    // 6. Locked user accounts (exceeded failed attempts, lock window, or deactivated)
    withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT COUNT(DISTINCT u.user_id) AS cnt
           FROM users u
          WHERE u.reset_attempt_count >= :maxAttempts
             OR (u.reset_locked_until IS NOT NULL AND u.reset_locked_until > :nowDate)
             OR u.status = :deactivatedStatus`,
        { maxAttempts: 5, nowDate: now, deactivatedStatus: 'deactivated' }
      );
      return Number(r.rows[0]?.CNT || 0);
    }),

    // 7. Blackout dates active today
    withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT COUNT(DISTINCT bd.blackout_id) AS cnt
           FROM blackout_dates bd
          WHERE bd.start_date <= TO_DATE(:today, 'YYYY-MM-DD')
            AND bd.end_date >= TO_DATE(:today, 'YYYY-MM-DD')`,
        { today: todayStr }
      );
      return Number(r.rows[0]?.CNT || 0);
    }),
  ]);

  const alerts = {
    pendingVerifications: pendingRes.status === 'fulfilled' ? pendingRes.value : 0,
    roomsInMaintenance: maintRes.status === 'fulfilled' ? maintRes.value : 0,
    sessionsToday: sessionsRes.status === 'fulfilled' ? sessionsRes.value : 0,
    overdueFollowUps: followupsRes.status === 'fulfilled' ? followupsRes.value : 0,
    deadlinesIn24h: deadlinesRes.status === 'fulfilled' ? deadlinesRes.value : 0,
    lockedAccounts: lockedRes.status === 'fulfilled' ? lockedRes.value : 0,
    activeBlackoutsToday: blackoutsRes.status === 'fulfilled' ? blackoutsRes.value : 0,
  };

  const errors = {};
  if (pendingRes.status === 'rejected') errors.pendingVerifications = pendingRes.reason?.message || 'Error';
  if (maintRes.status === 'rejected') errors.roomsInMaintenance = maintRes.reason?.message || 'Error';
  if (sessionsRes.status === 'rejected') errors.sessionsToday = sessionsRes.reason?.message || 'Error';
  if (followupsRes.status === 'rejected') errors.overdueFollowUps = followupsRes.reason?.message || 'Error';
  if (deadlinesRes.status === 'rejected') errors.deadlinesIn24h = deadlinesRes.reason?.message || 'Error';
  if (lockedRes.status === 'rejected') errors.lockedAccounts = lockedRes.reason?.message || 'Error';
  if (blackoutsRes.status === 'rejected') errors.activeBlackoutsToday = blackoutsRes.reason?.message || 'Error';

  if (Object.keys(errors).length > 0) {
    alerts._errors = errors;
  }

  sendJson(res, 200, alerts);
}, 'Failed to load dashboard alerts.');

router.get('/api/admin/dashboard/alerts', adminDashboardAlertsHandler);

// GET /api/admin/dashboard/stats & /api/admin/dashboard
const adminDashboardStatsHandler = handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const todayStr = fmtDate(new Date());
  const cutoffDate = fmtDate(new Date(Date.now() - 7 * 86400000));

  const stats = await withConnection(async (conn) => {
    const r = await conn.execute(`
      SELECT
        (SELECT COUNT(DISTINCT student_id) FROM students) AS students,
        (SELECT COUNT(DISTINCT teacher_id) FROM teachers) AS teachers,
        (SELECT COUNT(DISTINCT room_id) FROM rooms WHERE status = 'active') AS active_rooms,
        (SELECT COUNT(DISTINCT course_id) FROM courses WHERE is_deleted = 0) AS courses,
        (SELECT COUNT(DISTINCT booking_id) FROM bookings) AS bookings,
        (SELECT COUNT(DISTINCT booking_id) FROM bookings WHERE status = 'confirmed') AS confirmed_bookings,
        (SELECT COUNT(DISTINCT s.student_id)
           FROM students s
           JOIN users u ON u.user_id = s.student_id
          WHERE s.id_card_path IS NOT NULL
            AND s.verification_status = 'pending'
            AND u.status != 'deactivated') AS pending_verifications,
        (SELECT COUNT(DISTINCT cs.session_id)
           FROM counseling_sessions cs
          WHERE cs.follow_up_needed = 1
            AND cs.status NOT IN ('completed', 'cancelled')
            AND (cs.session_date < TO_DATE(:cutoff, 'YYYY-MM-DD') OR (cs.session_date IS NULL AND cs.created_at < SYSTIMESTAMP - INTERVAL '7' DAY))) AS overdue_followups
      FROM dual
    `, { cutoff: cutoffDate });

    const row = r.rows[0];
    return {
      totals: {
        students: Number(row.STUDENTS || 0),
        teachers: Number(row.TEACHERS || 0),
        activeRooms: Number(row.ACTIVE_ROOMS || 0),
        courses: Number(row.COURSES || 0),
        bookings: Number(row.BOOKINGS || 0),
        confirmedBookings: Number(row.CONFIRMED_BOOKINGS || 0),
        pendingVerifications: Number(row.PENDING_VERIFICATIONS || 0),
        overdueFollowUps: Number(row.OVERDUE_FOLLOWUPS || 0),
      },
      alerts: {
        pendingVerifications: Number(row.PENDING_VERIFICATIONS || 0),
        overdueFollowUps: Number(row.OVERDUE_FOLLOWUPS || 0),
      },
    };
  });

  sendJson(res, 200, stats);
}, 'Failed to load dashboard stats.');

router.get('/api/admin/dashboard/stats', adminDashboardStatsHandler);
router.get('/api/admin/dashboard', adminDashboardStatsHandler);
router.get('/api/admin/dashboard/summary', adminDashboardStatsHandler);

function buildActivityFilters(query) {
  const { role, activityType, search, from, to, module } = query;
  const whereClauses = [];
  const binds = {};

  if (role && role.trim()) {
    whereClauses.push(`LOWER(u.role) = :role`);
    binds.role = role.trim().toLowerCase();
  }

  if (activityType && activityType.trim()) {
    whereClauses.push(`LOWER(al.activity_type) = :activityType`);
    binds.activityType = activityType.trim().toLowerCase();
  }

  if (module && module.trim()) {
    whereClauses.push(`LOWER(al.entity_type) = :module`);
    binds.module = module.trim().toLowerCase();
  }

  if (search && search.trim()) {
    whereClauses.push(
      `(LOWER(u.full_name) LIKE :search OR LOWER(u.email) LIKE :search OR LOWER(al.action) LIKE :search OR LOWER(al.entity_type) LIKE :search OR LOWER(al.activity_type) LIKE :search)`
    );
    binds.search = `%${search.trim().toLowerCase()}%`;
  }

  if (from && from.trim()) {
    whereClauses.push(`al.created_at >= TO_DATE(:fromDate, 'YYYY-MM-DD')`);
    binds.fromDate = from.trim();
  }

  if (to && to.trim()) {
    whereClauses.push(`al.created_at < TO_DATE(:toDate, 'YYYY-MM-DD') + 1`);
    binds.toDate = to.trim();
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  return { whereSql, binds };
}

function toCsvField(val) {
  if (val == null) return '""';
  const str = String(val);
  const sanitized = sanitizeForExcel(str);
  return `"${sanitized.replace(/"/g, '""')}"`;
}

const adminActivityLogHandler = handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const minRow = (page - 1) * limit;
  const maxRow = page * limit;

  const { whereSql, binds } = buildActivityFilters(req.query);

  const result = await withConnection(async (conn) => {
    const countRes = await conn.execute(
      `SELECT COUNT(*) AS total
         FROM activity_log al
         LEFT JOIN users u ON u.user_id = al.actor_user_id
        ${whereSql}`,
      binds
    );
    const total = Number(countRes.rows[0].TOTAL || 0);

    const pageBinds = { ...binds, minRow, maxRow };
    const rowsRes = await conn.execute(
      `SELECT * FROM (
         SELECT inner_q.*, ROWNUM AS rnum FROM (
           SELECT al.log_id, al.activity_type, al.action, al.entity_type, al.entity_id,
                  al.created_at, al.prev_hash, al.row_hash, al.chain_seq,
                  u.user_id AS actor_id, u.full_name AS actor_name, u.email AS actor_email, u.role AS actor_role
             FROM activity_log al
             LEFT JOIN users u ON u.user_id = al.actor_user_id
            ${whereSql}
            ORDER BY al.created_at DESC, al.log_id DESC
         ) inner_q
         WHERE ROWNUM <= :maxRow
       )
       WHERE rnum > :minRow`,
      pageBinds
    );

    return { total, rows: rowsRes.rows };
  });

  const items = result.rows.map((r) => ({
    id: r.LOG_ID,
    chainSeq: r.CHAIN_SEQ != null ? Number(r.CHAIN_SEQ) : null,
    activityType: r.ACTIVITY_TYPE || r.ENTITY_TYPE || 'Activity',
    description: r.ACTION,
    entityType: r.ENTITY_TYPE,
    entityId: r.ENTITY_ID != null ? Number(r.ENTITY_ID) : null,
    target: formatTarget(r.ENTITY_TYPE, r.ENTITY_ID),
    createdAt: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString() : null,
    userId: r.ACTOR_ID != null ? Number(r.ACTOR_ID) : null,
    userName: r.ACTOR_NAME || 'System',
    userEmail: r.ACTOR_EMAIL || null,
    role: r.ACTOR_ROLE || null,
    rowHash: r.ROW_HASH || null,
    prevHash: r.PREV_HASH || null,
  }));

  sendJson(res, 200, { items, entries: items, page, limit, total: result.total });
}, 'Failed to load activity log.');

router.get('/api/admin/activity-log', adminActivityLogHandler);
router.get('/api/admin/activity', adminActivityLogHandler);

const adminActivityExportHandler = handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { whereSql, binds } = buildActivityFilters(req.query);

  const rows = await withConnection(async (conn) => {
    const resRows = await conn.execute(
      `SELECT * FROM (
         SELECT al.chain_seq, al.created_at, u.full_name AS actor_name, u.email AS actor_email,
                u.role AS actor_role, al.activity_type, al.action, al.entity_type, al.entity_id,
                al.row_hash, al.prev_hash
           FROM activity_log al
           LEFT JOIN users u ON u.user_id = al.actor_user_id
          ${whereSql}
          ORDER BY al.created_at DESC, al.log_id DESC
       ) WHERE ROWNUM <= 10000`,
      binds
    );
    return resRows.rows;
  });

  const headers = [
    'Sequence',
    'Timestamp (UTC)',
    'Actor Name',
    'Actor Email',
    'Role',
    'Activity Type',
    'Action Description',
    'Target',
    'Row Hash',
    'Previous Hash',
  ];

  const csvLines = [headers.map((h) => `"${h}"`).join(',')];

  for (const r of rows) {
    const targetStr = formatTarget(r.ENTITY_TYPE, r.ENTITY_ID);
    const line = [
      toCsvField(r.CHAIN_SEQ != null ? r.CHAIN_SEQ : ''),
      toCsvField(r.CREATED_AT ? new Date(r.CREATED_AT).toISOString() : ''),
      toCsvField(r.ACTOR_NAME || 'System'),
      toCsvField(r.ACTOR_EMAIL || ''),
      toCsvField(r.ACTOR_ROLE || ''),
      toCsvField(r.ACTIVITY_TYPE || ''),
      toCsvField(r.ACTION || ''),
      toCsvField(targetStr),
      toCsvField(r.ROW_HASH || ''),
      toCsvField(r.PREV_HASH || ''),
    ].join(',');
    csvLines.push(line);
  }

  const filenameDate = new Date().toISOString().slice(0, 10);
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="activity-log-${filenameDate}.csv"`,
  });
  res.end(csvLines.join('\r\n'));
}, 'Failed to export activity log.');

router.get('/api/admin/activity-log/export', adminActivityExportHandler);
router.get('/api/admin/activity/export', adminActivityExportHandler);

const adminActivityVerifyHandler = handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const result = await withConnection((conn) => verifyAuditChain(conn));
  sendJson(res, 200, result);
}, 'Failed to verify activity log integrity.');

router.get('/api/admin/activity-log/verify', adminActivityVerifyHandler);
router.get('/api/admin/activity/verify', adminActivityVerifyHandler);

const REPORT_TYPES = ['workload', 'room-usage', 'teacher-activity', 'student-history', 'course-wise', 'daily', 'monthly'];

function validateReportParams(type, startDate, endDate) {
  if (!REPORT_TYPES.includes(type)) {
    throw httpError(400, `Invalid report type "${type}". Allowed types: ${REPORT_TYPES.join(', ')}.`);
  }

  let s = null;
  let e = null;

  if (startDate) {
    const sStr = String(startDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sStr)) {
      throw httpError(400, 'Invalid startDate format. Expected YYYY-MM-DD.');
    }
    s = new Date(sStr);
    if (isNaN(s.getTime())) throw httpError(400, 'Invalid startDate.');
  }

  if (endDate) {
    const eStr = String(endDate).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eStr)) {
      throw httpError(400, 'Invalid endDate format. Expected YYYY-MM-DD.');
    }
    e = new Date(eStr);
    if (isNaN(e.getTime())) throw httpError(400, 'Invalid endDate.');
  }

  if (startDate && endDate) {
    const sStr = String(startDate).trim();
    const eStr = String(endDate).trim();
    if (sStr > eStr) {
      throw httpError(400, 'startDate cannot be after endDate.');
    }
    const diffDays = Math.ceil((e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays > 366) {
      throw httpError(400, 'Date range cannot exceed 366 days.');
    }
  }

  return {
    sDate: startDate ? String(startDate).trim() : null,
    eDate: endDate ? String(endDate).trim() : null,
  };
}

async function getReportData(conn, type, { startDate, endDate, filters = {} }) {
  const { sDate, eDate } = validateReportParams(type, startDate, endDate);
  const binds = {};

  let sql = '';

  switch (type) {
    case 'workload': {
      let deptCond = '';
      if (filters && filters.department && filters.department !== 'all') {
        deptCond = `AND LOWER(t.department) = LOWER(:dept)`;
        binds.dept = String(filters.department).trim();
      }
      let rDateCond = '';
      let csDateCond = '';
      if (sDate && eDate) {
        rDateCond = `AND r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        csDateCond = `AND cs.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND cs.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
        binds.eDate = eDate;
      } else if (sDate) {
        rDateCond = `AND r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        csDateCond = `AND cs.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
      } else if (eDate) {
        rDateCond = `AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        csDateCond = `AND cs.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.eDate = eDate;
      }

      sql = `
        SELECT u.full_name AS teacher_name,
               t.teacher_code,
               t.department,
               t.designation,
               (SELECT COUNT(DISTINCT r.room_id)
                  FROM rooms r
                 WHERE r.teacher_id = t.teacher_id ${rDateCond}) AS sessions_created,
               (SELECT COUNT(DISTINCT r.room_id)
                  FROM rooms r
                 WHERE r.teacher_id = t.teacher_id
                   AND (r.session_date < TRUNC(SYSDATE) OR (r.session_date = TRUNC(SYSDATE) AND r.end_time < TO_CHAR(SYSDATE, 'HH24:MI')))
                   ${rDateCond}) AS sessions_completed,
               (SELECT COUNT(DISTINCT ps.submission_id)
                  FROM presentation_submissions ps
                  JOIN bookings b ON b.booking_id = ps.booking_id
                  JOIN slots sl ON sl.slot_id = b.slot_id
                  JOIN rooms r ON r.room_id = sl.room_id
                 WHERE r.teacher_id = t.teacher_id
                   AND ps.status IN ('reviewed', 'completed')
                   ${rDateCond}) AS submissions_reviewed,
               (SELECT COUNT(DISTINCT ps.submission_id)
                  FROM presentation_submissions ps
                  JOIN bookings b ON b.booking_id = ps.booking_id
                  JOIN slots sl ON sl.slot_id = b.slot_id
                  JOIN rooms r ON r.room_id = sl.room_id
                 WHERE r.teacher_id = t.teacher_id
                   AND (ps.feedback IS NOT NULL OR ps.feedback_strengths IS NOT NULL OR ps.marks IS NOT NULL)
                   ${rDateCond}) AS feedback_given,
               (SELECT COUNT(DISTINCT ps.submission_id)
                  FROM presentation_submissions ps
                  JOIN bookings b ON b.booking_id = ps.booking_id
                  JOIN slots sl ON sl.slot_id = b.slot_id
                  JOIN rooms r ON r.room_id = sl.room_id
                 WHERE r.teacher_id = t.teacher_id
                   AND ps.status IN ('submitted', 'resubmitted')
                   AND (ps.marks IS NULL OR ps.marks_status = 'draft')
                   ${rDateCond}) AS evaluations_pending,
               (SELECT COUNT(DISTINCT cs.session_id)
                  FROM counseling_sessions cs
                 WHERE cs.teacher_id = t.teacher_id
                   AND cs.status = 'completed'
                   ${csDateCond}) AS counseling_sessions,
               (SELECT ROUND(NVL(COUNT(DISTINCT cs.session_id) * 0.5, 0), 1)
                   FROM counseling_sessions cs
                  WHERE cs.teacher_id = t.teacher_id
                    AND cs.status = 'completed'
                    ) AS contact_hours,
               (SELECT COUNT(DISTINCT cs.session_id)
                  FROM counseling_sessions cs
                 WHERE cs.teacher_id = t.teacher_id
                   AND cs.status IN ('requested', 'confirmed', 'scheduled')
                   ${csDateCond}) AS pending_appointments,
               (SELECT COUNT(DISTINCT fu.followup_id)
                  FROM follow_ups fu
                 WHERE fu.teacher_id = t.teacher_id
                   AND fu.status = 'pending') AS followups_due
          FROM teachers t
          JOIN users u ON u.user_id = t.teacher_id
         WHERE u.status != 'deactivated'
           ${deptCond}
         ORDER BY u.full_name ASC
      `;
      break;
    }
    case 'room-usage': {
      let whereClause = '';
      if (sDate && eDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
        binds.eDate = eDate;
      } else if (sDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
      } else if (eDate) {
        whereClause = `WHERE r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.eDate = eDate;
      }
      sql = `SELECT r.room_number, c.course_name, r.session_date, COUNT(DISTINCT b.booking_id) AS bookings
               FROM rooms r
               JOIN courses c ON c.course_id = r.course_id
               LEFT JOIN slots s ON s.room_id = r.room_id
               LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
              ${whereClause}
              GROUP BY r.room_number, c.course_name, r.session_date
              ORDER BY r.session_date DESC, r.room_number ASC`;
      break;
    }
    case 'teacher-activity': {
      let roomJoinCond = '';
      if (sDate && eDate) {
        roomJoinCond = `AND r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
        binds.eDate = eDate;
      } else if (sDate) {
        roomJoinCond = `AND r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
      } else if (eDate) {
        roomJoinCond = `AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.eDate = eDate;
      }
      sql = `SELECT u.full_name AS teacher, COUNT(DISTINCT r.room_id) AS rooms, COUNT(DISTINCT b.booking_id) AS bookings
               FROM teachers t
               JOIN users u ON u.user_id = t.teacher_id
               LEFT JOIN rooms r ON r.teacher_id = t.teacher_id ${roomJoinCond}
               LEFT JOIN slots s ON s.room_id = r.room_id
               LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
              GROUP BY u.full_name
              ORDER BY u.full_name ASC`;
      break;
    }
    case 'student-history': {
      let whereClause = '';
      if (sDate && eDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
        binds.eDate = eDate;
      } else if (sDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
      } else if (eDate) {
        whereClause = `WHERE r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.eDate = eDate;
      }
      sql = `SELECT u.full_name AS student, b.token, b.status, b.topic, r.session_date
               FROM bookings b
               JOIN users u ON u.user_id = b.student_id
               JOIN slots s ON s.slot_id = b.slot_id
               JOIN rooms r ON r.room_id = s.room_id
              ${whereClause}
              ORDER BY r.session_date DESC, s.start_time ASC, b.booking_id DESC`;
      break;
    }
    case 'course-wise': {
      let roomJoinCond = '';
      if (sDate && eDate) {
        roomJoinCond = `AND r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
        binds.eDate = eDate;
      } else if (sDate) {
        roomJoinCond = `AND r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
      } else if (eDate) {
        roomJoinCond = `AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.eDate = eDate;
      }
      sql = `SELECT c.course_name, COUNT(DISTINCT b.booking_id) AS bookings
               FROM courses c
               LEFT JOIN rooms r ON r.course_id = c.course_id ${roomJoinCond}
               LEFT JOIN slots s ON s.room_id = r.room_id
               LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
              GROUP BY c.course_name
              ORDER BY c.course_name ASC`;
      break;
    }
    case 'daily': {
      let whereClause = '';
      if (sDate && eDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
        binds.eDate = eDate;
      } else if (sDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
      } else if (eDate) {
        whereClause = `WHERE r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.eDate = eDate;
      }
      sql = `SELECT r.session_date, COUNT(DISTINCT b.booking_id) AS bookings
               FROM rooms r
               LEFT JOIN slots s ON s.room_id = r.room_id
               LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
              ${whereClause}
              GROUP BY r.session_date
              ORDER BY r.session_date DESC`;
      break;
    }
    case 'monthly': {
      let whereClause = '';
      if (sDate && eDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD') AND r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
        binds.eDate = eDate;
      } else if (sDate) {
        whereClause = `WHERE r.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
        binds.sDate = sDate;
      } else if (eDate) {
        whereClause = `WHERE r.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
        binds.eDate = eDate;
      }
      sql = `SELECT TO_CHAR(r.session_date, 'YYYY-MM') AS month, COUNT(DISTINCT b.booking_id) AS bookings
               FROM rooms r
               LEFT JOIN slots s ON s.room_id = r.room_id
               LEFT JOIN bookings b ON b.slot_id = s.slot_id AND b.status != 'cancelled'
              ${whereClause}
              GROUP BY TO_CHAR(r.session_date, 'YYYY-MM')
              ORDER BY month DESC`;
      break;
    }
  }

  const result = await conn.execute(sql, binds);
  const columns = result.metaData.map((c) => c.name);

  const rows = result.rows.map((row) => {
    const formatted = {};
    for (const col of columns) {
      const val = row[col];
      if (val instanceof Date) {
        formatted[col] = fmtDate(val);
      } else if (val === null || val === undefined) {
        formatted[col] = '';
      } else {
        formatted[col] = val;
      }
    }
    return formatted;
  });

  return { columns, rows, total: rows.length };
}

function csvCellNeutralized(value) {
  if (value === null || value === undefined) return '""';
  let str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

// GET /api/admin/reports/:type/preview
router.get('/api/admin/reports/:type/preview', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { type } = req.params;
  const { startDate, endDate, page = 1, limit = 25 } = req.query;

  const result = await withConnection(async (conn) => {
    return getReportData(conn, type, { startDate, endDate, filters: req.query });
  });

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
  const offset = (pageNum - 1) * limitNum;
  const paginatedRows = result.rows.slice(offset, offset + limitNum);

  sendJson(res, 200, {
    columns: result.columns,
    rows: paginatedRows,
    page: pageNum,
    limit: limitNum,
    total: result.total,
    totalPages: Math.ceil(result.total / limitNum) || 1,
  });
}, 'Failed to preview report.'));

// Explicit GET /api/admin/reports/workload
router.get('/api/admin/reports/workload', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { startDate, endDate, page = 1, limit = 25 } = req.query;

  const result = await withConnection(async (conn) => {
    return getReportData(conn, 'workload', { startDate, endDate, filters: req.query });
  });

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
  const offset = (pageNum - 1) * limitNum;
  const paginatedRows = result.rows.slice(offset, offset + limitNum);

  sendJson(res, 200, {
    columns: result.columns,
    rows: paginatedRows,
    page: pageNum,
    limit: limitNum,
    total: result.total,
    totalPages: Math.ceil(result.total / limitNum) || 1,
  });
}, 'Failed to preview workload report.'));

// GET /api/admin/reports/:type/export
router.get('/api/admin/reports/:type/export', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { type } = req.params;
  const { startDate, endDate, format = 'csv' } = req.query;

  const result = await withConnection(async (conn) => {
    const data = await getReportData(conn, type, { startDate, endDate, filters: req.query });

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Report Exported',
      action: `Admin exported report "${type}" (${format.toUpperCase()})${startDate && endDate ? ` for range ${startDate} to ${endDate}` : ''}`,
      entityType: 'report',
    });
    await conn.commit();

    return data;
  });

  const { columns, rows } = result;

  if (String(format).toLowerCase() === 'xlsx') {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'SlotHive 2.0';
    workbook.lastModifiedBy = 'SlotHive 2.0 Admin';
    workbook.created = new Date();
    workbook.modified = new Date();

    const worksheet = workbook.addWorksheet(type, {
      views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }],
    });

    worksheet.columns = columns.map((col) => {
      const headerTitle = col.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase());
      return {
        header: headerTitle,
        key: col,
        width: Math.max(14, headerTitle.length + 4),
      };
    });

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

    for (const r of rows) {
      const rowObj = {};
      for (const col of columns) {
        rowObj[col] = sanitizeForExcel(r[col]);
      }
      const addedRow = worksheet.addRow(rowObj);
      addedRow.height = 22;
      addedRow.alignment = { vertical: 'middle' };

      if (columns.includes('STATUS')) {
        const statusCell = addedRow.getCell('STATUS');
        const sVal = String(r.STATUS || '').toLowerCase();
        if (sVal === 'confirmed' || sVal === 'completed') {
          statusCell.font = { color: { argb: 'FF10B981' }, bold: true };
        } else if (sVal === 'cancelled') {
          statusCell.font = { color: { argb: 'FFEF4444' }, bold: true };
        } else if (sVal === 'pending') {
          statusCell.font = { color: { argb: 'FFF59E0B' }, bold: true };
        }
      }
    }

    // Auto column width adjustment based on content
    worksheet.columns.forEach((column) => {
      let maxLen = column.header ? column.header.length : 10;
      column.eachCell({ includeEmpty: true }, (cell) => {
        const cellLen = cell.value ? String(cell.value).length : 0;
        if (cellLen > maxLen) maxLen = cellLen;
      });
      column.width = Math.min(45, Math.max(14, maxLen + 3));
    });

    worksheet.autoFilter = {
      from: 'A1',
      to: `${String.fromCharCode(64 + Math.max(1, columns.length))}${Math.max(1, rows.length + 1)}`,
    };

    const filename = `${type}-report_${fmtDate(new Date())}.xlsx`;
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
    });
    await workbook.xlsx.write(res);
  } else {
    // CSV output
    const lines = [columns.join(',')];
    for (const row of rows) {
      lines.push(columns.map((col) => csvCellNeutralized(row[col])).join(','));
    }

    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${type}-report.csv"`,
    });
    res.end(lines.join('\n'));
  }
}, 'Failed to export report.'));

// =============================================================
// Admin Submissions & Deliverables Management
// =============================================================

async function fetchAdminSubmissions(conn, filters = {}) {
  const { department, course, room, status, from, to, search, deadline24h, filter } = filters;

  let sql = `
    SELECT b.booking_id, b.student_id AS leader_user_id, b.booking_type, b.topic, b.token, b.status AS booking_status,
           r.room_id, r.room_number, r.session_date, r.start_time AS room_start_time, r.end_time AS room_end_time,
           r.submission_deadline,
           s.slot_id, s.start_time AS slot_start_time, s.end_time AS slot_end_time,
           c.course_id, c.course_name, c.course_code, c.department AS course_department,
           u.full_name AS student_name, u.email AS student_email, st.department AS student_department,
           st.student_code,
           tu.full_name AS teacher_name,
           ps.submission_id, ps.is_draft, ps.video_link, ps.notes, ps.submitted_at, ps.updated_at
      FROM bookings b
      JOIN slots s ON s.slot_id = b.slot_id
      JOIN rooms r ON r.room_id = s.room_id
      JOIN courses c ON c.course_id = r.course_id
      JOIN teachers t ON t.teacher_id = r.teacher_id
      JOIN users tu ON tu.user_id = t.teacher_id
      JOIN users u ON u.user_id = b.student_id
      LEFT JOIN students st ON st.student_id = b.student_id
      LEFT JOIN presentation_submissions ps ON ps.booking_id = b.booking_id
     WHERE b.status != 'cancelled'
  `;
  const binds = {};

  if (deadline24h === 'true' || deadline24h === true || filter === 'deadline24h') {
    sql += ` AND r.submission_deadline >= :dlNow AND r.submission_deadline <= :dlIn24h`;
    binds.dlNow = new Date();
    binds.dlIn24h = new Date(Date.now() + 24 * 60 * 60 * 1000);
  }

  if (department && department !== 'all') {
    sql += ` AND (LOWER(c.department) = LOWER(:dept) OR LOWER(st.department) = LOWER(:dept))`;
    binds.dept = String(department).trim();
  }
  if (course && course !== 'all') {
    sql += ` AND c.course_id = :courseId`;
    binds.courseId = Number(course);
  }
  if (room && room !== 'all') {
    sql += ` AND r.room_id = :roomId`;
    binds.roomId = Number(room);
  }
  if (from) {
    sql += ` AND r.session_date >= TO_DATE(:dtFrom, 'YYYY-MM-DD')`;
    binds.dtFrom = String(from).trim().substring(0, 10);
  }
  if (to) {
    sql += ` AND r.session_date <= TO_DATE(:dtTo, 'YYYY-MM-DD')`;
    binds.dtTo = String(to).trim().substring(0, 10);
  }
  if (search) {
    const qStr = `%${String(search).trim().toLowerCase()}%`;
    sql += ` AND (
      LOWER(u.full_name) LIKE :q1 OR
      LOWER(u.email) LIKE :q2 OR
      LOWER(st.student_code) LIKE :q3 OR
      LOWER(b.token) LIKE :q4 OR
      LOWER(b.topic) LIKE :q5 OR
      LOWER(r.room_number) LIKE :q6 OR
      LOWER(c.course_name) LIKE :q7 OR
      LOWER(c.course_code) LIKE :q8
    )`;
    binds.q1 = qStr; binds.q2 = qStr; binds.q3 = qStr; binds.q4 = qStr;
    binds.q5 = qStr; binds.q6 = qStr; binds.q7 = qStr; binds.q8 = qStr;
  }

  sql += ` ORDER BY r.session_date DESC, s.start_time ASC, b.booking_id DESC`;

  const qRes = await conn.execute(sql, binds);
  const rows = qRes.rows;

  // Group members lookup
  const groupBookingIds = rows.filter((r) => r.BOOKING_TYPE === 'group').map((r) => r.BOOKING_ID);
  const membersByBooking = {};
  if (groupBookingIds.length > 0) {
    const placeholders = groupBookingIds.map((_, i) => `:gbid${i}`).join(',');
    const gBinds = {};
    groupBookingIds.forEach((id, i) => { gBinds[`gbid${i}`] = id; });
    const mRes = await conn.execute(
      `SELECT booking_id, student_code, student_name FROM booking_members WHERE booking_id IN (${placeholders})`,
      gBinds
    );
    for (const m of mRes.rows) {
      (membersByBooking[m.BOOKING_ID] ||= []).push({ code: m.STUDENT_CODE, name: m.STUDENT_NAME });
    }
  }

  // Submission files lookup
  const subIds = rows.filter((r) => r.SUBMISSION_ID).map((r) => r.SUBMISSION_ID);
  const filesBySub = {};
  if (subIds.length > 0) {
    const placeholders = subIds.map((_, i) => `:sfid${i}`).join(',');
    const sBinds = {};
    subIds.forEach((id, i) => { sBinds[`sfid${i}`] = id; });
    const fRes = await conn.execute(
      `SELECT file_id, submission_id, original_name, stored_name, file_size, mime_type, uploaded_at
         FROM submission_files
        WHERE submission_id IN (${placeholders})
        ORDER BY file_id ASC`,
      sBinds
    );
    for (const f of fRes.rows) {
      const ext = path.extname(f.ORIGINAL_NAME || '').toUpperCase().replace('.', '') || 'FILE';
      (filesBySub[f.SUBMISSION_ID] ||= []).push({
        fileId: f.FILE_ID,
        submissionId: f.SUBMISSION_ID,
        originalName: f.ORIGINAL_NAME,
        storedName: f.STORED_NAME,
        fileSize: f.FILE_SIZE,
        mimeType: f.MIME_TYPE,
        extension: ext,
        uploadedAt: f.UPLOADED_AT ? new Date(f.UPLOADED_AT).toISOString() : null,
      });
    }
  }

  let items = rows.map((r) => {
    const mems = membersByBooking[r.BOOKING_ID] || [];
    const files = filesBySub[r.SUBMISSION_ID] || [];
    const complianceStatus = deriveStatus(r, r.SUBMISSION_DEADLINE);
    const totalFileSize = files.reduce((acc, f) => acc + (f.fileSize || 0), 0);
    const fileTypes = [...new Set(files.map((f) => f.extension))];

    return {
      bookingId: r.BOOKING_ID,
      submissionId: r.SUBMISSION_ID || null,
      bookingType: r.BOOKING_TYPE,
      token: r.TOKEN,
      topic: r.TOPIC,
      bookingStatus: r.BOOKING_STATUS,
      student: {
        id: r.LEADER_USER_ID,
        name: r.STUDENT_NAME,
        email: r.STUDENT_EMAIL,
        code: r.STUDENT_CODE || '',
        department: r.STUDENT_DEPARTMENT || '',
      },
      groupMembers: mems,
      displayName: r.BOOKING_TYPE === 'group' && mems.length > 0
        ? `${r.STUDENT_NAME} +${mems.length}`
        : r.STUDENT_NAME,
      course: {
        id: r.COURSE_ID,
        code: r.COURSE_CODE,
        name: r.COURSE_NAME,
        department: r.COURSE_DEPARTMENT || '',
      },
      room: {
        id: r.ROOM_ID,
        roomNumber: r.ROOM_NUMBER,
        sessionDate: fmtDate(r.SESSION_DATE),
        startTime: fmtTime(r.SLOT_START_TIME),
        endTime: fmtTime(r.SLOT_END_TIME),
      },
      teacher: {
        name: r.TEACHER_NAME,
      },
      deadline: r.SUBMISSION_DEADLINE ? new Date(r.SUBMISSION_DEADLINE).toISOString() : null,
      isDeadlinePassed: isDeadlinePassed(r.SUBMISSION_DEADLINE),
      submittedAt: r.SUBMITTED_AT ? new Date(r.SUBMITTED_AT).toISOString() : null,
      updatedAt: r.UPDATED_AT ? new Date(r.UPDATED_AT).toISOString() : null,
      complianceStatus,
      status: complianceStatus,
      videoLink: r.VIDEO_LINK || '',
      notes: r.NOTES || '',
      isDraft: r.IS_DRAFT === 1,
      files,
      fileTypes,
      totalFileSize,
    };
  });

  // Filter by status if specified
  if (status && status !== 'all') {
    const targetStatus = status.toLowerCase().replace(/_/g, ' ').trim();
    items = items.filter((i) => i.complianceStatus.toLowerCase() === targetStatus);
  }

  return items;
}

// GET /api/admin/submissions
router.get('/api/admin/submissions', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { department, course, room, status, from, to, search, deadline24h, filter, page = 1, limit = 15 } = req.query;

  const data = await withConnection(async (conn) => {
    const items = await fetchAdminSubmissions(conn, { department, course, room, status, from, to, search, deadline24h, filter });

    const summary = {
      total: items.length,
      submitted: items.filter((i) => i.complianceStatus === 'Submitted').length,
      late: items.filter((i) => i.complianceStatus === 'Late').length,
      missed: items.filter((i) => i.complianceStatus === 'Missed').length,
      notSubmitted: items.filter((i) => i.complianceStatus === 'Not Submitted').length,
      completionRate: items.length > 0
        ? Math.round(((items.filter((i) => i.complianceStatus === 'Submitted').length + items.filter((i) => i.complianceStatus === 'Late').length) / items.length) * 100)
        : 0,
    };

    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 15));
    const offset = (p - 1) * l;
    const paginatedItems = items.slice(offset, offset + l);

    return {
      items: paginatedItems,
      page: p,
      limit: l,
      total: items.length,
      totalPages: Math.ceil(items.length / l) || 1,
      summary,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load admin submissions.'));

// GET /api/admin/submissions/summary
router.get('/api/admin/submissions/summary', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const data = await withConnection(async (conn) => {
    const items = await fetchAdminSubmissions(conn, req.query);

    const courseMap = {};
    for (const item of items) {
      const cid = item.course.id;
      if (!courseMap[cid]) {
        courseMap[cid] = {
          courseId: item.course.id,
          courseCode: item.course.code,
          courseName: item.course.name,
          department: item.course.department,
          total: 0,
          submitted: 0,
          late: 0,
          missed: 0,
          notSubmitted: 0,
        };
      }
      const c = courseMap[cid];
      c.total++;
      if (item.complianceStatus === 'Submitted') c.submitted++;
      else if (item.complianceStatus === 'Late') c.late++;
      else if (item.complianceStatus === 'Missed') c.missed++;
      else c.notSubmitted++;
    }

    const courses = Object.values(courseMap).map((c) => ({
      ...c,
      completionRate: c.total > 0 ? Math.round(((c.submitted + c.late) / c.total) * 100) : 0,
    }));

    const overall = {
      total: items.length,
      submitted: items.filter((i) => i.complianceStatus === 'Submitted').length,
      late: items.filter((i) => i.complianceStatus === 'Late').length,
      missed: items.filter((i) => i.complianceStatus === 'Missed').length,
      notSubmitted: items.filter((i) => i.complianceStatus === 'Not Submitted').length,
      completionRate: items.length > 0
        ? Math.round(((items.filter((i) => i.complianceStatus === 'Submitted').length + items.filter((i) => i.complianceStatus === 'Late').length) / items.length) * 100)
        : 0,
    };

    return { courses, overall };
  });

  sendJson(res, 200, data);
}, 'Failed to load submissions summary.'));

// GET /api/admin/submissions/export
router.get('/api/admin/submissions/export', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const items = await withConnection(async (conn) => {
    const result = await fetchAdminSubmissions(conn, req.query);

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Submissions Exported',
      action: `Admin exported submissions report (${result.length} item(s))`,
      entityType: 'submissions_export',
    });
    await conn.commit();

    return result;
  });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'SlotHive 2.0';
  workbook.lastModifiedBy = 'SlotHive 2.0 Admin';
  workbook.created = new Date();
  workbook.modified = new Date();

  const worksheet = workbook.addWorksheet('Deliverables & Submissions', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }],
  });

  worksheet.columns = [
    { header: 'Serial No', key: 'serial', width: 10 },
    { header: 'Course Name', key: 'courseName', width: 25 },
    { header: 'Course Code', key: 'courseCode', width: 14 },
    { header: 'Department', key: 'department', width: 14 },
    { header: 'Booking ID', key: 'bookingId', width: 12 },
    { header: 'Student Name', key: 'studentName', width: 22 },
    { header: 'Student ID', key: 'studentCode', width: 16 },
    { header: 'Booking Type', key: 'bookingType', width: 14 },
    { header: 'Group Members', key: 'groupMembers', width: 30 },
    { header: 'Topic', key: 'topic', width: 28 },
    { header: 'Room', key: 'room', width: 12 },
    { header: 'Presentation Date', key: 'presentationDate', width: 18 },
    { header: 'Slot Time', key: 'slotTime', width: 18 },
    { header: 'Token', key: 'token', width: 14 },
    { header: 'Compliance Status', key: 'complianceStatus', width: 18 },
    { header: 'Submitted At', key: 'submittedAt', width: 20 },
    { header: 'Submission Deadline', key: 'deadline', width: 20 },
    { header: 'Files', key: 'files', width: 32 },
    { header: 'Total File Size', key: 'fileSize', width: 16 },
    { header: 'Video Link', key: 'videoLink', width: 32 },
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

  items.forEach((item, index) => {
    const isGroup = item.bookingType === 'group';
    const memberStr = isGroup && item.groupMembers.length > 0
      ? item.groupMembers.map((m) => `${m.name} (${m.code})`).join('; ')
      : '';
    const fileNames = item.files.map((f) => f.originalName).join(', ');
    const sizeStr = item.totalFileSize > 0
      ? item.totalFileSize >= 1048576
        ? `${(item.totalFileSize / 1048576).toFixed(1)} MB`
        : `${Math.round(item.totalFileSize / 1024)} KB`
      : '0 KB';

    const row = worksheet.addRow({
      serial: index + 1,
      courseName: sanitizeForExcel(item.course.name),
      courseCode: sanitizeForExcel(item.course.code),
      department: sanitizeForExcel(item.course.department),
      bookingId: item.bookingId,
      studentName: sanitizeForExcel(item.student.name),
      studentCode: sanitizeForExcel(item.student.code),
      bookingType: item.bookingType ? item.bookingType.toUpperCase() : '',
      groupMembers: sanitizeForExcel(memberStr),
      topic: sanitizeForExcel(item.topic),
      room: sanitizeForExcel(item.room.roomNumber),
      presentationDate: item.room.sessionDate,
      slotTime: `${item.room.startTime} - ${item.room.endTime}`,
      token: sanitizeForExcel(item.token),
      complianceStatus: item.complianceStatus,
      submittedAt: item.submittedAt ? item.submittedAt.replace('T', ' ').substring(0, 19) : '',
      deadline: item.deadline ? item.deadline.replace('T', ' ').substring(0, 19) : '',
      files: sanitizeForExcel(fileNames),
      fileSize: sizeStr,
      videoLink: item.videoLink ? { text: item.videoLink, hyperlink: item.videoLink } : '',
      notes: sanitizeForExcel(item.notes),
    });

    row.height = 22;
    row.alignment = { vertical: 'middle' };

    row.getCell('serial').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('bookingId').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('token').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('bookingType').alignment = { vertical: 'middle', horizontal: 'center' };
    row.getCell('complianceStatus').alignment = { vertical: 'middle', horizontal: 'center' };

    const statusCell = row.getCell('complianceStatus');
    if (item.complianceStatus === 'Submitted') {
      statusCell.font = { color: { argb: 'FF10B981' }, bold: true };
    } else if (item.complianceStatus === 'Late') {
      statusCell.font = { color: { argb: 'FFF59E0B' }, bold: true };
    } else if (item.complianceStatus === 'Missed') {
      statusCell.font = { color: { argb: 'FFEF4444' }, bold: true };
    } else {
      statusCell.font = { color: { argb: 'FFF97316' }, bold: true };
    }
  });

  worksheet.autoFilter = {
    from: 'A1',
    to: `U${Math.max(1, items.length + 1)}`,
  };

  const filename = `SlotHive_Admin_Submissions_${fmtDate(new Date())}.xlsx`;

  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}"`,
  });

  await workbook.xlsx.write(res);
}, 'Failed to export submissions.'));

// GET /api/admin/submissions/:id/file
router.get('/api/admin/submissions/:id/file', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const rawId = req.params.id;
  if (!rawId || rawId.includes('..') || rawId.includes('/') || rawId.includes('\\')) {
    return sendError(res, 400, 'Invalid file ID or path traversal detected.');
  }

  const numId = parseInt(rawId, 10);
  if (isNaN(numId) || numId <= 0) {
    return sendError(res, 400, 'Invalid file ID.');
  }

  const fileInfo = await withConnection(async (conn) => {
    const q = await conn.execute(
      `SELECT sf.file_id, sf.submission_id, sf.original_name, sf.stored_name, sf.file_size, sf.mime_type
         FROM submission_files sf
        WHERE sf.file_id = :id OR sf.submission_id = :id
        ORDER BY sf.file_id ASC`,
      { id: numId }
    );
    if (q.rows.length === 0) throw httpError(404, 'File not found.');
    return q.rows[0];
  });

  if (!fileInfo.STORED_NAME || fileInfo.STORED_NAME.includes('..') || fileInfo.STORED_NAME.includes('/') || fileInfo.STORED_NAME.includes('\\')) {
    return sendError(res, 400, 'Path traversal detected in stored filename.');
  }

  const fullPath = path.resolve(SUBMISSION_DIR, fileInfo.STORED_NAME);
  if (!fullPath.startsWith(path.resolve(SUBMISSION_DIR) + path.sep)) {
    return sendError(res, 400, 'Path traversal detected.');
  }

  if (!fs.existsSync(fullPath)) {
    return sendError(res, 404, 'File not found on storage.');
  }

  const stat = fs.statSync(fullPath);
  const fileSize = stat.size;
  const mimeType = fileInfo.MIME_TYPE || 'application/octet-stream';

  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

    if (isNaN(start) || isNaN(end) || start >= fileSize || end >= fileSize || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      return res.end();
    }

    const chunksize = (end - start) + 1;
    const stream = fs.createReadStream(fullPath, { start, end });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': mimeType,
      'X-Content-Type-Options': 'nosniff',
    });
    stream.pipe(res);
  } else {
    const isDownload = req.query && req.query.download === '1';
    const disposition = isDownload ? 'attachment' : 'inline';
    const safeFilename = encodeURIComponent(fileInfo.ORIGINAL_NAME);

    res.writeHead(200, {
      'Content-Type': mimeType,
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${disposition}; filename="${fileInfo.ORIGINAL_NAME.replace(/"/g, '')}"; filename*=UTF-8''${safeFilename}`,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(fullPath).pipe(res);
  }
}, 'Failed to stream submission file.'));

// =============================================================
// Admin Counselling Oversight & Session Metadata
// =============================================================

// Helper to query counseling sessions metadata strictly omitting confidential notes
async function fetchCounselingMetadata(conn, filters = {}) {
  const { startDate, endDate, department } = filters;

  // PRIVACY-BY-DESIGN: The SQL query intentionally omits cs.note and cs.title
  let sql = `
    SELECT cs.session_id, cs.topic_category, cs.session_date, cs.session_time,
           cs.status, cs.follow_up_needed, cs.created_at,
           t.teacher_id, tu.full_name AS teacher_name, t.department AS teacher_department,
           st.student_id, st.student_code, st.department AS student_department
      FROM counseling_sessions cs
      JOIN counseling_threads th ON th.thread_id = cs.thread_id
      JOIN teachers t ON t.teacher_id = th.teacher_id
      JOIN users tu ON tu.user_id = t.teacher_id
      JOIN students st ON st.student_id = th.student_id
     WHERE 1=1
  `;
  const binds = {};

  if (startDate) {
    sql += ` AND cs.session_date >= TO_DATE(:sDate, 'YYYY-MM-DD')`;
    binds.sDate = String(startDate).trim().substring(0, 10);
  }
  if (endDate) {
    sql += ` AND cs.session_date <= TO_DATE(:eDate, 'YYYY-MM-DD')`;
    binds.eDate = String(endDate).trim().substring(0, 10);
  }
  if (department && department !== 'all') {
    sql += ` AND (LOWER(t.department) = LOWER(:dept) OR LOWER(st.department) = LOWER(:dept))`;
    binds.dept = String(department).trim();
  }

  sql += ` ORDER BY cs.session_date DESC, cs.session_time DESC`;

  const qRes = await conn.execute(sql, binds);
  return qRes.rows;
}

// GET /api/admin/counseling/summary
router.get('/api/admin/counseling/summary', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { startDate, endDate, department } = req.query;

  if (startDate && endDate && String(startDate) > String(endDate)) {
    return sendError(res, 400, 'startDate cannot be after endDate.');
  }

  const data = await withConnection(async (conn) => {
    const rows = await fetchCounselingMetadata(conn, { startDate, endDate, department });
    const now = Date.now();

    // Audit log: Admin viewing counseling summary metrics
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Summary Viewed',
      action: 'Admin accessed counseling summary metrics',
      entityType: 'counseling_summary',
    });
    await conn.commit();

    // 1. Totals & contact hours (standard 30 min = 0.5 hours per session)
    const totalSessions = rows.length;
    const completedSessions = rows.filter((r) => r.STATUS === 'completed').length;
    const scheduledSessions = rows.filter((r) => r.STATUS === 'scheduled').length;
    const totalContactHours = Math.round(totalSessions * 0.5 * 10) / 10;
    const uniqueTeachers = new Set(rows.map((r) => r.TEACHER_ID));
    const uniqueStudents = new Set(rows.map((r) => r.STUDENT_ID));

    // 2. Sessions per teacher
    const teacherMap = {};
    for (const r of rows) {
      const tid = r.TEACHER_ID;
      if (!teacherMap[tid]) {
        teacherMap[tid] = {
          teacherId: tid,
          teacherName: r.TEACHER_NAME,
          department: r.TEACHER_DEPARTMENT || '',
          sessionCount: 0,
          completedCount: 0,
          openFollowUps: 0,
        };
      }
      teacherMap[tid].sessionCount++;
      if (r.STATUS === 'completed') teacherMap[tid].completedCount++;
      if (Number(r.FOLLOW_UP_NEEDED) === 1 && r.STATUS === 'scheduled') {
        teacherMap[tid].openFollowUps++;
      }
    }
    const sessionsPerTeacher = Object.values(teacherMap).map((t) => ({
      ...t,
      contactHours: Math.round(t.sessionCount * 0.5 * 10) / 10,
    })).sort((a, b) => b.sessionCount - a.sessionCount);

    // 3. Category distribution
    const catMap = {};
    for (const r of rows) {
      const cat = r.TOPIC_CATEGORY || 'General';
      catMap[cat] = (catMap[cat] || 0) + 1;
    }
    const categoryDistribution = Object.entries(catMap).map(([category, count]) => ({
      category,
      count,
      percentage: totalSessions > 0 ? Math.round((count / totalSessions) * 100) : 0,
    })).sort((a, b) => b.count - a.count);

    // 4. Follow-up statistics
    let totalFlagged = 0;
    let resolved = 0;
    let open = 0;
    let overdue = 0;

    for (const r of rows) {
      if (Number(r.FOLLOW_UP_NEEDED) === 1) {
        totalFlagged++;
        if (r.STATUS === 'completed') {
          resolved++;
        } else {
          open++;
          const sDate = r.SESSION_DATE ? new Date(r.SESSION_DATE).getTime() : new Date(r.CREATED_AT).getTime();
          const ageDays = Math.max(0, Math.floor((now - sDate) / 86400000));
          if (ageDays > 7) overdue++;
        }
      }
    }

    const followUpStats = {
      totalFlagged,
      resolved,
      open,
      overdue,
      resolutionRate: totalFlagged > 0 ? Math.round((resolved / totalFlagged) * 100) : 0,
    };

    return {
      totals: {
        totalSessions,
        completedSessions,
        scheduledSessions,
        totalContactHours,
        activeTeachers: uniqueTeachers.size,
        studentsCounseled: uniqueStudents.size,
      },
      sessionsPerTeacher,
      categoryDistribution,
      followUpStats,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load counseling summary.'));

// GET /api/admin/counseling/followups
router.get('/api/admin/counseling/followups', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { page = 1, limit = 15, overdue, filter, department, teacherId } = req.query;
  const isOverdueOnly = overdue === 'true' || overdue === '1' || filter === 'overdue';

  const data = await withConnection(async (conn) => {
    // Audit log: Viewing counseling oversight is auditable
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Followups Viewed',
      action: `Admin accessed counseling follow-up oversight list (filter: ${isOverdueOnly ? 'overdue >7d' : 'all'})`,
      entityType: 'counseling_oversight',
    });
    await conn.commit();

    let sql = `
      SELECT cs.session_id, cs.topic_category, cs.session_date, cs.session_time,
             cs.status, cs.follow_up_needed, cs.created_at,
             t.teacher_id, tu.full_name AS teacher_name, t.department AS teacher_department,
             st.student_id, st.student_code, st.department AS student_department
        FROM counseling_sessions cs
        JOIN counseling_threads th ON th.thread_id = cs.thread_id
        JOIN teachers t ON t.teacher_id = th.teacher_id
        JOIN users tu ON tu.user_id = t.teacher_id
        JOIN students st ON st.student_id = th.student_id
       WHERE cs.follow_up_needed = 1
         AND cs.status = 'scheduled'
    `;
    const binds = {};

    if (department && department !== 'all') {
      sql += ` AND (LOWER(t.department) = LOWER(:dept) OR LOWER(st.department) = LOWER(:dept))`;
      binds.dept = String(department).trim();
    }
    if (teacherId && teacherId !== 'all') {
      sql += ` AND t.teacher_id = :tid`;
      binds.tid = Number(teacherId);
    }

    const qRes = await conn.execute(sql, binds);
    const now = Date.now();

    let followups = qRes.rows.map((r) => {
      const sDate = r.SESSION_DATE ? new Date(r.SESSION_DATE).getTime() : new Date(r.CREATED_AT).getTime();
      const ageInDays = Math.max(0, Math.floor((now - sDate) / 86400000));
      return {
        sessionId: r.SESSION_ID,
        category: r.TOPIC_CATEGORY,
        sessionDate: fmtDate(r.SESSION_DATE),
        sessionTime: fmtTime(r.SESSION_TIME),
        status: r.STATUS,
        followUpNeeded: true,
        ageInDays,
        isOverdue: ageInDays > 7,
        teacher: {
          id: r.TEACHER_ID,
          name: r.TEACHER_NAME,
          department: r.TEACHER_DEPARTMENT || '',
        },
        student: {
          id: r.STUDENT_ID,
          studentCode: r.STUDENT_CODE || '',
          department: r.STUDENT_DEPARTMENT || '',
        },
      };
    });

    if (isOverdueOnly) {
      followups = followups.filter((f) => f.ageInDays > 7);
    }

    // Sort by oldest first (highest ageInDays first)
    followups.sort((a, b) => b.ageInDays - a.ageInDays);

    const p = Math.max(1, parseInt(page, 10) || 1);
    const l = Math.min(100, Math.max(1, parseInt(limit, 10) || 15));
    const offset = (p - 1) * l;
    const paginated = followups.slice(offset, offset + l);

    return {
      followups: paginated,
      page: p,
      limit: l,
      total: followups.length,
      totalPages: Math.ceil(followups.length / l) || 1,
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load counseling follow-ups.'));

// GET /api/admin/counseling/export
router.get('/api/admin/counseling/export', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const { startDate, endDate, department } = req.query;

  if (startDate && endDate && String(startDate) > String(endDate)) {
    return sendError(res, 400, 'startDate cannot be after endDate.');
  }

  const rows = await withConnection(async (conn) => {
    const result = await fetchCounselingMetadata(conn, { startDate, endDate, department });

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Counseling Exported',
      action: `Admin exported counseling oversight metadata report (${result.length} session(s))`,
      entityType: 'counseling_export',
    });
    await conn.commit();

    return result;
  });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'SlotHive 2.0';
  workbook.lastModifiedBy = 'SlotHive 2.0 Admin';
  workbook.created = new Date();
  workbook.modified = new Date();

  const worksheet = workbook.addWorksheet('Counseling Oversight', {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }],
  });

  worksheet.columns = [
    { header: 'Session ID', key: 'sessionId', width: 12 },
    { header: 'Session Date', key: 'sessionDate', width: 14 },
    { header: 'Session Time', key: 'sessionTime', width: 12 },
    { header: 'Category', key: 'category', width: 20 },
    { header: 'Status', key: 'status', width: 14 },
    { header: 'Follow-up Needed', key: 'followUp', width: 18 },
    { header: 'Teacher Name', key: 'teacherName', width: 22 },
    { header: 'Teacher Dept', key: 'teacherDept', width: 16 },
    { header: 'Student ID', key: 'studentCode', width: 16 },
    { header: 'Student Dept', key: 'studentDept', width: 16 },
    { header: 'Duration', key: 'duration', width: 14 },
    { header: 'Contact Hours', key: 'contactHours', width: 16 },
  ];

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

  rows.forEach((r) => {
    const isFollow = Number(r.FOLLOW_UP_NEEDED) === 1;
    const addedRow = worksheet.addRow({
      sessionId: r.SESSION_ID,
      sessionDate: fmtDate(r.SESSION_DATE),
      sessionTime: fmtTime(r.SESSION_TIME),
      category: sanitizeForExcel(r.TOPIC_CATEGORY),
      status: sanitizeForExcel(r.STATUS),
      followUp: isFollow ? 'Yes' : 'No',
      teacherName: sanitizeForExcel(r.TEACHER_NAME),
      teacherDept: sanitizeForExcel(r.TEACHER_DEPARTMENT || ''),
      studentCode: sanitizeForExcel(r.STUDENT_CODE || ''),
      studentDept: sanitizeForExcel(r.STUDENT_DEPARTMENT || ''),
      duration: '30 min',
      contactHours: 0.5,
    });

    addedRow.height = 22;
    addedRow.alignment = { vertical: 'middle' };

    addedRow.getCell('sessionId').alignment = { vertical: 'middle', horizontal: 'center' };
    addedRow.getCell('sessionDate').alignment = { vertical: 'middle', horizontal: 'center' };
    addedRow.getCell('sessionTime').alignment = { vertical: 'middle', horizontal: 'center' };
    addedRow.getCell('status').alignment = { vertical: 'middle', horizontal: 'center' };
    addedRow.getCell('followUp').alignment = { vertical: 'middle', horizontal: 'center' };
    addedRow.getCell('contactHours').alignment = { vertical: 'middle', horizontal: 'center' };

    const statusCell = addedRow.getCell('status');
    if (r.STATUS === 'completed') {
      statusCell.font = { color: { argb: 'FF10B981' }, bold: true };
    } else {
      statusCell.font = { color: { argb: 'FFF59E0B' }, bold: true };
    }

    if (isFollow) {
      addedRow.getCell('followUp').font = { color: { argb: 'FFEF4444' }, bold: true };
    }
  });

  worksheet.autoFilter = {
    from: 'A1',
    to: `L${Math.max(1, rows.length + 1)}`,
  };

  const filename = `Counseling_Oversight_${fmtDate(new Date())}.xlsx`;
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${filename}"`,
  });
  await workbook.xlsx.write(res);
}, 'Failed to export counseling report.'));

// =====================================================================
// Physical Rooms Catalog Management
// =====================================================================

// GET /api/admin/rooms-catalog
router.get('/api/admin/rooms-catalog', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { search, status } = req.query;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

  const result = await withConnection(async (conn) => {
    let whereClauses = [];
    const binds = {};

    if (status === 'active') {
      whereClauses.push(`rc.is_active = 1 AND rc.is_maintenance = 0`);
    } else if (status === 'maintenance') {
      whereClauses.push(`rc.is_maintenance = 1`);
    } else if (status === 'archived') {
      whereClauses.push(`rc.is_active = 0`);
    }

    if (search && search.trim()) {
      whereClauses.push(`(
        LOWER(rc.room_number) LIKE LOWER(:q)
        OR LOWER(rc.building) LIKE LOWER(:q)
        OR LOWER(rc.room_type) LIKE LOWER(:q)
      )`);
      binds.q = `%${search.trim()}%`;
    }

    const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRes = await conn.execute(
      `SELECT COUNT(*) AS total FROM rooms_catalog rc ${whereStr}`,
      binds
    );
    const total = Number(countRes.rows[0].TOTAL || 0);

    const maxRow = page * limit;
    const minRow = (page - 1) * limit;

    const pagedBinds = { ...binds, maxRow, minRow };
    const pagedSql = `
      SELECT * FROM (
        SELECT a.*, ROWNUM rnum FROM (
          SELECT rc.catalog_id, rc.room_id, rc.room_number, rc.room_name,
                 rc.building, rc.floor, rc.capacity, rc.department_id,
                 rc.room_type, rc.equipment, rc.is_active, rc.is_maintenance, rc.created_at,
                 (SELECT COUNT(*) FROM rooms r WHERE r.catalog_room_id = rc.catalog_id OR r.catalog_id = rc.catalog_id) AS session_count
            FROM rooms_catalog rc
           ${whereStr}
           ORDER BY rc.room_number ASC
        ) a WHERE ROWNUM <= :maxRow
      ) WHERE rnum > :minRow
    `;

    const rowsRes = await conn.execute(pagedSql, pagedBinds);
    const catalog = rowsRes.rows.map((r) => ({
      id: r.CATALOG_ID || r.ROOM_ID,
      roomNumber: r.ROOM_NUMBER || r.ROOM_NAME,
      building: r.BUILDING,
      floor: r.FLOOR,
      capacity: Number(r.CAPACITY),
      departmentId: r.DEPARTMENT_ID,
      roomType: r.ROOM_TYPE,
      equipment: r.EQUIPMENT,
      isActive: Number(r.IS_ACTIVE) === 1,
      isMaintenance: Number(r.IS_MAINTENANCE) === 1,
      sessionCount: Number(r.SESSION_COUNT || 0),
      createdAt: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString() : null,
    }));

    return { catalog, page, limit, total };
  });

  sendJson(res, 200, result);
}, 'Failed to load rooms catalog.'));

// POST /api/admin/rooms-catalog
router.post('/api/admin/rooms-catalog', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const { roomNumber, building, floor, capacity, roomType, equipment } = await readJsonBody(req);

  if (!roomNumber || !String(roomNumber).trim()) {
    return sendError(res, 400, 'Room number is required.');
  }

  const cleanNum = String(roomNumber).trim();
  const cap = parseInt(capacity, 10);
  if (isNaN(cap) || cap <= 0) {
    return sendError(res, 400, 'Capacity must be a positive integer.');
  }

  const newRoom = await withConnection(async (conn) => {
    const dupe = await conn.execute(
      `SELECT catalog_id FROM rooms_catalog WHERE LOWER(room_number) = LOWER(:rn) OR LOWER(room_name) = LOWER(:rn)`,
      { rn: cleanNum }
    );
    if (dupe.rows.length > 0) {
      throw httpError(409, `Room "${cleanNum}" already exists in the catalog.`);
    }

    const insertRes = await conn.execute(
      `INSERT INTO rooms_catalog (room_number, room_name, building, floor, capacity, room_type, equipment, is_active, is_maintenance)
       VALUES (:rn, :rn, :bld, :fl, :cap, :rt, :eq, 1, 0)
       RETURNING catalog_id INTO :outId`,
      {
        rn: cleanNum,
        bld: building ? String(building).trim() : 'Academic Building',
        fl: floor ? String(floor).trim() : '1st Floor',
        cap,
        rt: roomType ? String(roomType).trim() : 'Presentation Room',
        eq: equipment ? String(equipment).trim() : null,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const catalogId = insertRes.outBinds.outId[0];

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Catalog Room Added',
      action: `Added physical room ${cleanNum} (${cap} seats) to catalog`,
      entityType: 'rooms_catalog',
      entityId: catalogId,
    });

    await conn.commit();
    return {
      id: catalogId,
      roomNumber: cleanNum,
      building: building ? String(building).trim() : 'Academic Building',
      floor: floor ? String(floor).trim() : '1st Floor',
      capacity: cap,
      roomType: roomType ? String(roomType).trim() : 'Presentation Room',
      equipment: equipment ? String(equipment).trim() : null,
      isActive: true,
      isMaintenance: false,
    };
  });

  sendJson(res, 201, { message: 'Room added to catalog successfully.', room: newRoom });
}, 'Failed to add room to catalog.'));

// PATCH /api/admin/rooms-catalog/:id
router.patch('/api/admin/rooms-catalog/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const id = parseInt(req.params.id, 10);
  if (isNaN(id) || id <= 0) return sendError(res, 400, 'Invalid room ID.');

  const body = await readJsonBody(req);
  const { roomNumber, building, floor, capacity, roomType, equipment, isActive } = body;

  const updatedRoom = await withConnection(async (conn) => {
    const curRes = await conn.execute(
      `SELECT catalog_id, room_number, room_name, building, floor, capacity, room_type, equipment, is_active, is_maintenance
         FROM rooms_catalog WHERE catalog_id = :id OR room_id = :id FOR UPDATE`,
      { id }
    );
    if (curRes.rows.length === 0) throw httpError(404, 'Room not found in catalog.');
    const cur = curRes.rows[0];

    const updates = [];
    const binds = { id: cur.CATALOG_ID };

    if (roomNumber !== undefined) {
      const cleanNum = String(roomNumber).trim();
      if (!cleanNum) throw httpError(400, 'Room number cannot be empty.');
      const dupe = await conn.execute(
        `SELECT catalog_id FROM rooms_catalog WHERE (LOWER(room_number) = LOWER(:rn) OR LOWER(room_name) = LOWER(:rn)) AND catalog_id <> :id`,
        { rn: cleanNum, id: cur.CATALOG_ID }
      );
      if (dupe.rows.length > 0) throw httpError(409, `Room "${cleanNum}" already exists.`);
      updates.push(`room_number = :rn, room_name = :rn`);
      binds.rn = cleanNum;
    }

    if (building !== undefined) {
      updates.push(`building = :bld`);
      binds.bld = String(building).trim();
    }
    if (floor !== undefined) {
      updates.push(`floor = :fl`);
      binds.fl = String(floor).trim();
    }
    if (capacity !== undefined) {
      const cap = parseInt(capacity, 10);
      if (isNaN(cap) || cap <= 0) throw httpError(400, 'Capacity must be a positive integer.');
      updates.push(`capacity = :cap`);
      binds.cap = cap;
    }
    if (roomType !== undefined) {
      updates.push(`room_type = :rt`);
      binds.rt = String(roomType).trim();
    }
    if (equipment !== undefined) {
      updates.push(`equipment = :eq`);
      binds.eq = equipment ? String(equipment).trim() : null;
    }
    if (isActive !== undefined) {
      const act = isActive ? 1 : 0;
      updates.push(`is_active = :act`);
      binds.act = act;
    }

    if (updates.length === 0) return cur;

    await conn.execute(
      `UPDATE rooms_catalog SET ${updates.join(', ')} WHERE catalog_id = :id`,
      binds
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Catalog Room Updated',
      action: `Updated catalog room #${cur.CATALOG_ID} (${roomNumber || cur.ROOM_NUMBER})`,
      entityType: 'rooms_catalog',
      entityId: cur.CATALOG_ID,
    });

    await conn.commit();
    return { id: cur.CATALOG_ID, ...cur, ...body };
  });

  sendJson(res, 200, { message: 'Room updated successfully.', room: updatedRoom });
}, 'Failed to update catalog room.'));

// PATCH /api/admin/rooms-catalog/:id/maintenance
router.patch('/api/admin/rooms-catalog/:id/maintenance', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const id = parseInt(req.params.id, 10);
  if (isNaN(id) || id <= 0) return sendError(res, 400, 'Invalid room ID.');

  const { isMaintenance, note } = await readJsonBody(req);
  const setMaint = (isMaintenance === true || isMaintenance === 1 || isMaintenance === '1') ? 1 : 0;

  const result = await withConnection(async (conn) => {
    const curRes = await conn.execute(
      `SELECT catalog_id, room_number, is_maintenance FROM rooms_catalog WHERE catalog_id = :id OR room_id = :id FOR UPDATE`,
      { id }
    );
    if (curRes.rows.length === 0) throw httpError(404, 'Room not found in catalog.');
    const cur = curRes.rows[0];

    await conn.execute(
      `UPDATE rooms_catalog SET is_maintenance = :maint WHERE catalog_id = :id`,
      { maint: setMaint, id: cur.CATALOG_ID }
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Catalog Room Maintenance Toggled',
      action: `${setMaint ? 'Enabled' : 'Disabled'} maintenance for catalog room ${cur.ROOM_NUMBER}${note ? ` (Note: ${note})` : ''}`,
      entityType: 'rooms_catalog',
      entityId: cur.CATALOG_ID,
    });

    await conn.commit();
    return { id: cur.CATALOG_ID, roomNumber: cur.ROOM_NUMBER, isMaintenance: setMaint === 1 };
  });

  sendJson(res, 200, { message: `Maintenance mode ${setMaint ? 'enabled' : 'disabled'}.`, room: result });
}, 'Failed to toggle catalog room maintenance.'));

// DELETE /api/admin/rooms-catalog/:id (Archive)
router.delete('/api/admin/rooms-catalog/:id', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  const id = parseInt(req.params.id, 10);
  if (isNaN(id) || id <= 0) return sendError(res, 400, 'Invalid room ID.');

  await withConnection(async (conn) => {
    const curRes = await conn.execute(
      `SELECT catalog_id, room_number, is_active FROM rooms_catalog WHERE catalog_id = :id OR room_id = :id FOR UPDATE`,
      { id }
    );
    if (curRes.rows.length === 0) throw httpError(404, 'Room not found in catalog.');
    const cur = curRes.rows[0];

    await conn.execute(
      `UPDATE rooms_catalog SET is_active = 0 WHERE catalog_id = :id`,
      { id: cur.CATALOG_ID }
    );

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Catalog Room Archived',
      action: `Archived catalog room ${cur.ROOM_NUMBER}`,
      entityType: 'rooms_catalog',
      entityId: cur.CATALOG_ID,
    });

    await conn.commit();
  });

  sendJson(res, 200, { message: 'Room archived from catalog successfully.' });
}, 'Failed to archive catalog room.'));
