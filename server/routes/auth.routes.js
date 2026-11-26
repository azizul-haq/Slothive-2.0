const oracledb = require('oracledb');

const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle } = require('../lib/http');
const password = require('../lib/password');
const securityAnswer = require('../lib/securityAnswer');
const { randomToken } = require('../lib/token');
const session = require('../middleware/session');
const { logActivity } = require('../lib/activityLog');
const { notifyAdmins } = require('../lib/notify');
const { getSetting } = require('../lib/settings');

const RESET_ATTEMPT_LIMIT = 5;
const RESET_LOCK_MINUTES = 15;
const RESET_TOKEN_TTL_MINUTES = 10;
const GENERIC_QUESTION = 'What is your favorite place?';

// In-memory rate limiting for login attempts
const loginAttempts = new Map();

function checkLoginRateLimit(key) {
  const now = Date.now();
  const maxAttempts = getSetting('LOGIN_MAX_ATTEMPTS') || 15;
  const windowMinutes = getSetting('LOGIN_WINDOW_MINUTES') || 15;
  const windowMs = windowMinutes * 60 * 1000;

  const entry = loginAttempts.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    loginAttempts.set(key, { windowStart: now, count: 1 });
    return true;
  }
  entry.count++;
  if (entry.count > maxAttempts) {
    return false;
  }
  return true;
}

function resetLoginRateLimit(key) {
  loginAttempts.delete(key);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim());
}

function validatePassword(pw) {
  if (!pw || typeof pw !== 'string') return 'Password is required.';
  if (pw.length < 8) return 'Password must be at least 8 characters long.';
  if (!/[A-Za-z]/.test(pw)) return 'Password must contain at least one letter.';
  if (!/[0-9]/.test(pw)) return 'Password must contain at least one digit.';
  return null;
}

router.get('/api/security-questions', handle(async (req, res) => {
  const result = await withConnection((conn) =>
    conn.execute(
      `SELECT question_id, question_text FROM security_questions WHERE is_active = 1 ORDER BY question_id`
    )
  );
  sendJson(res, 200, {
    questions: result.rows.map((r) => ({ id: r.QUESTION_ID, text: r.QUESTION_TEXT })),
  });
}, 'Failed to load security questions.'));

router.post('/api/auth/signup', handle(async (req, res) => {
  const body = await readJsonBody(req);
  const {
    role, email, fullName, password: plainPassword, phone,
    securityQuestionId, customSecurityQuestion, securityAnswer: plainAnswer,
    studentCode, batch, department, teacherCode,
  } = body;

  if (!['student', 'teacher'].includes(role)) return sendError(res, 400, 'role must be student or teacher.');
  if (!email || !fullName || !plainPassword) return sendError(res, 400, 'email, fullName and password are required.');
  if (!isValidEmail(email)) return sendError(res, 400, 'Please enter a valid email address.');
  const pwError = validatePassword(plainPassword);
  if (pwError) return sendError(res, 400, pwError);
  if (!plainAnswer || securityAnswer.normalize(plainAnswer).length < 2) return sendError(res, 400, 'A security answer is required (min 2 characters).');
  if (!securityQuestionId && !customSecurityQuestion) return sendError(res, 400, 'Select a security question or write your own.');
  if (role === 'student' && (!studentCode || !batch || !department)) return sendError(res, 400, 'studentCode, batch and department are required for students.');
  if (role === 'teacher' && !department) return sendError(res, 400, 'department is required for teachers.');

  const userId = await withConnection(async (conn) => {
    const existing = await conn.execute(`SELECT user_id FROM users WHERE LOWER(email) = LOWER(:email)`, { email });
    if (existing.rows.length > 0) throw httpError(409, 'Email already in use.');

    if (role === 'student') {
      const dupe = await conn.execute(`SELECT student_id FROM students WHERE student_code = :c`, { c: studentCode });
      if (dupe.rows.length > 0) throw httpError(409, 'Student ID already in use.');
    }
    if (role === 'teacher' && teacherCode) {
      const dupe = await conn.execute(`SELECT teacher_id FROM teachers WHERE teacher_code = :c`, { c: teacherCode });
      if (dupe.rows.length > 0) throw httpError(409, 'Teacher ID already in use.');
    }

    const userInsert = await conn.execute(
      `INSERT INTO users (role, email, password_hash, full_name, phone, status,
         security_question_id, custom_security_question, security_answer_hash, is_verified)
       VALUES (:role, :email, :passwordHash, :fullName, :phone, 'active',
         :sqId, :customQ, :answerHash, :isVerified)
       RETURNING user_id INTO :outId`,
      {
        role, email, passwordHash: password.hash(plainPassword), fullName, phone: phone || null,
        sqId: securityQuestionId || null, customQ: customSecurityQuestion || null,
        answerHash: securityAnswer.hashAnswer(plainAnswer),
        isVerified: 1,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
      }
    );
    const id = userInsert.outBinds.outId[0];

    if (role === 'student') {
      await conn.execute(
        `INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, :batch, :dept, 'approved')`,
        { id, code: studentCode, batch, dept: department }
      );
    } else {
      await conn.execute(
        `INSERT INTO teachers (teacher_id, teacher_code, department) VALUES (:id, :code, :dept)`,
        { id, code: teacherCode || `TCH-${id}`, dept: department }
      );
    }

    await logActivity(conn, {
      actorUserId: id,
      activityType: role === 'student' ? 'Student Registration' : 'Teacher Registration',
      action: `${fullName} registered as a ${role}`,
      entityType: 'user', entityId: id,
    });
    await notifyAdmins(conn, 'new_registration', `New ${role} registered: ${fullName}.`);
    await conn.commit();
    return id;
  });

  sendJson(res, 201, { userId, message: 'Account created. You can now log in.' });
}, 'Signup failed.'));

router.post('/api/auth/login', handle(async (req, res) => {
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'ip').split(',')[0].trim();
  const { email, password: plainPassword, role } = await readJsonBody(req);
  if (!email || !plainPassword || !role) return sendError(res, 400, 'email, password and role are required.');

  const rateKey = `${clientIp}:${email.toLowerCase().trim()}`;
  if (!checkLoginRateLimit(rateKey)) {
    const windowMinutes = getSetting('LOGIN_WINDOW_MINUTES') || 15;
    return sendError(res, 429, `Too many login attempts. Please try again after ${windowMinutes} minutes.`);
  }

  const user = await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT user_id, role, password_hash, status, full_name, must_change_password FROM users WHERE LOWER(email) = LOWER(:email)`,
      { email }
    );
    return result.rows[0] || null;
  });

  if (!user || !password.verify(plainPassword, user.PASSWORD_HASH)) return sendError(res, 401, 'Invalid email or password.');
  resetLoginRateLimit(rateKey);
  if (user.ROLE !== role) return sendError(res, 401, `This account is registered as ${user.ROLE}, not ${role}.`);
  if (user.STATUS === 'deactivated') return sendError(res, 403, 'This account has been deactivated. Contact an administrator.');

  const token = await session.createSession(user.USER_ID);
  session.setSessionCookie(res, token);
  await withConnection(async (conn) => {
    await logActivity(conn, {
      actorUserId: user.USER_ID, activityType: 'Login',
      action: `${user.FULL_NAME} logged in`, entityType: 'user', entityId: user.USER_ID,
    });
    await conn.commit();
  });
  sendJson(res, 200, {
    user: {
      id: user.USER_ID,
      role: user.ROLE,
      fullName: user.FULL_NAME,
      mustChangePassword: Number(user.MUST_CHANGE_PASSWORD) === 1,
    },
  });
}, 'Login failed.'));

router.post('/api/auth/logout', handle(async (req, res) => {
  if (req.user) {
    await withConnection(async (conn) => {
      await logActivity(conn, {
        actorUserId: req.user.id, activityType: 'Logout',
        action: `${req.user.fullName} logged out`, entityType: 'user', entityId: req.user.id,
      });
      await conn.commit();
    });
  }
  await session.destroySession(req.user && req.user.sessionToken);
  session.clearSessionCookie(res);
  sendJson(res, 200, { message: 'Logged out.' });
}, 'Logout failed.'));

router.get('/api/auth/me', handle(async (req, res) => {
  if (!req.user) return sendError(res, 401, 'Not authenticated.');
  const { sessionToken, ...safeUser } = req.user;
  sendJson(res, 200, { user: safeUser });
}, 'Failed to load profile.'));

// Lookup always returns 200 with a question so unknown emails are not
// distinguishable from known ones.
router.post('/api/auth/forgot-password/lookup', handle(async (req, res) => {
  const { email } = await readJsonBody(req);
  if (!email) return sendError(res, 400, 'email is required.');

  const question = await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT u.custom_security_question, sq.question_text
         FROM users u LEFT JOIN security_questions sq ON sq.question_id = u.security_question_id
        WHERE LOWER(u.email) = LOWER(:email)`,
      { email }
    );
    if (result.rows.length === 0) return GENERIC_QUESTION;
    const row = result.rows[0];
    return row.CUSTOM_SECURITY_QUESTION || row.QUESTION_TEXT || GENERIC_QUESTION;
  });

  sendJson(res, 200, { question });
}, 'Failed to look up security question.'));

router.post('/api/auth/forgot-password/verify', handle(async (req, res) => {
  const { email, answer } = await readJsonBody(req);
  if (!email || !answer) return sendError(res, 400, 'email and answer are required.');

  const resetToken = await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT user_id, security_answer_hash, reset_attempt_count, reset_locked_until
         FROM users WHERE LOWER(email) = LOWER(:email)`,
      { email }
    );
    if (result.rows.length === 0) throw httpError(400, 'Incorrect answer.');
    const row = result.rows[0];

    if (row.RESET_LOCKED_UNTIL && new Date(row.RESET_LOCKED_UNTIL) > new Date()) {
      throw httpError(429, `Too many attempts. Try again in ${RESET_LOCK_MINUTES} minutes.`);
    }

    if (!securityAnswer.verifyAnswer(answer, row.SECURITY_ANSWER_HASH)) {
      const attempts = (row.RESET_ATTEMPT_COUNT || 0) + 1;
      const lockedUntil = attempts >= RESET_ATTEMPT_LIMIT
        ? new Date(Date.now() + RESET_LOCK_MINUTES * 60 * 1000) : null;
      await conn.execute(
        `UPDATE users SET reset_attempt_count = :attempts, reset_locked_until = :lockedUntil WHERE user_id = :id`,
        { attempts, lockedUntil, id: row.USER_ID }
      );
      await conn.commit();
      if (lockedUntil) throw httpError(429, `Too many attempts. Try again in ${RESET_LOCK_MINUTES} minutes.`);
      throw httpError(400, 'Incorrect answer.');
    }

    await conn.execute(
      `UPDATE users SET reset_attempt_count = 0, reset_locked_until = NULL WHERE user_id = :id`,
      { id: row.USER_ID }
    );
    const token = randomToken();
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MINUTES * 60 * 1000);
    await conn.execute(
      `INSERT INTO password_reset_tokens (reset_token, user_id, expires_at) VALUES (:t, :id, :exp)`,
      { t: token, id: row.USER_ID, exp: expiresAt }
    );
    await conn.commit();
    return token;
  });

  sendJson(res, 200, { resetToken });
}, 'Failed to verify answer.'));

router.post('/api/auth/reset-password', handle(async (req, res) => {
  const { resetToken, newPassword, confirmPassword } = await readJsonBody(req);
  if (!resetToken || !newPassword || !confirmPassword) return sendError(res, 400, 'resetToken, newPassword and confirmPassword are required.');
  if (newPassword !== confirmPassword) return sendError(res, 400, 'Passwords do not match.');
  const resetPwErr = validatePassword(newPassword);
  if (resetPwErr) return sendError(res, 400, resetPwErr);

  await withConnection(async (conn) => {
    const result = await conn.execute(
      `SELECT reset_token, user_id, expires_at, used_at FROM password_reset_tokens WHERE reset_token = :t`,
      { t: resetToken }
    );
    const row = result.rows[0];
    if (!row || row.USED_AT || new Date(row.EXPIRES_AT) < new Date()) {
      throw httpError(400, 'Reset link is invalid, expired, or already used.');
    }

    await conn.execute(`UPDATE users SET password_hash = :h WHERE user_id = :id`, { h: password.hash(newPassword), id: row.USER_ID });
    await conn.execute(`UPDATE password_reset_tokens SET used_at = SYSTIMESTAMP WHERE reset_token = :t`, { t: resetToken });
    await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: row.USER_ID });
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Password reset. Please log in with your new password.' });
}, 'Failed to reset password.'));

router.post('/api/auth/change-password', handle(async (req, res) => {
  if (!req.user) return sendError(res, 401, 'Not authenticated.');
  const { currentPassword, newPassword, confirmPassword } = await readJsonBody(req);
  if (!currentPassword || !newPassword || !confirmPassword) return sendError(res, 400, 'currentPassword, newPassword and confirmPassword are required.');
  if (newPassword !== confirmPassword) return sendError(res, 400, 'Passwords do not match.');
  const changePwErr = validatePassword(newPassword);
  if (changePwErr) return sendError(res, 400, changePwErr);

  await withConnection(async (conn) => {
    const result = await conn.execute(`SELECT password_hash FROM users WHERE user_id = :id`, { id: req.user.id });
    if (result.rows.length === 0) throw httpError(400, 'Could not update password.');
    if (!password.verify(currentPassword, result.rows[0].PASSWORD_HASH)) throw httpError(401, 'Current password is incorrect.');
    await conn.execute(
      `UPDATE users
          SET password_hash = :h, must_change_password = 0, reset_attempt_count = 0, reset_locked_until = NULL, updated_at = SYSTIMESTAMP
        WHERE user_id = :id`,
      { h: password.hash(newPassword), id: req.user.id }
    );
    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Password Changed',
      action: `${req.user.fullName} updated their password`,
      entityType: 'user',
      entityId: req.user.id,
    });
    await conn.commit();
  });

  if (req.user) req.user.mustChangePassword = false;
  sendJson(res, 200, { message: 'Password updated successfully.' });
}, 'Failed to update password.'));

router.patch('/api/auth/security-question', handle(async (req, res) => {
  if (!req.user) return sendError(res, 401, 'Not authenticated.');
  const { currentPassword, securityQuestionId, customSecurityQuestion, newAnswer } = await readJsonBody(req);
  if (!currentPassword || !newAnswer) return sendError(res, 400, 'currentPassword and newAnswer are required.');
  if (!securityQuestionId && !customSecurityQuestion) return sendError(res, 400, 'Select a question or write your own.');

  await withConnection(async (conn) => {
    const result = await conn.execute(`SELECT password_hash FROM users WHERE user_id = :id`, { id: req.user.id });
    if (result.rows.length === 0) throw httpError(400, 'Could not update security question.');
    if (!password.verify(currentPassword, result.rows[0].PASSWORD_HASH)) throw httpError(401, 'Current password is incorrect.');

    await conn.execute(
      `UPDATE users SET security_question_id = :sqId, custom_security_question = :customQ, security_answer_hash = :hash
        WHERE user_id = :id`,
      {
        sqId: securityQuestionId || null,
        customQ: customSecurityQuestion || null,
        hash: securityAnswer.hashAnswer(newAnswer),
        id: req.user.id,
      }
    );
    await conn.commit();
  });

  sendJson(res, 200, { message: 'Security question updated.' });
}, 'Failed to update security question.'));
