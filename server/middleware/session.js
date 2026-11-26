const { withConnection } = require('../db/pool');
const { randomToken } = require('../lib/token');

const COOKIE_NAME = 'sh_session';
const SESSION_TTL_DAYS = 7;

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    out[key] = decodeURIComponent(value);
  }
  return out;
}

function cookieAttributes(secure) {
  return `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

function setSessionCookie(res, token) {
  const maxAge = SESSION_TTL_DAYS * 24 * 60 * 60;
  const secure = process.env.SESSION_COOKIE_SECURE === 'true';
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=${token}; ${cookieAttributes(secure)}; Max-Age=${maxAge}`);
}

function clearSessionCookie(res) {
  const secure = process.env.SESSION_COOKIE_SECURE === 'true';
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; ${cookieAttributes(secure)}; Max-Age=0`);
}

async function createSession(userId) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  await withConnection(async (conn) => {
    await conn.execute(
      `INSERT INTO sessions (session_token, user_id, expires_at) VALUES (:token, :userId, :expiresAt)`,
      { token, userId, expiresAt }
    );
    await conn.commit();
  });
  return token;
}

async function destroySession(token) {
  if (!token) return;
  await withConnection(async (conn) => {
    await conn.execute(`DELETE FROM sessions WHERE session_token = :token`, { token });
    await conn.commit();
  });
}

async function destroyAllSessionsForUser(userId) {
  await withConnection(async (conn) => {
    await conn.execute(`DELETE FROM sessions WHERE user_id = :userId`, { userId });
    await conn.commit();
  });
}

// Attaches req.user for a valid, unexpired session on an active account, or
// null. Routes decide whether the request is authorized.
async function attachUser(req) {
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token) return null;

  const result = await withConnection((conn) =>
    conn.execute(
      `SELECT u.user_id, u.role, u.email, u.full_name, u.status, u.avatar_path, u.must_change_password,
              st.student_code, st.batch, COALESCE(st.department, tch.department) AS department,
              tch.teacher_code
         FROM sessions s
         JOIN users u ON u.user_id = s.user_id
    LEFT JOIN students st ON st.student_id = u.user_id
    LEFT JOIN teachers tch ON tch.teacher_id = u.user_id
        WHERE s.session_token = :token
          AND s.expires_at > SYSTIMESTAMP
          AND u.status = 'active'`,
      { token }
    )
  );

  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    id: row.USER_ID,
    role: row.ROLE,
    email: row.EMAIL,
    fullName: row.FULL_NAME,
    avatarUrl: row.AVATAR_PATH || null,
    studentCode: row.STUDENT_CODE || null,
    teacherCode: row.TEACHER_CODE || null,
    batch: row.BATCH || null,
    department: row.DEPARTMENT || null,
    mustChangePassword: Number(row.MUST_CHANGE_PASSWORD) === 1,
    sessionToken: token,
  };
}

// Purges expired sessions and used/expired reset tokens
async function cleanupExpiredSessions() {
  try {
    await withConnection(async (conn) => {
      await conn.execute(`DELETE FROM sessions WHERE expires_at < SYSTIMESTAMP`);
      await conn.execute(`DELETE FROM password_reset_tokens WHERE expires_at < SYSTIMESTAMP OR used_at IS NOT NULL`);
      await conn.commit();
    });
  } catch (err) {
    console.error('Session cleanup error:', err.message);
  }
}

// Run cleanup every 4 hours, and once on server start
setInterval(cleanupExpiredSessions, 4 * 60 * 60 * 1000).unref();
setTimeout(cleanupExpiredSessions, 10_000).unref();

module.exports = {
  COOKIE_NAME,
  setSessionCookie,
  clearSessionCookie,
  createSession,
  destroySession,
  destroyAllSessionsForUser,
  attachUser,
  cleanupExpiredSessions,
};
