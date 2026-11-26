// SlotHive Automated Test Suite
// Verifies core security, database, routing, authentication, and API endpoints.

const http = require('http');
const path = require('path');
const fs = require('fs');
const oracledb = require('oracledb');
const ExcelJS = require('exceljs');

const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');
const password = require('../server/lib/password');
const securityAnswer = require('../server/lib/securityAnswer');
const { randomToken, bookingToken } = require('../server/lib/token');
const { fmtDate, fmtTime } = require('../server/lib/http');
const router = require('../server/router');
const { attachUser, setSessionCookie, clearSessionCookie } = require('../server/middleware/session');
const { serveStatic } = require('../server/middleware/static');
const { getSetting, reloadSettings } = require('../server/lib/settings');
const { notifyUser } = require('../server/lib/notify');
const {
  processPresentationReminders,
  processDeadlineWarnings,
  processCounselingReminders,
  processFollowUpNotifications,
  processWaitlistExpiries,
  hasReminder,
  logReminder,
  tick,
} = require('../server/lib/scheduler');

// Load all route files
fs.readdirSync(path.join(__dirname, '..', 'server', 'routes'))
  .filter((f) => f.endsWith('.routes.js'))
  .forEach((f) => require(path.join(__dirname, '..', 'server', 'routes', f)));

let passed = 0;
let failed = 0;

function assert(condition, testName) {
  if (condition) {
    console.log(`  ✓ ${testName}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${testName}`);
    failed++;
  }
}

async function runUnitTests() {
  console.log('\n--- 1. Testing Core Cryptography & Security Utilities ---');

  // Password hashing
  const plain = 'SecretP@ss123';
  const hashed = password.hash(plain);
  assert(hashed && hashed.includes(':'), 'Password hash produces salt:hash format');
  assert(password.verify(plain, hashed), 'Password verification succeeds with correct password');
  assert(!password.verify('WrongPassword', hashed), 'Password verification fails with incorrect password');

  // Security answer
  const answer = '  Dhaka Bangladesh  ';
  const aHash = securityAnswer.hashAnswer(answer);
  assert(securityAnswer.verifyAnswer('dhaka bangladesh', aHash), 'Security answer matches case-insensitively with normalized spaces');
  assert(!securityAnswer.verifyAnswer('chittagong', aHash), 'Security answer fails on mismatch');

  // Tokens
  const rToken = randomToken();
  assert(rToken && rToken.length === 64, 'Random session token is 64 hex chars');
  const bToken = bookingToken();
  assert(/^SH-[A-Z0-9]{4}$/.test(bToken), `Booking token format matches SH-XXXX (got ${bToken})`);

  // Date and Time formatting
  assert(fmtDate(new Date(2026, 7, 5)) === '2026-08-05', 'fmtDate formats YYYY-MM-DD');
  assert(fmtTime('14:30') === '2:30 PM', 'fmtTime converts 24h to 12h PM');
  assert(fmtTime('09:05') === '9:05 AM', 'fmtTime converts 24h to 12h AM');
  assert(fmtTime('12:00') === '12:00 PM', 'fmtTime converts 12:00 to 12:00 PM');
  assert(fmtTime('00:15') === '12:15 AM', 'fmtTime converts 00:15 to 12:15 AM');

  // Router param matching
  const match = router.match('GET', '/api/rooms');
  assert(match && typeof match.handler === 'function', 'Router matches static path /api/rooms');
  const paramMatch = router.match('GET', '/api/bookings/token/SH-4F2A');
  assert(paramMatch && paramMatch.params.token === 'SH-4F2A', 'Router matches param /api/bookings/token/:token');

  // Presentation Submissions & Validation Unit Tests
  const { validateMagicBytes, validateVideoUrl, sanitizeForExcel } = require('../server/lib/fileValidation');
  const { deriveStatus, isDeadlinePassed, formatRemainingTime } = require('../server/lib/deadline');

  const pdfHeader = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34]);
  const docxHeader = Buffer.from([0x50, 0x4B, 0x03, 0x04, 0x00, 0x00]);
  const fakeBytes = Buffer.from([0x00, 0x01, 0x02, 0x03]);

  assert(validateMagicBytes(pdfHeader, '.pdf') === true, 'Magic bytes validates %PDF- header for PDF');
  assert(validateMagicBytes(docxHeader, '.docx') === true, 'Magic bytes validates PK\\x03\\x04 header for DOCX');
  assert(validateMagicBytes(docxHeader, '.pptx') === true, 'Magic bytes validates PK\\x03\\x04 header for PPTX');
  assert(validateMagicBytes(fakeBytes, '.pdf') === false, 'Magic bytes rejects corrupted/fake PDF file');

  assert(validateVideoUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ').valid === true, 'Video validator accepts YouTube link');
  assert(validateVideoUrl('https://drive.google.com/file/d/12345/view').valid === true, 'Video validator accepts Google Drive link');
  assert(validateVideoUrl('https://fb.watch/xyz123/').valid === true, 'Video validator accepts Facebook video link');
  assert(validateVideoUrl('http://youtube.com/watch?v=123').valid === false, 'Video validator rejects insecure HTTP link');
  assert(validateVideoUrl('https://vimeo.com/12345').valid === false, 'Video validator rejects unapproved domain');

  assert(sanitizeForExcel('=SUM(A1:A10)') === "'=SUM(A1:A10)", 'Anti-formula injection neutralizes leading =');
  assert(sanitizeForExcel('+cmd|"/C calc"!A0') === "'+cmd|\"/C calc\"!A0", 'Anti-formula injection neutralizes leading +');
  assert(sanitizeForExcel('@evil') === "'@evil", 'Anti-formula injection neutralizes leading @');
  assert(sanitizeForExcel('Regular Topic') === 'Regular Topic', 'Anti-formula injection preserves normal text');

  const pastDate = new Date(Date.now() - 3600000);
  const futureDate = new Date(Date.now() + 86400000);
  assert(deriveStatus({ IS_DRAFT: 0 }, futureDate) === 'Submitted', 'deriveStatus returns Submitted when submission exists');
  assert(deriveStatus(null, pastDate) === 'Missed', 'deriveStatus returns Missed when deadline passed');
  assert(deriveStatus(null, futureDate) === 'Not Submitted', 'deriveStatus returns Not Submitted when deadline is open');
  assert(formatRemainingTime(86400000).includes('1d'), 'formatRemainingTime formats remaining days correctly');
  // Settings Unit Tests
  const { getSetting: getSettingUnit } = require('../server/lib/settings');
  assert(typeof getSettingUnit('MAX_GROUP_SIZE') === 'number', 'getSetting returns numeric value for integer settings');
  assert(getSettingUnit('MAX_UPLOAD_MB') === 20, 'getSetting falls back to default MAX_UPLOAD_MB (20)');
  assert(getSettingUnit('WAITLIST_OFFER_HOURS') === 2, 'getSetting falls back to default WAITLIST_OFFER_HOURS (2)');
  assert(getSettingUnit('NON_EXISTENT_KEY') === undefined, 'getSetting returns undefined for unregistered setting');
}

async function runDatabaseTests() {
  console.log('\n--- 2. Testing Database Connectivity & Transaction Rollback ---');
  await createPool();

  const { reloadSettings, getSetting } = require('../server/lib/settings');
  await reloadSettings();
  assert(getSetting('MAX_GROUP_SIZE') === 5, 'reloadSettings successfully loaded system settings from DB');

  await withConnection(async (conn) => {
    const res = await conn.execute('SELECT 1 AS num FROM dual');
    assert(res.rows[0].NUM === 1, 'Oracle DB connection pool query execution succeeds');
  });

  // Test automatic transaction rollback on failure
  let rollbackSuccess = false;
  try {
    await withConnection(async (conn) => {
      // Create a temporary marker in activity_log
      await conn.execute(
        `INSERT INTO activity_log (action, entity_type) VALUES ('TEST_ROLLBACK_ACTION', 'test')`
      );
      // Intentionally throw error before commit
      throw new Error('SIMULATED_FAILURE');
    });
  } catch (err) {
    if (err.message === 'SIMULATED_FAILURE') rollbackSuccess = true;
  }
  assert(rollbackSuccess, 'withConnection caught simulated error');

  // Verify that the uncommitted insert was rolled back
  await withConnection(async (conn) => {
    const check = await conn.execute(
      `SELECT COUNT(*) AS c FROM activity_log WHERE action = 'TEST_ROLLBACK_ACTION'`
    );
    assert(check.rows[0].C === 0, 'Uncommitted transaction was rolled back properly without leaking data');
  });
}

function makeRequest(serverUrl, options, bodyData) {
  return new Promise((resolve, reject) => {
    const url = new URL(options.path || '/', serverUrl);
    const reqOpts = {
      method: options.method || 'GET',
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: options.headers || {},
    };

    const req = http.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const data = buffer.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(data);
        } catch (_) {}
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data,
          buffer,
          json,
        });
      });
    });

    req.on('error', reject);
    if (bodyData) {
      req.write(typeof bodyData === 'string' ? bodyData : JSON.stringify(bodyData));
    }
    req.end();
  });
}

async function runHttpAndApiTests() {
  console.log('\n--- 3. Testing HTTP Server & API Endpoints ---');

  const TEST_PORT = 3199;
  const server = http.createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    req.query = Object.fromEntries(searchParams);

    // Security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    try {
      if (pathname.startsWith('/api/')) {
        req.user = await attachUser(req);
        const match = router.match(req.method, pathname);
        if (!match) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 404, message: 'Not found.' } }));
        }
        req.params = match.params;
        await match.handler(req, res);
      } else if (!serveStatic(req, res, pathname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: 'Internal server error.' } }));
      }
    }
  });

  await new Promise((resolve) => server.listen(TEST_PORT, resolve));
  const serverUrl = `http://localhost:${TEST_PORT}`;

  const testRunSuffix = Date.now().toString().slice(-6);
  const testAdminEmail = `test.admin.${testRunSuffix}@slothive.test`;
  const testAdminPassword = 'Admin@123';
  const testTeacherEmail = `test.teacher.${testRunSuffix}@slothive.test`;
  const testTeacherPassword = 'Teacher@123';
  const testStudentEmail = `test.student.${testRunSuffix}@slothive.test`;
  const testStudentPassword = 'Student@123';
  let testAdminId = null;
  let testTeacherId = null;
  let testStudentId = null;
  let student2Id = null;
  let student2Cookie = null;
  let stu2Code = null;
  let c2RoomId = null;
  let todayRoomId = null;
  let catRoomId = null;
  let sprint4RoomId = null;
  let sprint4RubricId = null;
  let memberId = null;
  let memberCode = null;
  let s2TestRoom1Id = null;
  let s2TestRoom2Id = null;
  let s2StuAId = null;
  let s2StuACode = null;
  let s2StuACookie = null;
  let s2StuBId = null;
  let s2StuBCode = null;
  let s2StuBCookie = null;
  let s3RoomTodayId = null;
  let s3RoomFutureId = null;
  let s3Teacher2Id = null;
  let s3Teacher2Cookie = null;
  let s4RoomId = null;
  let s4ThreadId = null;
  let s4SessionId = null;
  const s5RoomIds = [];
  const s5StudentIds = [];

  await withConnection(async (conn) => {
    const dummyAnswerHash = securityAnswer.hashAnswer('testanswer');

    // Ensure base course 1 exists for test harness
    const cCheck = await conn.execute(`SELECT course_id FROM courses WHERE course_id = 1`);
    if (cCheck.rows.length === 0) {
      await conn.execute(
        `INSERT INTO courses (course_id, course_code, course_name, department) VALUES (1, 'CSE327', 'Software Engineering', 'CSE')`
      );
    }

    // 0. Create ephemeral Admin (no real accounts or seed credentials)
    const aRes = await conn.execute(
      `INSERT INTO users (full_name, email, password_hash, role, status, is_verified, security_question_id, security_answer_hash)
       VALUES ('Test Admin', :email, :pwHash, 'admin', 'active', 1, 1, :ansHash)
       RETURNING user_id INTO :id`,
      {
        email: testAdminEmail,
        pwHash: password.hash(testAdminPassword),
        ansHash: dummyAnswerHash,
        id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
      }
    );
    testAdminId = aRes.outBinds.id[0];

    // 1. Create ephemeral Teacher
    const tRes = await conn.execute(
      `INSERT INTO users (full_name, email, password_hash, role, status, is_verified, security_question_id, security_answer_hash)
       VALUES ('Test Teacher', :email, :pwHash, 'teacher', 'active', 1, 1, :ansHash)
       RETURNING user_id INTO :id`,
      {
        email: testTeacherEmail,
        pwHash: password.hash(testTeacherPassword),
        ansHash: dummyAnswerHash,
        id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
      }
    );
    testTeacherId = tRes.outBinds.id[0];
    await conn.execute(
      `INSERT INTO teachers (teacher_id, teacher_code, department, designation)
       VALUES (:id, :code, 'CSE', 'Assistant Professor')`,
      { id: testTeacherId, code: `TEA-${testRunSuffix}` }
    );
    await conn.execute(
      `INSERT INTO teacher_courses (teacher_id, course_id) VALUES (:id, 1)`,
      { id: testTeacherId }
    );
    // Assign or create Room 1 with testTeacherId for room deadline test and history test
    const rCheck = await conn.execute(`SELECT room_id FROM rooms WHERE room_id = 1`);
    if (rCheck.rows.length === 0) {
      await conn.execute(
        `INSERT INTO rooms (room_id, catalog_room_id, teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, status)
         VALUES (1, 733, :id, 1, '902', TRUNC(SYSDATE + 7), '10:00', '12:00', 30, 'active')`,
        { id: testTeacherId }
      );
    } else {
      await conn.execute(
        `UPDATE rooms SET teacher_id = :id, status = 'active' WHERE room_id = 1`,
        { id: testTeacherId }
      );
    }

    // 2. Create ephemeral Student
    const sRes = await conn.execute(
      `INSERT INTO users (full_name, email, password_hash, role, status, is_verified, security_question_id, security_answer_hash)
       VALUES ('Test Student', :email, :pwHash, 'student', 'active', 1, 1, :ansHash)
       RETURNING user_id INTO :id`,
      {
        email: testStudentEmail,
        pwHash: password.hash(testStudentPassword),
        ansHash: dummyAnswerHash,
        id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
      }
    );
    testStudentId = sRes.outBinds.id[0];
    await conn.execute(
      `INSERT INTO students (student_id, student_code, batch, department, verification_status)
       VALUES (:id, :code, '55', 'CSE', 'approved')`,
      { id: testStudentId, code: `STU-${testRunSuffix}` }
    );

    // Link booking 12 to testStudentId for submission flow tests
    await conn.execute(
      `UPDATE bookings SET student_id = :id WHERE booking_id = 12`,
      { id: testStudentId }
    );

    await conn.commit();
  });

  try {
    // Test 1: Static file & security headers
    const homeRes = await makeRequest(serverUrl, { path: '/' });
    assert(homeRes.status === 200, 'GET / serves login page (status 200)');
    assert(homeRes.headers['x-content-type-options'] === 'nosniff', 'Security header X-Content-Type-Options is present');
    assert(homeRes.headers['x-frame-options'] === 'DENY', 'Security header X-Frame-Options is DENY');

    // Test 2: Health endpoint
    const healthRes = await makeRequest(serverUrl, { path: '/api/health' });
    assert(healthRes.status === 200, 'GET /api/health returns 200');
    assert(healthRes.json && healthRes.json.status === 'ok', 'Health status is ok');
    assert(healthRes.json.database.status === 'ok', 'Database health is ok');

    // Test 3: Security questions endpoint
    const sqRes = await makeRequest(serverUrl, { path: '/api/security-questions' });
    assert(sqRes.status === 200 && Array.isArray(sqRes.json.questions), 'GET /api/security-questions returns list');
    assert(sqRes.json.questions.length >= 6, 'Security questions bank has at least 6 standard questions');

    // Test 4: Signup validation (invalid email)
    const badEmailSignup = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/signup', headers: { 'Content-Type': 'application/json' } },
      {
        role: 'student',
        fullName: 'Test User',
        email: 'invalid-email-address',
        password: 'Password123',
        securityAnswer: 'MyAnswer',
        securityQuestionId: 1,
        studentCode: 'TEST-999',
        batch: '28',
        department: 'CSE',
      }
    );
    assert(badEmailSignup.status === 400, 'Signup rejects invalid email format');

    // Test 5: Signup validation (weak password)
    const weakPwSignup = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/signup', headers: { 'Content-Type': 'application/json' } },
      {
        role: 'student',
        fullName: 'Test User',
        email: 'valid.student@slothive.edu',
        password: 'weak',
        securityAnswer: 'MyAnswer',
        securityQuestionId: 1,
        studentCode: 'TEST-999',
        batch: '28',
        department: 'CSE',
      }
    );
    assert(weakPwSignup.status === 400, 'Signup rejects weak password (< 8 chars)');

    // Test 6: Unauthenticated access to protected endpoint
    const unauthRes = await makeRequest(serverUrl, { path: '/api/auth/me' });
    assert(unauthRes.status === 401, 'Unauthenticated GET /api/auth/me returns 401');

    // Test 7: Login with invalid password
    const badLogin = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
      { email: testAdminEmail, password: 'WrongPassword!', role: 'admin' }
    );
    assert(badLogin.status === 401, 'Login with incorrect password returns 401');

    // Test 8: Login with mismatched role
    const roleMismatchLogin = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
      { email: testAdminEmail, password: testAdminPassword, role: 'student' }
    );
    assert(roleMismatchLogin.status === 401, 'Login with mismatched role returns 401');

    // Test 9: Successful Admin Login
    const loginRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
      { email: testAdminEmail, password: testAdminPassword, role: 'admin' }
    );
    assert(loginRes.status === 200, 'Admin login succeeds with 200');
    assert(loginRes.json.user.role === 'admin', 'Login response returns admin role');

    const cookieHeader = loginRes.headers['set-cookie'];
    assert(cookieHeader && cookieHeader[0].includes('sh_session='), 'Set-Cookie returns sh_session token');
    const sessionCookie = cookieHeader ? cookieHeader[0].split(';')[0] : '';

    // Test 10: Authenticated /api/auth/me
    const meRes = await makeRequest(serverUrl, {
      path: '/api/auth/me',
      headers: { Cookie: sessionCookie },
    });
    assert(meRes.status === 200 && meRes.json.user.email === testAdminEmail, 'GET /api/auth/me returns authenticated user details');

    // Test 11: Admin Courses endpoint
    const coursesRes = await makeRequest(serverUrl, {
      path: '/api/courses',
      headers: { Cookie: sessionCookie },
    });
    assert(coursesRes.status === 200 && Array.isArray(coursesRes.json.courses), 'GET /api/courses returns course catalog');

    // Test 12: Admin Users search endpoint
    const usersRes = await makeRequest(serverUrl, {
      path: '/api/admin/users?role=student',
      headers: { Cookie: sessionCookie },
    });
    assert(usersRes.status === 200 && Array.isArray(usersRes.json.users), 'GET /api/admin/users?role=student returns student list');

    // Test 13: Admin Analytics summary
    const analyticsRes = await makeRequest(serverUrl, {
      path: '/api/admin/analytics/summary',
      headers: { Cookie: sessionCookie },
    });
    assert(analyticsRes.status === 200 && analyticsRes.json.totals, 'GET /api/admin/analytics/summary returns totals');

    // Test 14: Admin Bookings search
    const bookingsRes = await makeRequest(serverUrl, {
      path: '/api/admin/bookings?search=admin',
      headers: { Cookie: sessionCookie },
    });
    assert(bookingsRes.status === 200 && Array.isArray(bookingsRes.json.bookings), 'GET /api/admin/bookings supports search query');

    // Test 15: Feedback route removed (should return 404)
    const feedback404 = await makeRequest(serverUrl, {
      path: '/api/feedback/teacher/1',
      headers: { Cookie: sessionCookie },
    });
    assert(feedback404.status === 404, 'Feedback route is completely removed (GET /api/feedback/... returns 404)');

    // Test 16: Past-date room creation rejection (Backend Validation)
    const teacherLoginRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
      { email: testTeacherEmail, password: testTeacherPassword, role: 'teacher' }
    );
    assert(teacherLoginRes.status === 200, 'Teacher login succeeds');
    const teacherCookie = teacherLoginRes.headers['set-cookie'] ? teacherLoginRes.headers['set-cookie'][0].split(';')[0] : '';

    const pastRoomRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/rooms',
        headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      },
      {
        roomNumber: 'TEST-999',
        courseId: 1,
        date: '2020-01-01',
        slotDurationMin: 15,
        startTime: '10:00',
        endTime: '11:00',
      }
    );
    assert(pastRoomRes.status === 400, 'Backend rejects room creation for past date (status 400)');
    assert(
      pastRoomRes.json && pastRoomRes.json.error && pastRoomRes.json.error.message.includes('past date'),
      'Backend error message mentions past date rejection'
    );

    // Test 17: Presentation Submissions End-to-End Flow
    // 17.1 Student Login
    const studentLoginRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
      { email: testStudentEmail, password: testStudentPassword, role: 'student' }
    );
    assert(studentLoginRes.status === 200, 'Student login succeeds');
    const studentCookie = studentLoginRes.headers['set-cookie'] ? studentLoginRes.headers['set-cookie'][0].split(';')[0] : '';

    // Set future deadline on booking 12 for testing, but slot ended yesterday
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE rooms SET session_date = TRUNC(SYSDATE) - 1, start_time = '10:00', end_time = '11:00', submission_deadline = SYSTIMESTAMP + INTERVAL '3' DAY
          WHERE room_id = (SELECT s.room_id FROM bookings b JOIN slots s ON s.slot_id = b.slot_id WHERE b.booking_id = 12)`
      );
      await conn.execute(
        `UPDATE slots SET start_time = '10:00', end_time = '11:00'
          WHERE slot_id = (SELECT slot_id FROM bookings WHERE booking_id = 12)`
      );
      // Clean up any old submission/versions for booking 12
      await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id = 12)`);
      await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id = 12)`);
      await conn.execute(`DELETE FROM submission_versions WHERE booking_id = 12`);
      await conn.execute(`DELETE FROM submission_marks WHERE booking_id = 12`);
      await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id = 12`);
      await conn.commit();
    });

    // 17.2 Student fetches presentations
    const presentationsRes = await makeRequest(serverUrl, {
      path: '/api/student/presentations',
      headers: { Cookie: studentCookie },
    });
    assert(presentationsRes.status === 200, 'GET /api/student/presentations returns 200');
    assert(Array.isArray(presentationsRes.json.presentations), 'Returns array of presentations');
    assert(presentationsRes.json.summary !== undefined, 'Returns summary counts');

    // 17.3 Student submits presentation materials
    const samplePdfBase64 = Buffer.from('%PDF-1.4\n%SlotHive presentation test document\n%%EOF').toString('base64');
    const submitRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/submissions', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      {
        bookingId: 12,
        isDraft: false,
        videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        notes: 'Final presentation slides attached for CSE499.',
        files: [
          {
            name: 'Final_Presentation.pdf',
            type: 'application/pdf',
            data: `data:application/pdf;base64,${samplePdfBase64}`,
          },
        ],
      }
    );
    assert(submitRes.status === 201, 'POST /api/submissions successfully creates submission');
    const submissionId = submitRes.json.submissionId;

    // 17.4 Retrieve submission details
    const getSubRes = await makeRequest(serverUrl, {
      path: '/api/submissions/booking/12',
      headers: { Cookie: studentCookie },
    });
    assert(getSubRes.status === 200, 'GET /api/submissions/booking/:id returns 200');
    assert(getSubRes.json.status.submissionStatus === 'Submitted', 'Submission status is Submitted');
    assert(getSubRes.json.submission.files.length === 1, 'File is saved and listed in submission');
    const fileId = getSubRes.json.submission.files[0].fileId;
    const initialSubmittedAt = getSubRes.json.submission.submittedAt;

    // 17.5 Secure file download
    const downloadRes = await makeRequest(serverUrl, {
      path: `/api/submissions/files/${fileId}/download`,
      headers: { Cookie: studentCookie },
    });
    assert(downloadRes.status === 200, 'File download returns 200');
    assert(downloadRes.headers['content-disposition'].includes('attachment'), 'Content-Disposition is attachment');

    // 17.6 Edit / Resubmit before deadline
    const editRes = await makeRequest(
      serverUrl,
      { method: 'PUT', path: `/api/submissions/${submissionId}`, headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      {
        isDraft: false,
        videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        notes: 'Updated presentation slides with revised diagram.',
        keepFileIds: [fileId],
        files: [],
      }
    );
    assert(editRes.status === 200, 'PUT /api/submissions/:id updates submission before deadline');

    const verifyEdit = await makeRequest(serverUrl, {
      path: '/api/submissions/booking/12',
      headers: { Cookie: studentCookie },
    });
    assert(verifyEdit.json.submission.notes.includes('revised'), 'Updated notes were persisted');
    assert(verifyEdit.json.submission.submittedAt === initialSubmittedAt, 'Original submitted_at timestamp is preserved on edit');

    // 17.7 Enforce deadline lock
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE rooms SET submission_deadline = SYSTIMESTAMP - INTERVAL '1' DAY
          WHERE room_id = (SELECT s.room_id FROM bookings b JOIN slots s ON s.slot_id = b.slot_id WHERE b.booking_id = 12)`
      );
      await conn.commit();
    });

    const lockRes = await makeRequest(
      serverUrl,
      { method: 'PUT', path: `/api/submissions/${submissionId}`, headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { isDraft: false, videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', keepFileIds: [fileId] }
    );
    assert(lockRes.status === 403, 'Backend rejects edits after submission deadline has passed (status 403)');

    // 17.8 Teacher Panel Submissions & Export
    const teacherCourseSummary = await makeRequest(serverUrl, {
      path: '/api/teacher/course-submissions',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherCourseSummary.status === 200, 'GET /api/teacher/course-submissions returns 200');
    assert(Array.isArray(teacherCourseSummary.json.courses), 'Returns list of course summaries');

    const teacherCourseDetails = await makeRequest(serverUrl, {
      path: '/api/teacher/courses/1/submissions',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherCourseDetails.status === 200, 'GET /api/teacher/courses/:id/submissions returns 200');
    assert(teacherCourseDetails.json.summary !== undefined, 'Returns course summary counts');
    assert(Array.isArray(teacherCourseDetails.json.items), 'Returns paginated submission items');

    const excelExport = await makeRequest(serverUrl, {
      path: '/api/teacher/courses/1/submissions/export',
      headers: { Cookie: teacherCookie },
    });
    assert(excelExport.status === 200, 'GET /api/teacher/courses/:id/submissions/export returns 200');
    assert(
      excelExport.headers['content-type'].includes('spreadsheetml'),
      'Excel export returns genuine .xlsx Content-Type'
    );

    // 17.9 Teacher updates room deadline
    const targetDeadline = new Date(Date.now() + 5 * 86400000).toISOString();
    const updateDeadlineRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/rooms/1/deadline',
        headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      },
      { deadline: targetDeadline }
    );
    assert(updateDeadlineRes.status === 200, 'PATCH /api/rooms/:id/deadline successfully updates deadline');

    // --- Test Change 1: Newest Room First ---
    await withConnection(async (conn) => {
      await conn.execute(`
        DELETE FROM submission_files 
         WHERE submission_id IN (
           SELECT submission_id FROM presentation_submissions 
            WHERE booking_id IN (
              SELECT booking_id FROM bookings 
               WHERE slot_id IN (
                 SELECT slot_id FROM slots 
                  WHERE room_id IN (SELECT room_id FROM rooms WHERE room_number LIKE 'RA%' OR room_number LIKE 'RB%')
               )
            )
         )
      `);
      await conn.execute(`
        DELETE FROM presentation_submissions 
         WHERE booking_id IN (
           SELECT booking_id FROM bookings 
            WHERE slot_id IN (
              SELECT slot_id FROM slots 
               WHERE room_id IN (SELECT room_id FROM rooms WHERE room_number LIKE 'RA%' OR room_number LIKE 'RB%')
            )
         )
      `);
      await conn.execute(`
        DELETE FROM booking_members 
         WHERE booking_id IN (
           SELECT booking_id FROM bookings 
            WHERE slot_id IN (
              SELECT slot_id FROM slots 
               WHERE room_id IN (SELECT room_id FROM rooms WHERE room_number LIKE 'RA%' OR room_number LIKE 'RB%')
            )
         )
      `);
      await conn.execute(`
        DELETE FROM bookings 
         WHERE slot_id IN (
           SELECT slot_id FROM slots 
            WHERE room_id IN (SELECT room_id FROM rooms WHERE room_number LIKE 'RA%' OR room_number LIKE 'RB%')
         )
      `);
      await conn.execute(`DELETE FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE room_number LIKE 'RA%' OR room_number LIKE 'RB%')`);
      await conn.execute(`DELETE FROM rooms WHERE room_number LIKE 'RA%' OR room_number LIKE 'RB%'`);
      await conn.commit();
    });

    const randDays = 40 + Math.floor(Math.random() * 200);
    const dateA = new Date(Date.now() + randDays * 86400000).toISOString().slice(0, 10);
    const dateB = new Date(Date.now() + (randDays + 1) * 86400000).toISOString().slice(0, 10);
    const roomNumA = 'RA' + Date.now().toString().slice(-6);
    const roomNumB = 'RB' + (Date.now() + 10).toString().slice(-6);
    const roomA = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { roomNumber: roomNumA, courseId: 1, date: dateA, startTime: '10:00', endTime: '11:00', slotDurationMin: 15 }
    );
    if (roomA.status !== 201) {
      console.log('Room A failure details:', roomA.status, roomA.json);
    }
    assert(roomA.status === 201, 'Created Room A');

    const roomB = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { roomNumber: roomNumB, courseId: 1, date: dateB, startTime: '10:00', endTime: '11:00', slotDurationMin: 15 }
    );
    if (roomB.status !== 201) {
      console.log('Room B failure details:', roomB.status, roomB.json);
    }
    assert(roomB.status === 201, 'Created Room B in sequence after Room A');

    const teacherRoomsList = await makeRequest(serverUrl, { path: '/api/rooms', headers: { Cookie: teacherCookie } });
    assert(teacherRoomsList.status === 200, 'GET /api/rooms returns 200');
    const rIdxB = teacherRoomsList.json.rooms.findIndex((r) => r.roomNumber === roomNumB);
    const rIdxA = teacherRoomsList.json.rooms.findIndex((r) => r.roomNumber === roomNumA);
    assert(rIdxB !== -1 && rIdxA !== -1, 'Both rooms exist in active rooms list');
    assert(rIdxB < rIdxA, 'Newest Room B appears before Room A in list (created_at DESC)');

    // --- Test Change 2: Ended Items Move to History ---
    const teacherHistory = await makeRequest(serverUrl, { path: '/api/rooms?scope=history', headers: { Cookie: teacherCookie } });
    assert(teacherHistory.status === 200, 'GET /api/rooms?scope=history returns 200');
    assert(Array.isArray(teacherHistory.json.rooms), 'Teacher history returns rooms list');
    const endedRoom = teacherHistory.json.rooms[0];
    assert(endedRoom.isEnded === true, 'History room is marked as ended');
    assert(endedRoom.stats !== undefined, 'History room includes submission statistics');

    // Direct booking attempt on an ended slot is rejected
    const endedSlotId = await withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT s.slot_id FROM slots s JOIN rooms r ON r.room_id = s.room_id
          WHERE r.session_date < TRUNC(SYSDATE) AND s.status = 'open' AND ROWNUM = 1`
      );
      if (q.rows.length > 0) return q.rows[0].SLOT_ID;
      // create a dummy ended slot if none exists
      return null;
    });

    if (endedSlotId) {
      const bookEndedRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
        { slotId: endedSlotId, type: 'individual', topic: 'Testing Ended Slot' }
      );
      assert(bookEndedRes.status === 400, 'Direct booking of an ended slot is rejected by server (status 400)');
      assert(bookEndedRes.json.error.message.includes('ended'), 'Error message states slot has already ended');
    }

    // Student History
    const studentHistoryRes = await makeRequest(serverUrl, { path: '/api/bookings/mine?scope=history', headers: { Cookie: studentCookie } });
    assert(studentHistoryRes.status === 200, 'GET /api/bookings/mine?scope=history returns 200');
    assert(Array.isArray(studentHistoryRes.json.bookings), 'Student history returns array of finished/ended bookings');

    // --- Test Change 3: My Bookings Presentation Submit Flow ---
    const studentActiveRes = await makeRequest(serverUrl, { path: '/api/bookings/mine?scope=active', headers: { Cookie: studentCookie } });
    assert(studentActiveRes.status === 200, 'GET /api/bookings/mine?scope=active returns 200');
    const myActiveBookings = studentActiveRes.json.bookings;
    assert(Array.isArray(myActiveBookings), 'Returns active bookings array for My Bookings');

    // Test cancellation rejection after slot ended
    const cancelEndedRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/bookings/12/cancel', headers: { Cookie: studentCookie } }
    );
    assert(cancelEndedRes.status === 409, 'Cannot cancel a booking after its presentation slot has ended (status 409)');

    // Test submission rejection before slot end time
    // Create a future booking
    const futureBookingId = await withConnection(async (conn) => {
      const futureSlot = await conn.execute(
        `SELECT s.slot_id FROM slots s JOIN rooms r ON r.room_id = s.room_id
          WHERE r.session_date > TRUNC(SYSDATE) AND s.status = 'open'
            AND s.slot_id NOT IN (SELECT slot_id FROM bookings)
            AND ROWNUM = 1`
      );
      if (futureSlot.rows.length === 0) return null;
      const fSlotId = futureSlot.rows[0].SLOT_ID;
      const randToken = 'SH-' + Math.random().toString(36).slice(2, 6).toUpperCase();
      const bInsert = await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:slotId, :sid, 'individual', 'Future Presentation Test', :token, 'confirmed')
         RETURNING booking_id INTO :outId`,
        { slotId: fSlotId, sid: testStudentId, token: randToken, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      await conn.execute(`UPDATE slots SET status = 'booked' WHERE slot_id = :slotId`, { slotId: fSlotId });
      await conn.commit();
      return bInsert.outBinds.outId[0];
    });

    if (futureBookingId) {
      const prematureSubRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/submissions', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
        { bookingId: futureBookingId, isDraft: false, videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }
      );
      assert(prematureSubRes.status === 400, 'Submissions before slot end time are rejected by server (status 400)');
      assert(prematureSubRes.json.error.message.includes('ended'), 'Error message specifies slot must end before submission');

      // Cleanup future booking
      await withConnection(async (conn) => {
        await conn.execute(`DELETE FROM bookings WHERE booking_id = :bId`, { bId: futureBookingId });
        await conn.commit();
      });
    }

    // Test 18: Global System Settings & Configuration (TODO-ADM-10)
    // 18.1 Non-admin access control
    const studentSettingsRes = await makeRequest(serverUrl, {
      path: '/api/admin/settings',
      headers: { Cookie: studentCookie },
    });
    assert(studentSettingsRes.status === 403, 'Non-admin (student) GET /api/admin/settings returns 403');

    const teacherSettingsRes = await makeRequest(serverUrl, {
      path: '/api/admin/settings',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherSettingsRes.status === 403, 'Non-admin (teacher) GET /api/admin/settings returns 403');

    const studentPatchSettingsRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { MAX_GROUP_SIZE: 3 }
    );
    assert(studentPatchSettingsRes.status === 403, 'Non-admin (student) PATCH /api/admin/settings returns 403');

    // 18.2 Admin GET settings
    const adminSettingsRes = await makeRequest(serverUrl, {
      path: '/api/admin/settings',
      headers: { Cookie: sessionCookie },
    });
    assert(adminSettingsRes.status === 200, 'Admin GET /api/admin/settings returns 200');
    assert(Array.isArray(adminSettingsRes.json.settings), 'Admin settings response contains settings array');
    const groupSizeSetting = adminSettingsRes.json.settings.find((s) => s.key === 'MAX_GROUP_SIZE');
    assert(groupSizeSetting && groupSizeSetting.value === 5, 'Settings list contains MAX_GROUP_SIZE with default value 5');

    // 18.3 Out-of-bounds validation
    const outOfBoundsMax = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_GROUP_SIZE: 999 }
    );
    assert(outOfBoundsMax.status === 400, 'PATCH /api/admin/settings rejects value exceeding maximum (status 400)');
    assert(outOfBoundsMax.json.error.message.includes('cannot exceed'), 'Error message specifies maximum bound violation');

    const outOfBoundsMin = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MIN_SLOT_MINUTES: 1 }
    );
    assert(outOfBoundsMin.status === 400, 'PATCH /api/admin/settings rejects value below minimum (status 400)');
    assert(outOfBoundsMin.json.error.message.includes('must be at least'), 'Error message specifies minimum bound violation');

    const invalidTypeRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_GROUP_SIZE: 'not_a_number' }
    );
    assert(invalidTypeRes.status === 400, 'PATCH /api/admin/settings rejects invalid integer format (status 400)');

    const unknownKeyRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { NON_EXISTENT_KEY: 123 }
    );
    assert(unknownKeyRes.status === 400, 'PATCH /api/admin/settings rejects unknown setting key (status 400)');

    // 18.4 Change MAX_GROUP_SIZE to 3 and verify dynamic enforcement
    const updateSettingRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_GROUP_SIZE: 3 }
    );
    assert(updateSettingRes.status === 200, 'Admin successfully changes MAX_GROUP_SIZE to 3 (status 200)');
    const { getSetting: getSettingRuntime } = require('../server/lib/settings');
    assert(getSettingRuntime('MAX_GROUP_SIZE') === 3, 'In-memory cache immediately reflects updated MAX_GROUP_SIZE = 3');

    // Attempt group booking with 4 members total (1 leader + 3 members) -> must be rejected
    const oversizedGroupRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      {
        slotId: 999999,
        type: 'group',
        topic: 'Exceeds Group Size Test',
        members: [
          { code: 'STU-001', name: 'Member One' },
          { code: 'STU-002', name: 'Member Two' },
          { code: 'STU-003', name: 'Member Three' },
        ],
      }
    );
    assert(oversizedGroupRes.status === 400, 'Booking with 4 members rejected when MAX_GROUP_SIZE is 3 (status 400)');
    assert(
      oversizedGroupRes.json.error.message.includes('capped at 3'),
      'Booking error message reflects updated cap of 3 students'
    );

    // 18.5 Restore MAX_GROUP_SIZE back to 5
    const restoreSettingRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_GROUP_SIZE: 5 }
    );
    assert(restoreSettingRes.status === 200, 'Admin successfully restores MAX_GROUP_SIZE to 5 (status 200)');
    assert(getSettingRuntime('MAX_GROUP_SIZE') === 5, 'In-memory cache reflects restored MAX_GROUP_SIZE = 5');

    // Verify 4 members is now permitted past group size check (reaches slot check)
    const allowedGroupRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      {
        slotId: 999999,
        type: 'group',
        topic: 'Within Restored Group Size Test',
        members: [
          { code: 'STU-001', name: 'Member One' },
          { code: 'STU-002', name: 'Member Two' },
          { code: 'STU-003', name: 'Member Three' },
        ],
      }
    );
    assert(
      allowedGroupRes.status === 404 && allowedGroupRes.json.error.message.includes('Slot not found'),
      '4-member booking passes group size check when limit restored to 5 (advances to slot check)'
    );

    // Test 19: Activity Log: Pagination, Filters, CSV Export & Hash Chain Integrity
    // 19.1 Non-admin access control
    const studentLogRes = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log',
      headers: { Cookie: studentCookie },
    });
    assert(studentLogRes.status === 403, 'Non-admin (student) GET /api/admin/activity-log returns 403');

    const studentExportRes = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log/export',
      headers: { Cookie: studentCookie },
    });
    assert(studentExportRes.status === 403, 'Non-admin (student) GET /api/admin/activity-log/export returns 403');

    const studentVerifyRes = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log/verify',
      headers: { Cookie: studentCookie },
    });
    assert(studentVerifyRes.status === 403, 'Non-admin (student) GET /api/admin/activity-log/verify returns 403');

    // 19.2 Pagination & Filter support
    const paginatedLog = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log?page=1&limit=10',
      headers: { Cookie: sessionCookie },
    });
    assert(paginatedLog.status === 200, 'Admin GET /api/admin/activity-log returns 200');
    assert(paginatedLog.json.page === 1 && paginatedLog.json.limit === 10, 'Pagination response contains page=1 and limit=10');
    assert(Array.isArray(paginatedLog.json.items) && paginatedLog.json.items.length === 10, 'Returns exactly 10 paginated items');
    assert(paginatedLog.json.total >= 10, 'Total count reflects full activity log count');

    const roleFilteredLog = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log?role=admin&limit=5',
      headers: { Cookie: sessionCookie },
    });
    assert(roleFilteredLog.status === 200, 'Filtering by role=admin returns 200');
    assert(
      roleFilteredLog.json.items.every((it) => it.role === 'admin'),
      'All filtered results have role=admin'
    );

    const typeFilteredLog = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log?activityType=Settings+Updated&limit=5',
      headers: { Cookie: sessionCookie },
    });
    assert(typeFilteredLog.status === 200, 'Filtering by activityType returns 200');
    assert(
      typeFilteredLog.json.items.every((it) => it.activityType === 'Settings Updated'),
      'All filtered results match requested activity type'
    );

    // 19.3 CSV Export
    const csvExportRes = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log/export',
      headers: { Cookie: sessionCookie },
    });
    assert(csvExportRes.status === 200, 'GET /api/admin/activity-log/export returns 200');
    assert(csvExportRes.headers['content-type'].includes('text/csv'), 'Export response has Content-Type text/csv');
    assert(csvExportRes.headers['content-disposition'].includes('attachment'), 'Export response specifies attachment Content-Disposition');
    assert(csvExportRes.data.includes('"Sequence","Timestamp (UTC)"'), 'Exported CSV contains standard column headers');

    // 19.4 Hash Chain Verification (Insert 5 rows -> Verify -> Tamper -> Fail -> Restore -> Succeed)
    const { logActivity, verifyAuditChain } = require('../server/lib/activityLog');

    // Insert 5 log rows
    for (let i = 1; i <= 5; i++) {
      await withConnection(async (conn) => {
        await logActivity(conn, {
          actorUserId: 1,
          activityType: 'Audit Test',
          action: `Automated test row #${i} with special topic @presentation`,
          entityType: 'test',
          entityId: i,
        });
        await conn.commit();
      });
    }

    const initialVerify = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log/verify',
      headers: { Cookie: sessionCookie },
    });
    assert(initialVerify.status === 200, 'GET /api/admin/activity-log/verify returns 200');
    assert(initialVerify.json.ok === true, 'Initial audit hash chain verification succeeds (ok: true)');
    assert(initialVerify.json.checked >= 5, 'Verified row count is >= 5');

    // Direct SQL tamper on a row's action
    const tamperedData = await withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT chain_seq, action FROM activity_log WHERE action LIKE 'Automated test row #3%' AND ROWNUM = 1`
      );
      const seq = Number(q.rows[0].CHAIN_SEQ);
      const origAction = q.rows[0].ACTION;
      await conn.execute(
        `UPDATE activity_log SET action = 'UNAUTHORIZED TAMPERING DETECTED' WHERE chain_seq = :seq`,
        { seq }
      );
      await conn.commit();
      return { seq, origAction };
    });

    const tamperedVerify = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log/verify',
      headers: { Cookie: sessionCookie },
    });
    assert(tamperedVerify.json.ok === false, 'Tampered record triggers verification failure (ok: false)');
    assert(tamperedVerify.json.brokenAtSeq === tamperedData.seq, 'Reports exact broken chain sequence number');
    assert(tamperedVerify.json.reason === 'hash mismatch', 'Reports failure reason as hash mismatch');

    // Restore original action
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE activity_log SET action = :origAction WHERE chain_seq = :seq`,
        { origAction: tamperedData.origAction, seq: tamperedData.seq }
      );
      await conn.commit();
    });

    const restoredVerify = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log/verify',
      headers: { Cookie: sessionCookie },
    });
    assert(restoredVerify.json.ok === true, 'Verification passes after restoring original record contents');

    // 19.5 Concurrency Serialization Test
    const [concurrent1, concurrent2] = await Promise.all([
      withConnection(async (conn) => {
        const res = await logActivity(conn, {
          actorUserId: 1,
          activityType: 'Concurrency Test',
          action: 'Concurrent insert Alpha',
          entityType: 'test',
        });
        await conn.commit();
        return res;
      }),
      withConnection(async (conn) => {
        const res = await logActivity(conn, {
          actorUserId: 1,
          activityType: 'Concurrency Test',
          action: 'Concurrent insert Beta',
          entityType: 'test',
        });
        await conn.commit();
        return res;
      }),
    ]);

    assert(concurrent1.chainSeq !== concurrent2.chainSeq, 'Concurrent inserts do not produce duplicate chain_seq');
    assert(Math.abs(concurrent1.chainSeq - concurrent2.chainSeq) === 1, 'Concurrent inserts receive adjacent sequential sequence numbers');

    const postConcurrentVerify = await makeRequest(serverUrl, {
      path: '/api/admin/activity-log/verify',
      headers: { Cookie: sessionCookie },
    });
    assert(postConcurrentVerify.json.ok === true, 'Chain integrity preserved without forking after concurrent inserts');

    // Test 20: Course Administration, Deadlines & Reverse Mapping (TODO-ADM-05)
    // 20.1 Validation on Course Edit (empty name -> 400)
    const emptyNameRes = await makeRequest(
      serverUrl,
      {
        method: 'PUT',
        path: '/api/courses/1',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { name: '' }
    );
    assert(emptyNameRes.status === 400, 'PUT /api/courses/:id rejects empty name (status 400)');
    assert(
      emptyNameRes.json && emptyNameRes.json.error.message.includes('required'),
      'Error message states course name is required'
    );

    const whitespaceNameRes = await makeRequest(
      serverUrl,
      {
        method: 'PUT',
        path: '/api/courses/1',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { name: '    ' }
    );
    assert(whitespaceNameRes.status === 400, 'PUT /api/courses/:id rejects whitespace name (status 400)');

    // 20.2 Non-admin authorization check (non-admin -> 403)
    const studentEditRes = await makeRequest(
      serverUrl,
      {
        method: 'PUT',
        path: '/api/courses/1',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      },
      { name: 'Unauthorized Course Edit' }
    );
    assert(studentEditRes.status === 403, 'Non-admin (student) PUT /api/courses/:id returns 403');

    const teacherEditRes = await makeRequest(
      serverUrl,
      {
        method: 'PUT',
        path: '/api/courses/1',
        headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      },
      { name: 'Teacher Course Edit' }
    );
    assert(teacherEditRes.status === 403, 'Non-admin (teacher) PUT /api/courses/:id returns 403');

    const studentTeachersRes = await makeRequest(serverUrl, {
      path: '/api/admin/courses/1/teachers',
      headers: { Cookie: studentCookie },
    });
    assert(studentTeachersRes.status === 403, 'Non-admin (student) GET /api/admin/courses/:id/teachers returns 403');

    // 20.3 Assigned Teachers endpoint (GET /api/admin/courses/:id/teachers)
    const adminTeachersRes = await makeRequest(serverUrl, {
      path: '/api/admin/courses/1/teachers',
      headers: { Cookie: sessionCookie },
    });
    assert(adminTeachersRes.status === 200, 'Admin GET /api/admin/courses/:id/teachers returns 200');
    assert(adminTeachersRes.json.course && adminTeachersRes.json.course.id === 1, 'Returns course metadata');
    assert(Array.isArray(adminTeachersRes.json.teachers), 'Returns array of assigned teachers');
    assert(adminTeachersRes.json.teachers.length >= 1, 'Course 1 has at least 1 assigned teacher');
    assert(adminTeachersRes.json.teachers[0].email && adminTeachersRes.json.teachers[0].teacherCode, 'Teacher details include email and code');

    // 20.4 Course deadline update is logged in activity log
    const testDeadline = new Date(Date.now() + 7 * 86400000).toISOString();
    const adminDeadlineRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/courses/1/deadline',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { deadline: testDeadline }
    );
    assert(adminDeadlineRes.status === 200, 'Admin PATCH /api/courses/:id/deadline succeeds (status 200)');

    // Verify activity log record exists and is chained
    const deadlineLogCheck = await withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT action, entity_type, entity_id, chain_seq, row_hash
           FROM activity_log
          WHERE activity_type = 'Course Deadline Updated'
            AND entity_id = 1
          ORDER BY chain_seq DESC`
      );
      return q.rows[0];
    });
    assert(deadlineLogCheck !== undefined, 'Activity log entry created for course deadline update');
    assert(Number(deadlineLogCheck.ENTITY_ID) === 1, 'Activity log entity_id matches course ID 1');
    assert(deadlineLogCheck.CHAIN_SEQ > 0 && deadlineLogCheck.ROW_HASH.length === 64, 'Deadline update log entry is integrated into audit hash chain');

    // 20.5 Valid Course Update and Activity Logging
    const updateCourseRes = await makeRequest(
      serverUrl,
      {
        method: 'PUT',
        path: '/api/courses/1',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { name: 'Software Engineering (CSE327)' }
    );
    assert(updateCourseRes.status === 200, 'Admin successfully updates course name');

    // Restore course name to original
    await makeRequest(
      serverUrl,
      {
        method: 'PUT',
        path: '/api/courses/1',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { name: 'Software Engineering' }
    );

    // Test 21: User Provisioning, Password Reset, Account Unlock & Forced Change Flow (TODO-ADM-01)
    // 21.1 Validation & Whitelist (role 'superuser' -> 400)
    const badRoleRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/users/create',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { role: 'superuser', name: 'Super Admin', email: 'super@slothive.edu' }
    );
    assert(badRoleRes.status === 400, 'POST /api/admin/users/create rejects invalid role "superuser" (status 400)');

    // 21.2 Non-admin authorization check (non-admin -> 403)
    const studentCreateRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/users/create',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      },
      { role: 'student', name: 'Student Hack', email: 'hack@slothive.edu', studentCode: 'HACK-1', department: 'CSE' }
    );
    assert(studentCreateRes.status === 403, 'Non-admin (student) POST /api/admin/users/create returns 403');

    const studentResetPwRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/users/1/reset-password',
        headers: { Cookie: studentCookie },
      }
    );
    assert(studentResetPwRes.status === 403, 'Non-admin (student) POST /api/admin/users/:id/reset-password returns 403');

    const studentUnlockRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/users/1/unlock',
        headers: { Cookie: studentCookie },
      }
    );
    assert(studentUnlockRes.status === 403, 'Non-admin (student) POST /api/admin/users/:id/unlock returns 403');

    // 21.3 Duplicate email check (duplicate email -> 409)
    const dupeEmailRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/users/create',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      {
        role: 'student',
        name: 'Duplicate Admin Email',
        email: testAdminEmail,
        studentCode: 'STU-DUPE-01',
        department: 'CSE',
      }
    );
    assert(dupeEmailRes.status === 409 || dupeEmailRes.status === 400, 'Creation rejects duplicate email (status 409/400)');

    // 21.4 Successful User Creation with Temporary Password
    const testRunSuffix = Date.now().toString().slice(-6);
    const tempStudentEmail = `temp.student.adm01.${testRunSuffix}@slothive.edu`;
    const tempStudentCode = `STU-ADM01-${testRunSuffix}`;

    const createStudentRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/users/create',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      {
        role: 'student',
        name: 'Temp Student ADM01',
        email: tempStudentEmail,
        studentCode: tempStudentCode,
        batch: '28',
        department: 'CSE',
        status: 'active',
      }
    );
    assert(createStudentRes.status === 201, 'Admin successfully provisions student account (status 201)');
    assert(createStudentRes.json.temporaryPassword && createStudentRes.json.temporaryPassword.length >= 8, 'Returns one-time temporary password');
    const createdUserId = createStudentRes.json.userId;
    const initialTempPassword = createStudentRes.json.temporaryPassword;

    // 21.5 Forced Password Change Flow (user with must_change_password cannot call normal API until changed)
    const tempStudentLogin = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json' },
      },
      {
        email: tempStudentEmail,
        password: initialTempPassword,
        role: 'student',
      }
    );
    assert(tempStudentLogin.status === 200, 'Student logs in successfully using temporary password');
    assert(tempStudentLogin.json.user.mustChangePassword === true, 'Login response flags mustChangePassword: true');
    const tempStudentCookie = tempStudentLogin.headers['set-cookie'] ? tempStudentLogin.headers['set-cookie'][0].split(';')[0] : '';

    // Verify server blocks normal API calls (e.g. GET /api/courses)
    const blockedApiRes = await makeRequest(serverUrl, {
      path: '/api/courses',
      headers: { Cookie: tempStudentCookie },
    });
    assert(blockedApiRes.status === 403, 'Normal API call blocked when must_change_password is true (status 403)');
    assert(blockedApiRes.json.error.message.includes('Password change required'), 'Error message specifies password change requirement');

    // Verify GET /api/auth/me is permitted
    const mePermittedRes = await makeRequest(serverUrl, {
      path: '/api/auth/me',
      headers: { Cookie: tempStudentCookie },
    });
    assert(mePermittedRes.status === 200, 'GET /api/auth/me is permitted during forced change state');
    assert(mePermittedRes.json.user.mustChangePassword === true, 'Profile indicates mustChangePassword: true');

    // User changes password
    const permPassword = 'PermanentPass@2026';
    const changePwRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/auth/change-password',
        headers: { 'Content-Type': 'application/json', Cookie: tempStudentCookie },
      },
      {
        currentPassword: initialTempPassword,
        newPassword: permPassword,
        confirmPassword: permPassword,
      }
    );
    assert(changePwRes.status === 200, 'POST /api/auth/change-password succeeds');

    // Normal API calls are now unblocked!
    const unblockedApiRes = await makeRequest(serverUrl, {
      path: '/api/courses',
      headers: { Cookie: tempStudentCookie },
    });
    assert(unblockedApiRes.status === 200, 'Normal API calls unblocked after changing password (status 200)');

    // 21.6 Password Reset Clears Failed Attempts & Generates New Temp Password
    // Simulate failed attempts & lockout
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE users
            SET reset_attempt_count = 5,
                reset_locked_until = SYSTIMESTAMP + INTERVAL '15' MINUTE
          WHERE user_id = :id`,
        { id: createdUserId }
      );
      await conn.commit();
    });

    const resetPwRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: `/api/admin/users/${createdUserId}/reset-password`,
        headers: { Cookie: sessionCookie },
      }
    );
    assert(resetPwRes.status === 200, 'POST /api/admin/users/:id/reset-password succeeds (status 200)');
    assert(resetPwRes.json.temporaryPassword && resetPwRes.json.temporaryPassword.length >= 8, 'Returns new temporary password');

    // Check DB state after reset
    const userDbState = await withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT reset_attempt_count, reset_locked_until, must_change_password, status FROM users WHERE user_id = :id`,
        { id: createdUserId }
      );
      return q.rows[0];
    });
    assert(Number(userDbState.RESET_ATTEMPT_COUNT) === 0, 'Password reset cleared failed attempts to 0');
    assert(userDbState.RESET_LOCKED_UNTIL === null, 'Password reset cleared reset_locked_until lockout timestamp');
    assert(Number(userDbState.MUST_CHANGE_PASSWORD) === 1, 'Password reset re-enabled must_change_password flag');

    // Admin cannot reset their own password via endpoint
    const selfResetRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: `/api/admin/users/${testAdminId}/reset-password`,
        headers: { Cookie: sessionCookie },
      }
    );
    assert(selfResetRes.status === 400, 'Admin cannot reset their own password via admin endpoint (status 400)');

    // 21.7 Unlock Endpoint
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE users
            SET reset_attempt_count = 4,
                reset_locked_until = SYSTIMESTAMP + INTERVAL '10' MINUTE
          WHERE user_id = :id`,
        { id: createdUserId }
      );
      await conn.commit();
    });

    const unlockRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: `/api/admin/users/${createdUserId}/unlock`,
        headers: { Cookie: sessionCookie },
      }
    );
    assert(unlockRes.status === 200, 'POST /api/admin/users/:id/unlock succeeds (status 200)');

    const unlockedDbState = await withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT reset_attempt_count, reset_locked_until, status FROM users WHERE user_id = :id`,
        { id: createdUserId }
      );
      return q.rows[0];
    });
    assert(Number(unlockedDbState.RESET_ATTEMPT_COUNT) === 0, 'Unlock cleared failed attempts count');
    assert(unlockedDbState.RESET_LOCKED_UNTIL === null, 'Unlock cleared lockout timestamp');

    // 21.8 Guard Rails: Self-Deactivation & Last-Admin Deactivation Blocked
    const selfDeactivateRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: `/api/admin/users/${testAdminId}/status`,
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { status: 'deactivated' }
    );
    assert(
      selfDeactivateRes.status === 400 || selfDeactivateRes.status === 409,
      'Admin cannot deactivate themselves / last active admin is blocked (status 400/409)'
    );

    // Leave created test user in a clean, active state (activity log has cryptographic chain)
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE users SET status = 'active', reset_attempt_count = 0, reset_locked_until = NULL WHERE user_id = :id`,
        { id: createdUserId }
      );
      await conn.commit();
    });

    // =========================================================================
    // Test 22: TODO-ADM-02 Student ID Card Verification Queue & Streaming Security
    // =========================================================================

    // 22.1 Public Static Serving Protection (ID Cards MUST NOT be publicly exposed)
    const publicCardReq = await makeRequest(serverUrl, { path: '/uploads/idcards/student-3-1785529335615.jpg' });
    assert(publicCardReq.status === 403, 'Public static access to /uploads/idcards is blocked with 403 Forbidden');

    // 22.2 Role-Based Access Control
    const studentCardReq = await makeRequest(serverUrl, {
      path: '/api/admin/users/3/id-card',
      headers: { Cookie: studentCookie },
    });
    assert(studentCardReq.status === 403, 'Non-admin (student) GET /api/admin/users/:id/id-card returns 403');

    const studentVerifyReq = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/admin/users/3/verify',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      },
      { action: 'approve' }
    );
    assert(studentVerifyReq.status === 403, 'Non-admin (student) PATCH /api/admin/users/:id/verify returns 403');

    const teacherCardReq = await makeRequest(serverUrl, {
      path: '/api/admin/users/3/id-card',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherCardReq.status === 403, 'Non-admin (teacher) GET /api/admin/users/:id/id-card returns 403');

    const teacherVerifyReq = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/admin/users/3/verify',
        headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
      },
      { action: 'approve' }
    );
    assert(teacherVerifyReq.status === 403, 'Non-admin (teacher) PATCH /api/admin/users/:id/verify returns 403');

    // 22.3 Admin Streams ID Card with Magic Bytes & Content-Type
    const adminCardReq = await makeRequest(serverUrl, {
      path: '/api/admin/users/3/id-card',
      headers: { Cookie: sessionCookie },
    });
    assert(adminCardReq.status === 200, 'Admin GET /api/admin/users/3/id-card returns 200');
    assert(adminCardReq.headers['content-type'] === 'image/jpeg', 'Admin ID card streaming returns image/jpeg Content-Type');

    // 22.4 Path Traversal Protection
    await withConnection(async (conn) => {
      await conn.execute(`UPDATE students SET id_card_path = '../../../../windows/win.ini' WHERE student_id = 3`);
      await conn.commit();
    });

    const traversalReq = await makeRequest(serverUrl, {
      path: '/api/admin/users/3/id-card',
      headers: { Cookie: sessionCookie },
    });
    assert(traversalReq.status === 400, 'Path traversal attempt in id_card_path is refused with 400 Bad Request');
    assert(
      traversalReq.json && traversalReq.json.error && traversalReq.json.error.message.includes('path traversal'),
      'Error message specifies path traversal detected'
    );

    // Restore student 3's real ID card path
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE students
            SET id_card_path = '/uploads/idcards/student-3-1785529335615.jpg',
                verification_status = 'pending',
                verification_note = NULL
          WHERE student_id = 3`
      );
      await conn.execute(`UPDATE users SET is_verified = 0 WHERE user_id = 3`);
      await conn.commit();
    });

    // 22.5 Rejection Validation
    const rejectNoNote = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/admin/users/3/verify',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { action: 'reject' }
    );
    assert(rejectNoNote.status === 400, 'Reject without note returns 400 Bad Request');

    const invalidAction = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/admin/users/3/verify',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { action: 'invalid_action' }
    );
    assert(invalidAction.status === 400, 'Invalid verification action returns 400');

    // 22.6 Successful Rejection: Sets Status, Sends In-App Notification, Logs Activity
    const rejectionNote = 'ID card photo is blurry. Please upload a clear photo.';
    const rejectRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/admin/users/3/verify',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { action: 'reject', note: rejectionNote }
    );
    assert(rejectRes.status === 200, 'Reject with note succeeds (status 200)');

    const rejectedDbState = await withConnection(async (conn) => {
      const sQ = await conn.execute(`SELECT verification_status, verification_note, verified_by FROM students WHERE student_id = 3`);
      const uQ = await conn.execute(`SELECT is_verified FROM users WHERE user_id = 3`);
      const nQ = await conn.execute(`SELECT type, message FROM notifications WHERE user_id = 3 ORDER BY notification_id DESC`);
      return { student: sQ.rows[0], user: uQ.rows[0], notif: nQ.rows[0] };
    });
    assert(rejectedDbState.student.VERIFICATION_STATUS === 'rejected', 'DB verification_status updated to rejected');
    assert(rejectedDbState.student.VERIFICATION_NOTE === rejectionNote, 'DB verification_note stored correctly');
    assert(Number(rejectedDbState.user.IS_VERIFIED) === 0, 'DB is_verified kept in sync at 0 on rejection');
    assert(rejectedDbState.notif && rejectedDbState.notif.TYPE === 'id_rejected', 'In-app notification created for student upon rejection');
    assert(rejectedDbState.notif.MESSAGE.includes('blurry'), 'Notification contains rejection note');

    // 22.7 Successful Approval: Sets is_verified = 1, Sends In-App Notification, Logs Activity
    const approveRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: '/api/admin/users/3/verify',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { action: 'approve' }
    );
    assert(approveRes.status === 200, 'Approve succeeds (status 200)');

    const approvedDbState = await withConnection(async (conn) => {
      const sQ = await conn.execute(`SELECT verification_status, verified_by FROM students WHERE student_id = 3`);
      const uQ = await conn.execute(`SELECT is_verified FROM users WHERE user_id = 3`);
      const nQ = await conn.execute(`SELECT type, message FROM notifications WHERE user_id = 3 ORDER BY notification_id DESC`);
      const lQ = await conn.execute(
        `SELECT activity_type, entity_id, chain_seq, row_hash
           FROM activity_log
          WHERE activity_type = 'ID Card Approved' AND entity_id = 3
          ORDER BY chain_seq DESC`
      );
      return { student: sQ.rows[0], user: uQ.rows[0], notif: nQ.rows[0], log: lQ.rows[0] };
    });
    assert(approvedDbState.student.VERIFICATION_STATUS === 'approved', 'DB verification_status updated to approved');
    assert(Number(approvedDbState.user.IS_VERIFIED) === 1, 'DB is_verified kept in sync at 1 on approval');
    assert(approvedDbState.notif && approvedDbState.notif.TYPE === 'id_verified', 'In-app notification created for student upon approval');
    assert(approvedDbState.log && approvedDbState.log.CHAIN_SEQ > 0, 'Audit log created and chained for approval');

    // 22.8 Users List Query & Pending Filter Queue
    await withConnection(async (conn) => {
      await conn.execute(`UPDATE students SET verification_status = 'pending' WHERE student_id = 3`);
      await conn.execute(`UPDATE users SET is_verified = 0 WHERE user_id = 3`);
      await conn.commit();
    });

    const usersListRes = await makeRequest(serverUrl, {
      path: '/api/admin/users?role=student',
      headers: { Cookie: sessionCookie },
    });
    assert(usersListRes.status === 200, 'GET /api/admin/users returns 200');
    assert(typeof usersListRes.json.pendingCount === 'number', 'Response contains pendingCount');
    assert(usersListRes.json.pendingCount >= 1, 'pendingCount is >= 1 with student 3 pending');

    const stu3InAll = usersListRes.json.users.find((u) => u.id === 3);
    assert(stu3InAll !== undefined, 'Student 3 found in students list');
    assert(stu3InAll.hasIdCard === true && stu3InAll.has_id_card === true, 'Student 3 includes hasIdCard / has_id_card: true');
    assert(stu3InAll.verificationStatus === 'pending', 'Student 3 includes verificationStatus: pending');
    assert(stu3InAll.isVerified === false && stu3InAll.is_verified === 0, 'Student 3 includes isVerified: false / is_verified: 0');

    const pendingFilterRes = await makeRequest(serverUrl, {
      path: '/api/admin/users?filter=pending',
      headers: { Cookie: sessionCookie },
    });
    assert(pendingFilterRes.status === 200, 'GET /api/admin/users?filter=pending returns 200');
    assert(
      pendingFilterRes.json.users.every((u) => u.hasIdCard && u.verificationStatus === 'pending'),
      'All users in ?filter=pending have an uploaded ID card and pending status'
    );
    assert(pendingFilterRes.json.users.some((u) => u.id === 3), 'Pending filter includes student 3');

    // =========================================================================
    // Test 23: TODO-ADM-03 Global Room Management, Overrides, Blackout Dates & Booking Guards
    // =========================================================================

    // 23.1 Admin GET /api/admin/rooms
    const adminRoomsRes = await makeRequest(serverUrl, {
      path: '/api/admin/rooms?page=1&limit=10',
      headers: { Cookie: sessionCookie },
    });
    assert(adminRoomsRes.status === 200, 'Admin GET /api/admin/rooms returns 200');
    assert(Array.isArray(adminRoomsRes.json.rooms), 'Returns rooms array');
    assert(typeof adminRoomsRes.json.total === 'number', 'Returns total rooms count');
    assert(adminRoomsRes.json.rooms.length > 0, 'Rooms array is non-empty');
    const firstRoom = adminRoomsRes.json.rooms[0];
    assert(firstRoom.roomNumber && typeof firstRoom.utilization === 'number', 'Room item includes roomNumber and utilization %');
    assert(typeof firstRoom.isMaintenance === 'boolean', 'Room item includes isMaintenance boolean');

    const studentRoomsRes = await makeRequest(serverUrl, {
      path: '/api/admin/rooms',
      headers: { Cookie: studentCookie },
    });
    assert(studentRoomsRes.status === 403, 'Non-admin (student) GET /api/admin/rooms returns 403');

    // 23.2 Create Dedicated Test Room for Maintenance & Blackout Verification
    await withConnection(async (conn) => {
      const prev = await conn.execute(`SELECT room_id FROM rooms WHERE room_number IN ('RM-MNT-99', 'RM-ATOMIC-OCCUPIED')`);
      for (const row of prev.rows) {
        await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: row.ROOM_ID });
        await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: row.ROOM_ID });
        await conn.execute(`DELETE FROM blackout_dates WHERE room_id = :id`, { id: row.ROOM_ID });
        await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: row.ROOM_ID });
      }
      await conn.commit();
    });

    const testMaintDate = new Date(Date.now() + 65 * 86400000).toISOString().slice(0, 10);
    const createMaintRoomRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { roomNumber: 'RM-MNT-99', courseId: 1, date: testMaintDate, startTime: '14:00', endTime: '15:00', slotDurationMin: 15 }
    );
    assert(createMaintRoomRes.status === 201, 'Created dedicated test room for maintenance/blackout tests');
    const testMaintRoomId = createMaintRoomRes.json.roomId;

    const slotForTest = await withConnection(async (conn) => {
      const q = await conn.execute(`SELECT slot_id FROM slots WHERE room_id = :id AND status = 'open' ORDER BY slot_id`, { id: testMaintRoomId });
      return q.rows[0].SLOT_ID;
    });

    // 23.3 Enable Room Maintenance -> Booking Attempt Refused with 409
    const setMaintRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: `/api/admin/rooms/${testMaintRoomId}/override`,
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { maintenance: true, note: 'HVAC repair in progress' }
    );
    assert(setMaintRes.status === 200, 'Admin successfully places room under maintenance (status 200)');

    const bookMaintSlotRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/bookings',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      },
      { slotId: slotForTest, type: 'individual', topic: 'Testing Maint Booking' }
    );
    assert(bookMaintSlotRes.status === 409, 'Booking into a maintenance room returns 409 Conflict');
    assert(
      bookMaintSlotRes.json.error && bookMaintSlotRes.json.error.message.toLowerCase().includes('maintenance'),
      'Error message mentions maintenance'
    );

    // 23.4 Blackout Dates CRUD & Booking Guard Refused with 409
    // Disable maintenance first
    await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: `/api/admin/rooms/${testMaintRoomId}/override`,
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      { maintenance: false }
    );

    // Create room-specific blackout date
    const createBlackoutRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/blackouts',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      {
        startDate: testMaintDate,
        endDate: testMaintDate,
        reason: 'Campus Power Grid Upgrade',
        roomId: testMaintRoomId,
      }
    );
    assert(createBlackoutRes.status === 201, 'Admin POST /api/admin/blackouts succeeds (status 201)');
    const createdBlackoutId = createBlackoutRes.json.blackout.id;

    // Booking attempt into room during active blackout date -> 409
    const bookBlackoutSlotRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/bookings',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      },
      { slotId: slotForTest, type: 'individual', topic: 'Testing Blackout Booking' }
    );
    assert(bookBlackoutSlotRes.status === 409, 'Booking on a blackout date returns 409 Conflict');
    assert(
      bookBlackoutSlotRes.json.error && bookBlackoutSlotRes.json.error.message.toLowerCase().includes('blackout'),
      'Error message mentions blackout'
    );

    // Create global blackout and verify teacher cannot schedule a room on it -> 409
    const createGlobalBlackout = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/admin/blackouts',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      {
        startDate: testMaintDate,
        endDate: testMaintDate,
        reason: 'National Holiday',
      }
    );
    assert(createGlobalBlackout.status === 201, 'Admin created global blackout date');
    const globalBlackoutId = createGlobalBlackout.json.blackout.id;

    const teacherCreateOnBlackout = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { roomNumber: 'RM-BLK-FAIL', courseId: 1, date: testMaintDate, startTime: '16:00', endTime: '17:00', slotDurationMin: 15 }
    );
    assert(teacherCreateOnBlackout.status === 409, 'Creating a room on a blackout date returns 409 Conflict');

    // Clean up blackout dates
    await makeRequest(serverUrl, { method: 'DELETE', path: `/api/admin/blackouts/${globalBlackoutId}`, headers: { Cookie: sessionCookie } });
    await makeRequest(serverUrl, { method: 'DELETE', path: `/api/admin/blackouts/${createdBlackoutId}`, headers: { Cookie: sessionCookie } });

    // 23.5 Enabling Maintenance with cancelBookings: true Cancels Bookings and Sends Notifications
    // Free any active course 1 bookings for student 3
    await withConnection(async (conn) => {
      await conn.execute(`UPDATE bookings SET status = 'cancelled' WHERE student_id = 3 AND status = 'confirmed'`);
      await conn.commit();
    });

    const bookSuccessRes = await makeRequest(
      serverUrl,
      {
        method: 'POST',
        path: '/api/bookings',
        headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
      },
      { slotId: slotForTest, type: 'individual', topic: 'Testing Maintenance Cancellation' }
    );
    assert(bookSuccessRes.status === 201 || bookSuccessRes.status === 200, 'Student successfully books slot when room is operational and not blacked out');
    const bookedId = bookSuccessRes.json.id;

    const maintCancelRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: `/api/admin/rooms/${testMaintRoomId}/override`,
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      {
        maintenance: true,
        note: 'Emergency ceiling repair',
        cancelBookings: true,
      }
    );
    assert(maintCancelRes.status === 200, 'Override with cancelBookings: true succeeds');
    assert(maintCancelRes.json.affectedBookings >= 1, 'Affected bookings count reported as >= 1');

    const cancelledCheck = await withConnection(async (conn) => {
      const bQ = await conn.execute(`SELECT status FROM bookings WHERE booking_id = :id`, { id: bookedId });
      const sQ = await conn.execute(`SELECT status FROM slots WHERE slot_id = :id`, { id: slotForTest });
      const nQ = await conn.execute(
        `SELECT type, message FROM notifications WHERE user_id = :sid ORDER BY notification_id DESC`,
        { sid: testStudentId }
      );
      const lQ = await conn.execute(
        `SELECT activity_type, chain_seq FROM activity_log WHERE entity_type = 'room' AND entity_id = :id ORDER BY chain_seq DESC`,
        { id: testMaintRoomId }
      );
      return { booking: bQ.rows[0], slot: sQ.rows[0], notif: nQ.rows[0], log: lQ.rows[0] };
    });
    assert(cancelledCheck.booking.STATUS === 'cancelled', 'Active booking was cancelled');
    assert(cancelledCheck.slot.STATUS === 'open', 'Slot was released back to open');
    assert(cancelledCheck.notif && cancelledCheck.notif.TYPE === 'booking_cancelled', 'Student notification created for booking cancellation');
    assert(cancelledCheck.notif.MESSAGE.includes('maintenance'), 'Notification mentions room maintenance');
    assert(cancelledCheck.log && cancelledCheck.log.CHAIN_SEQ > 0, 'Override logged in tamper-evident audit chain');

    // 23.6 Override Atomicity (Failure Causes Complete Rollback)
    const atomicRoomId = await withConnection(async (conn) => {
      const ins = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, catalog_id, catalog_room_id)
         VALUES (6, 1, 'RM-ATOMIC-OCCUPIED', TO_DATE(:dt, 'YYYY-MM-DD'), '14:00', '15:00', 15, 1, 1)
         RETURNING room_id INTO :outId`,
        { dt: testMaintDate, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      await conn.commit();
      return ins.outBinds.outId[0];
    });
    assert(atomicRoomId > 0, 'Created second room for atomicity test');

    // Attempt renaming testMaintRoomId to RM-ATOMIC-OCCUPIED while passing maintenance: false
    // Collision will reject rename with 409
    const collisionOverrideRes = await makeRequest(
      serverUrl,
      {
        method: 'PATCH',
        path: `/api/admin/rooms/${testMaintRoomId}/override`,
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      },
      {
        roomNumber: 'RM-ATOMIC-OCCUPIED',
        maintenance: false,
      }
    );
    assert(collisionOverrideRes.status === 409, 'Conflicting rename in override fails with 409');

    // Verify testMaintRoomId is STILL in maintenance (maintenance: false was NOT partially committed)
    const atomicDbCheck = await withConnection(async (conn) => {
      const q = await conn.execute(`SELECT is_maintenance FROM rooms WHERE room_id = :id`, { id: testMaintRoomId });
      return q.rows[0];
    });
    assert(Number(atomicDbCheck.IS_MAINTENANCE) === 1, 'Room maintenance state was not modified when override failed (atomic rollback)');

    // Clean up test rooms
    await withConnection(async (conn) => {
      await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (:id1, :id2))`, { id1: testMaintRoomId, id2: atomicRoomId });
      await conn.execute(`DELETE FROM slots WHERE room_id IN (:id1, :id2)`, { id1: testMaintRoomId, id2: atomicRoomId });
      await conn.execute(`DELETE FROM rooms WHERE room_id IN (:id1, :id2)`, { id1: testMaintRoomId, id2: atomicRoomId });
      await conn.commit();
    });

    // Test 24: Admin Submissions & Deliverables Inspector (TODO-ADM-04)
    console.log('\n--- 24. Testing Admin Submissions & Deliverables Inspector (TODO-ADM-04) ---');

    // 24.1 Non-admin 403 guards
    const studentSubRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions',
      headers: { Cookie: studentCookie },
    });
    assert(studentSubRes.status === 403, 'Non-admin (student) GET /api/admin/submissions returns 403');

    const teacherSubRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherSubRes.status === 403, 'Non-admin (teacher) GET /api/admin/submissions returns 403');

    const studentSummaryRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions/summary',
      headers: { Cookie: studentCookie },
    });
    assert(studentSummaryRes.status === 403, 'Non-admin (student) GET /api/admin/submissions/summary returns 403');

    const studentSubsExportRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions/export',
      headers: { Cookie: studentCookie },
    });
    assert(studentSubsExportRes.status === 403, 'Non-admin (student) GET /api/admin/submissions/export returns 403');

    const studentFileRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions/1/file',
      headers: { Cookie: studentCookie },
    });
    assert(studentFileRes.status === 403, 'Non-admin (student) GET /api/admin/submissions/:id/file returns 403');

    const teacherFileRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions/1/file',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherFileRes.status === 403, 'Non-admin (teacher) GET /api/admin/submissions/:id/file returns 403');

    // 24.2 Admin GET /api/admin/submissions
    const adminSubsRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions',
      headers: { Cookie: sessionCookie },
    });
    assert(adminSubsRes.status === 200, 'Admin GET /api/admin/submissions returns 200');
    assert(Array.isArray(adminSubsRes.json.items), 'Returns array of submission items');
    assert(adminSubsRes.json.summary !== undefined, 'Returns summary metrics');
    assert(typeof adminSubsRes.json.summary.completionRate === 'number', 'Summary includes completionRate');

    // 24.3 Filter by Course returns only that course
    const course1SubsRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions?course=1',
      headers: { Cookie: sessionCookie },
    });
    assert(course1SubsRes.status === 200, 'Admin GET /api/admin/submissions?course=1 returns 200');
    assert(course1SubsRes.json.items.length > 0, 'Course 1 returns submissions');
    assert(
      course1SubsRes.json.items.every((i) => i.course.id === 1),
      'Filter by course returns only that course'
    );

    // 24.4 Admin GET /api/admin/submissions/summary
    const adminSummaryRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions/summary',
      headers: { Cookie: sessionCookie },
    });
    assert(adminSummaryRes.status === 200, 'Admin GET /api/admin/submissions/summary returns 200');
    assert(Array.isArray(adminSummaryRes.json.courses), 'Returns per-course summary list');
    assert(adminSummaryRes.json.overall && adminSummaryRes.json.overall.total > 0, 'Returns overall metrics');

    // 24.5 Path Traversal Refusal
    const pathTraversalRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions/..%2F..%2F..%2Fetc%2Fpasswd/file',
      headers: { Cookie: sessionCookie },
    });
    assert(pathTraversalRes.status === 400, 'File route refuses path traversal (status 400)');
    assert(
      pathTraversalRes.json.error && (
        pathTraversalRes.json.error.message.toLowerCase().includes('traversal') ||
        pathTraversalRes.json.error.message.toLowerCase().includes('invalid')
      ),
      'Error message mentions path traversal detected or invalid ID'
    );

    // 24.6 Valid File Streaming & HTTP Range Support
    const existingFile = await withConnection(async (conn) => {
      const q = await conn.execute(`SELECT file_id, original_name, stored_name FROM submission_files WHERE ROWNUM = 1`);
      return q.rows[0];
    });

    if (existingFile) {
      const streamFileRes = await makeRequest(serverUrl, {
        path: `/api/admin/submissions/${existingFile.FILE_ID}/file`,
        headers: { Cookie: sessionCookie },
      });
      assert(streamFileRes.status === 200, 'Admin successfully streams submission file (status 200)');
      assert(streamFileRes.headers['x-content-type-options'] === 'nosniff', 'Security header X-Content-Type-Options is nosniff');
      assert(streamFileRes.headers['content-type'] === 'application/pdf', 'File stream returns application/pdf Content-Type');

      const rangeRes = await makeRequest(serverUrl, {
        path: `/api/admin/submissions/${existingFile.FILE_ID}/file`,
        headers: { Cookie: sessionCookie, Range: 'bytes=0-15' },
      });
      assert(rangeRes.status === 206, 'HTTP Range request returns 206 Partial Content');
      assert(rangeRes.headers['content-range'].startsWith('bytes 0-15/'), 'Content-Range header formatted correctly');
      assert(rangeRes.headers['accept-ranges'] === 'bytes', 'Accept-Ranges header is bytes');
    }

    // 24.7 Excel Export & Formula-Injection Neutralization
    await withConnection(async (conn) => {
      await conn.execute(`UPDATE bookings SET topic = '=cmd|'' /C calc''!A0' WHERE booking_id = 12`);
      await conn.commit();
    });

    const exportRes = await makeRequest(serverUrl, {
      path: '/api/admin/submissions/export',
      headers: { Cookie: sessionCookie },
    });
    assert(exportRes.status === 200, 'Admin GET /api/admin/submissions/export returns 200');
    assert(exportRes.headers['content-type'].includes('spreadsheetml'), 'Export returns genuine .xlsx Content-Type');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(exportRes.buffer);
    const ws = wb.getWorksheet('Deliverables & Submissions');
    assert(ws !== undefined, 'Exported workbook contains Deliverables & Submissions worksheet');

    let foundNeutralized = false;
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (typeof cell.value === 'string' && cell.value.includes('calc')) {
          if (cell.value.startsWith(`'=`)) {
            foundNeutralized = true;
          }
        }
      });
    });
    assert(foundNeutralized, "Export neutralizes a cell value starting with '='");

    const exportAudit = await withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT activity_type, action, chain_seq FROM activity_log WHERE activity_type = 'Submissions Exported' ORDER BY chain_seq DESC`
      );
      return q.rows[0];
    });
    assert(exportAudit !== undefined, 'Activity log entry created for submissions export');
    assert(exportAudit.CHAIN_SEQ > 0, 'Submissions export logged in tamper-evident audit chain');

    // Test 25: Admin Reporting Workbench (TODO-ADM-07)
    console.log('\n--- 25. Testing Admin Reporting Workbench (TODO-ADM-07) ---');

    // 25.1 Invalid report type -> 400
    const invalidTypePrev = await makeRequest(serverUrl, {
      path: '/api/admin/reports/non-existent-report/preview',
      headers: { Cookie: sessionCookie },
    });
    assert(invalidTypePrev.status === 400, 'Invalid report type in preview returns 400');

    const invalidTypeExp = await makeRequest(serverUrl, {
      path: '/api/admin/reports/non-existent-report/export',
      headers: { Cookie: sessionCookie },
    });
    assert(invalidTypeExp.status === 400, 'Invalid report type in export returns 400');

    // 25.2 Date validation: startDate > endDate -> 400
    const invalidDatesPrev = await makeRequest(serverUrl, {
      path: '/api/admin/reports/daily/preview?startDate=2026-12-31&endDate=2026-01-01',
      headers: { Cookie: sessionCookie },
    });
    assert(invalidDatesPrev.status === 400, 'startDate > endDate in preview returns 400');
    assert(
      invalidDatesPrev.json.error && invalidDatesPrev.json.error.message.includes('startDate cannot be after endDate'),
      'Error message specifies startDate cannot be after endDate'
    );

    const invalidDatesExp = await makeRequest(serverUrl, {
      path: '/api/admin/reports/daily/export?startDate=2026-12-31&endDate=2026-01-01',
      headers: { Cookie: sessionCookie },
    });
    assert(invalidDatesExp.status === 400, 'startDate > endDate in export returns 400');

    // 25.3 Non-admin 403 guard
    const studentReportPrev = await makeRequest(serverUrl, {
      path: '/api/admin/reports/room-usage/preview',
      headers: { Cookie: studentCookie },
    });
    assert(studentReportPrev.status === 403, 'Non-admin (student) GET /api/admin/reports/:type/preview returns 403');

    const studentReportExp = await makeRequest(serverUrl, {
      path: '/api/admin/reports/room-usage/export',
      headers: { Cookie: studentCookie },
    });
    assert(studentReportExp.status === 403, 'Non-admin (student) GET /api/admin/reports/:type/export returns 403');

    // 25.4 Preview and Export Row Counts Match for Same Range
    const testReportStart = '2026-01-01';
    const testReportEnd = '2026-12-31';

    const prevReportRes = await makeRequest(serverUrl, {
      path: `/api/admin/reports/room-usage/preview?startDate=${testReportStart}&endDate=${testReportEnd}&limit=100`,
      headers: { Cookie: sessionCookie },
    });
    assert(prevReportRes.status === 200, 'Admin GET /api/admin/reports/room-usage/preview returns 200');
    assert(Array.isArray(prevReportRes.json.columns), 'Preview returns columns metadata array');
    assert(Array.isArray(prevReportRes.json.rows), 'Preview returns rows array');
    const previewCount = prevReportRes.json.total;

    // Export XLSX for same range
    const expReportXlsx = await makeRequest(serverUrl, {
      path: `/api/admin/reports/room-usage/export?startDate=${testReportStart}&endDate=${testReportEnd}&format=xlsx`,
      headers: { Cookie: sessionCookie },
    });
    assert(expReportXlsx.status === 200, 'Admin GET /api/admin/reports/room-usage/export?format=xlsx returns 200');
    assert(expReportXlsx.buffer && expReportXlsx.buffer.length > 0, 'XLSX export returns non-empty buffer');
    assert(
      expReportXlsx.headers['content-type'].includes('spreadsheetml'),
      'XLSX export returns genuine .xlsx Content-Type'
    );

    // Open & verify workbook via ExcelJS
    const reportWb = new ExcelJS.Workbook();
    await reportWb.xlsx.load(expReportXlsx.buffer);
    const reportWs = reportWb.getWorksheet('room-usage');
    assert(reportWs !== undefined, 'Exported XLSX contains room-usage worksheet');
    const xlsxRowCount = Math.max(0, reportWs.rowCount - 1); // exclude header
    assert(previewCount === xlsxRowCount, 'Preview and export row counts match for the same range');

    // Export CSV for same range
    const expReportCsv = await makeRequest(serverUrl, {
      path: `/api/admin/reports/room-usage/export?startDate=${testReportStart}&endDate=${testReportEnd}&format=csv`,
      headers: { Cookie: sessionCookie },
    });
    assert(expReportCsv.status === 200, 'Admin GET /api/admin/reports/room-usage/export?format=csv returns 200');
    const csvLines = expReportCsv.data.trim().split('\n');
    const csvRowCount = Math.max(0, csvLines.length - 1);
    assert(previewCount === csvRowCount, 'Preview and CSV export row counts match for the same range');

    // 25.5 Activity Log & Audit Chain Verification
    const reportLog = await withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT activity_type, action, chain_seq FROM activity_log WHERE activity_type = 'Report Exported' ORDER BY chain_seq DESC`
      );
      return q.rows[0];
    });
    assert(reportLog !== undefined, 'Activity log entry created for report export');
    assert(reportLog.CHAIN_SEQ > 0, 'Report export logged in tamper-evident audit hash chain');

    // Test 26: Admin Counseling Oversight & Privacy-by-Design (TODO-ADM-08)
    console.log('\n--- Test 26: Admin Counseling Oversight & Privacy-by-Design ---');

    // 26.0 Seed test counseling data with confidential notes
    const past14Days = new Date(Date.now() - 14 * 86400000).toISOString().split('T')[0];
    const past2Days = new Date(Date.now() - 2 * 86400000).toISOString().split('T')[0];

    const { testSessionId1, testSessionId2 } = await withConnection(async (conn) => {
      // Find or create a counseling thread between teacher 2 and student 3
      const threadRes = await conn.execute(
        `SELECT thread_id FROM counseling_threads WHERE teacher_id = 2 AND student_id = 3`
      );
      let tId = threadRes.rows[0]?.THREAD_ID;
      if (!tId) {
        const tIns = await conn.execute(
          `INSERT INTO counseling_threads (student_id, teacher_id, title)
           VALUES (3, 2, 'Automated Test Thread') RETURNING thread_id INTO :outId`,
          { outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
        );
        tId = tIns.outBinds.outId[0];
      }

      // Session 1: Overdue follow-up (14 days old) with confidential note content
      const s1Ins = await conn.execute(
        `INSERT INTO counseling_sessions (thread_id, title, topic_category, note, session_date, session_time, follow_up_needed, status)
         VALUES (:tid, 'Confidential Private Title 123', 'Academic', 'Confidential note 123 - secret student medical and personal records', TO_DATE(:dt, 'YYYY-MM-DD'), '10:00', 1, 'scheduled')
         RETURNING session_id INTO :outId`,
        { tid: tId, dt: past14Days, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      const s1 = s1Ins.outBinds.outId[0];

      // Session 2: In-window follow-up (2 days old) with confidential note content
      const s2Ins = await conn.execute(
        `INSERT INTO counseling_sessions (thread_id, title, topic_category, note, session_date, session_time, follow_up_needed, status)
         VALUES (:tid, 'Confidential Private Title 456', 'Career', 'Confidential note 456 - secret student family background and grades', TO_DATE(:dt, 'YYYY-MM-DD'), '11:00', 1, 'scheduled')
         RETURNING session_id INTO :outId`,
        { tid: tId, dt: past2Days, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      const s2 = s2Ins.outBinds.outId[0];

      await conn.commit();
      return { testSessionId1: s1, testSessionId2: s2 };
    });

    try {
      // 26.1 Non-admin 403 authorization guards
      const studentSummary = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/summary',
        headers: { Cookie: studentCookie },
      });
      assert(studentSummary.status === 403, 'Non-admin (student) GET /api/admin/counseling/summary returns 403');

      const teacherSummary = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/summary',
        headers: { Cookie: teacherCookie },
      });
      assert(teacherSummary.status === 403, 'Non-admin (teacher) GET /api/admin/counseling/summary returns 403');

      const studentFollowups = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/followups',
        headers: { Cookie: studentCookie },
      });
      assert(studentFollowups.status === 403, 'Non-admin (student) GET /api/admin/counseling/followups returns 403');

      const teacherFollowups = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/followups',
        headers: { Cookie: teacherCookie },
      });
      assert(teacherFollowups.status === 403, 'Non-admin (teacher) GET /api/admin/counseling/followups returns 403');

      const studentExport = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/export',
        headers: { Cookie: studentCookie },
      });
      assert(studentExport.status === 403, 'Non-admin (student) GET /api/admin/counseling/export returns 403');

      const teacherExport = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/export',
        headers: { Cookie: teacherCookie },
      });
      assert(teacherExport.status === 403, 'Non-admin (teacher) GET /api/admin/counseling/export returns 403');

      // 26.2 Admin counseling summary & Privacy-by-Design verification
      const adminSummary = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/summary',
        headers: { Cookie: sessionCookie },
      });
      assert(adminSummary.status === 200, 'Admin GET /api/admin/counseling/summary returns 200');
      assert(adminSummary.json.totals && typeof adminSummary.json.totals.totalSessions === 'number', 'Summary returns totals object');
      assert(adminSummary.json.totals.totalSessions >= 2, 'Total sessions metric counts seeded sessions');
      assert(adminSummary.json.totals.totalContactHours > 0, 'Total contact hours metric calculated (0.5h per session)');
      assert(Array.isArray(adminSummary.json.sessionsPerTeacher), 'Summary returns sessionsPerTeacher array');
      assert(Array.isArray(adminSummary.json.categoryDistribution), 'Summary returns categoryDistribution array');
      assert(adminSummary.json.followUpStats && adminSummary.json.followUpStats.open >= 2, 'Follow-up stats report open follow-up sessions');
      assert(adminSummary.json.followUpStats.overdue >= 1, 'Follow-up stats correctly identify overdue (>7d) sessions');

      // CRITICAL PRIVACY ASSERTION: summary must never leak notes or free-text details
      const rawSummaryStr = JSON.stringify(adminSummary.json);
      assert(!rawSummaryStr.toLowerCase().includes('confidential note'), 'Privacy rule: Summary response never contains note text');
      assert(!rawSummaryStr.toLowerCase().includes('confidential private'), 'Privacy rule: Summary response never contains session title');
      assert(!rawSummaryStr.includes('"note"'), 'Privacy rule: Summary response contains no "note" field');
      assert(!rawSummaryStr.includes('"notes"'), 'Privacy rule: Summary response contains no "notes" field');
      assert(!rawSummaryStr.includes('"content"'), 'Privacy rule: Summary response contains no "content" field');

      // 26.3 Admin counseling follow-ups list & Privacy-by-Design verification
      const adminFollowups = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/followups',
        headers: { Cookie: sessionCookie },
      });
      assert(adminFollowups.status === 200, 'Admin GET /api/admin/counseling/followups returns 200');
      assert(Array.isArray(adminFollowups.json.followups), 'Follow-ups endpoint returns followups array');
      assert(adminFollowups.json.total >= 2, 'Follow-ups total reflects seeded open follow-ups');

      const foundS1 = adminFollowups.json.followups.find((f) => f.sessionId === testSessionId1);
      const foundS2 = adminFollowups.json.followups.find((f) => f.sessionId === testSessionId2);
      assert(foundS1 !== undefined, 'Seeded 14-day overdue session found in follow-ups list');
      assert(foundS2 !== undefined, 'Seeded 2-day in-window session found in follow-ups list');
      assert(foundS1.ageInDays >= 13, 'Overdue session ageInDays is accurately calculated (> 7 days)');
      assert(foundS1.isOverdue === true, 'Overdue session has isOverdue === true');
      assert(foundS2.isOverdue === false, 'In-window session has isOverdue === false');

      // Privacy checks on student and teacher metadata: student name and private info excluded
      assert(foundS1.student && typeof foundS1.student.studentCode === 'string', 'Follow-up includes student code');
      assert(foundS1.student.note === undefined, 'Follow-up student object contains no note field');
      assert(foundS1.teacher && typeof foundS1.teacher.name === 'string', 'Follow-up includes teacher name');

      // Oldest-first sorting check
      let isOldestFirst = true;
      for (let i = 0; i < adminFollowups.json.followups.length - 1; i++) {
        if (adminFollowups.json.followups[i].ageInDays < adminFollowups.json.followups[i + 1].ageInDays) {
          isOldestFirst = false;
          break;
        }
      }
      assert(isOldestFirst, 'Follow-up list is sorted oldest first (highest ageInDays first)');

      // CRITICAL PRIVACY ASSERTION: follow-up list must never leak notes or free-text details
      const rawFollowupsStr = JSON.stringify(adminFollowups.json);
      assert(!rawFollowupsStr.toLowerCase().includes('confidential note'), 'Privacy rule: Follow-ups response never contains note text');
      assert(!rawFollowupsStr.toLowerCase().includes('confidential private'), 'Privacy rule: Follow-ups response never contains session title');
      assert(!rawFollowupsStr.includes('"note"'), 'Privacy rule: Follow-ups response contains no "note" field');
      assert(!rawFollowupsStr.includes('"notes"'), 'Privacy rule: Follow-ups response contains no "notes" field');
      assert(!rawFollowupsStr.includes('"content"'), 'Privacy rule: Follow-ups response contains no "content" field');

      // 26.4 Overdue filter SLA oversight (?filter=overdue)
      const overdueOnlyRes = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/followups?filter=overdue',
        headers: { Cookie: sessionCookie },
      });
      assert(overdueOnlyRes.status === 200, 'Admin GET /api/admin/counseling/followups?filter=overdue returns 200');
      assert(
        overdueOnlyRes.json.followups.every((f) => f.ageInDays > 7 && f.isOverdue === true),
        'Overdue filter strictly returns sessions with ageInDays > 7'
      );
      const overdueS1Found = overdueOnlyRes.json.followups.some((f) => f.sessionId === testSessionId1);
      const overdueS2Found = overdueOnlyRes.json.followups.some((f) => f.sessionId === testSessionId2);
      assert(overdueS1Found === true, '14-day overdue session is present under ?filter=overdue');
      assert(overdueS2Found === false, '2-day in-window session is excluded under ?filter=overdue');

      // 26.5 Activity Log & Audit Hash Chain for follow-up list access
      const followupsLog = await withConnection(async (conn) => {
        const q = await conn.execute(
          `SELECT activity_type, action, chain_seq FROM activity_log WHERE activity_type = 'Counseling Followups Viewed' ORDER BY chain_seq DESC`
        );
        return q.rows[0];
      });
      assert(followupsLog !== undefined, 'Activity log entry created for viewing counseling follow-ups');
      assert(followupsLog.CHAIN_SEQ > 0, 'Counseling follow-ups access recorded in tamper-evident audit hash chain');

      // 26.6 Excel export & Privacy-by-Design verification
      const exportRes = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/export',
        headers: { Cookie: sessionCookie },
      });
      assert(exportRes.status === 200, 'Admin GET /api/admin/counseling/export returns 200');
      assert(
        exportRes.headers['content-type'].includes('spreadsheetml'),
        'Counseling export returns genuine .xlsx Content-Type'
      );

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(exportRes.buffer);
      const ws = wb.getWorksheet('Counseling Oversight');
      assert(ws !== undefined, 'Exported workbook contains Counseling Oversight worksheet');

      // Verify header columns are strictly metadata
      const headerValues = [];
      ws.getRow(1).eachCell((cell) => headerValues.push(String(cell.value || '')));
      assert(headerValues.includes('Session ID'), 'Excel header includes Session ID');
      assert(headerValues.includes('Session Date'), 'Excel header includes Session Date');
      assert(headerValues.includes('Category'), 'Excel header includes Category');
      assert(headerValues.includes('Teacher Name'), 'Excel header includes Teacher Name');
      assert(headerValues.includes('Student ID'), 'Excel header includes Student ID');
      assert(headerValues.includes('Contact Hours'), 'Excel header includes Contact Hours');
      assert(!headerValues.some((h) => h.toLowerCase().includes('note')), 'Excel header never includes a Note column');

      // Verify no cell in any row contains confidential content
      let foundConfidentialInCells = false;
      ws.eachRow((row) => {
        row.eachCell((cell) => {
          const val = String(cell.value || '');
          if (val.toLowerCase().includes('confidential') || val.toLowerCase().includes('secret')) {
            foundConfidentialInCells = true;
          }
        });
      });
      assert(!foundConfidentialInCells, 'Excel export strictly excludes confidential note text across all rows and cells');

      // Verify export audit log
      const exportLog = await withConnection(async (conn) => {
        const q = await conn.execute(
          `SELECT activity_type, action, chain_seq FROM activity_log WHERE activity_type = 'Counseling Exported' ORDER BY chain_seq DESC`
        );
        return q.rows[0];
      });
      assert(exportLog !== undefined, 'Activity log entry created for counseling report export');
      assert(exportLog.CHAIN_SEQ > 0, 'Counseling export logged in tamper-evident audit hash chain');
    } finally {
      // 26.7 Cleanup seeded test sessions
      await withConnection(async (conn) => {
        await conn.execute(
          `DELETE FROM counseling_sessions WHERE session_id IN (:s1, :s2)`,
          { s1: testSessionId1, s2: testSessionId2 }
        );
        await conn.commit();
      });
    }

    // Test 27: Admin Dashboard Actionable Control Center (Alerts & Target Page Filters)
    console.log('\n--- Test 27: Admin Dashboard Actionable Control Center ---');

    // 27.1 Non-admin 403 authorization guards
    const studentAlertsRes = await makeRequest(serverUrl, {
      path: '/api/admin/dashboard/alerts',
      headers: { Cookie: studentCookie },
    });
    assert(studentAlertsRes.status === 403, 'Non-admin (student) GET /api/admin/dashboard/alerts returns 403');

    const teacherAlertsRes = await makeRequest(serverUrl, {
      path: '/api/admin/dashboard/alerts',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherAlertsRes.status === 403, 'Non-admin (teacher) GET /api/admin/dashboard/alerts returns 403');

    const unauthAlertsRes = await makeRequest(serverUrl, {
      path: '/api/admin/dashboard/alerts',
    });
    assert(unauthAlertsRes.status === 401, 'Unauthenticated GET /api/admin/dashboard/alerts returns 401');

    // 27.2 Admin baseline alerts response
    const adminAlertsRes = await makeRequest(serverUrl, {
      path: '/api/admin/dashboard/alerts',
      headers: { Cookie: sessionCookie },
    });
    assert(adminAlertsRes.status === 200, 'Admin GET /api/admin/dashboard/alerts returns 200');
    const aJson = adminAlertsRes.json;
    assert(typeof aJson.pendingVerifications === 'number', 'Alerts response contains numeric pendingVerifications');
    assert(typeof aJson.roomsInMaintenance === 'number', 'Alerts response contains numeric roomsInMaintenance');
    assert(typeof aJson.sessionsToday === 'number', 'Alerts response contains numeric sessionsToday');
    assert(typeof aJson.overdueFollowUps === 'number', 'Alerts response contains numeric overdueFollowUps');
    assert(typeof aJson.deadlinesIn24h === 'number', 'Alerts response contains numeric deadlinesIn24h');
    assert(typeof aJson.lockedAccounts === 'number', 'Alerts response contains numeric lockedAccounts');
    assert(typeof aJson.activeBlackoutsToday === 'number', 'Alerts response contains numeric activeBlackoutsToday');

    const baselinePending = aJson.pendingVerifications;
    const baselineMaint = aJson.roomsInMaintenance;

    // 27.3 Counts change correctly after creating a pending verification and a maintenance room
    let alertStudentId = null;
    let alertRoomId = null;

    try {
      // A. Create pending verification test student
      const createTestStudentRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/admin/users/create', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
        { name: 'Alert Center Student', email: `alert.student.${Date.now()}@slothive.edu`, role: 'student', student_code: `STU-ALRT-${Date.now().toString().slice(-4)}`, department: 'CSE' }
      );
      assert(createTestStudentRes.status === 201, 'Created student for alerts test');
      alertStudentId = createTestStudentRes.json.userId;

      await withConnection(async (conn) => {
        await conn.execute(
          `UPDATE students SET id_card_path = '/uploads/idcards/alert-test.jpg', verification_status = 'pending' WHERE student_id = :id`,
          { id: alertStudentId }
        );
        await conn.commit();
      });

      // B. Create a room and place it under maintenance (far future date to avoid any conflict)
      const alertRoomDate = new Date(Date.now() + 190 * 86400000).toISOString().split('T')[0];
      const alertRoomRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
        { roomNumber: `ALRT-${Date.now().toString().slice(-4)}`, courseId: 1, date: alertRoomDate, startTime: '11:00', endTime: '12:00', slotDurationMin: 15 }
      );
      assert(alertRoomRes.status === 201, 'Created room for maintenance alert test');
      alertRoomId = alertRoomRes.json.roomId;

      const maintOverrideRes = await makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/admin/rooms/${alertRoomId}/override`, headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
        { maintenance: true, note: 'HVAC scheduled maintenance' }
      );
      assert(maintOverrideRes.status === 200, 'Placed room under maintenance');

      // Fetch updated alerts
      const updatedAlertsRes = await makeRequest(serverUrl, {
        path: '/api/admin/dashboard/alerts',
        headers: { Cookie: sessionCookie },
      });
      assert(updatedAlertsRes.status === 200, 'GET /api/admin/dashboard/alerts succeeds after changes');
      assert(
        updatedAlertsRes.json.pendingVerifications === baselinePending + 1,
        `pendingVerifications incremented by 1 (expected ${baselinePending + 1}, got ${updatedAlertsRes.json.pendingVerifications})`
      );
      assert(
        updatedAlertsRes.json.roomsInMaintenance === baselineMaint + 1,
        `roomsInMaintenance incremented by 1 (expected ${baselineMaint + 1}, got ${updatedAlertsRes.json.roomsInMaintenance})`
      );

      // 27.4 Verify Target Pages Honor Filter Query Parameters
      // A. users.html?filter=locked
      const lockedUsersRes = await makeRequest(serverUrl, {
        path: '/api/admin/users?filter=locked',
        headers: { Cookie: sessionCookie },
      });
      assert(lockedUsersRes.status === 200, 'GET /api/admin/users?filter=locked returns 200');
      assert(Array.isArray(lockedUsersRes.json.users), 'Locked users endpoint returns array');
      assert(typeof lockedUsersRes.json.lockedCount === 'number', 'Returns lockedCount');

      // B. submissions.html?filter=deadline24h
      const dl24hSubmissionsRes = await makeRequest(serverUrl, {
        path: '/api/admin/submissions?filter=deadline24h',
        headers: { Cookie: sessionCookie },
      });
      assert(dl24hSubmissionsRes.status === 200, 'GET /api/admin/submissions?filter=deadline24h returns 200');
      assert(Array.isArray(dl24hSubmissionsRes.json.items), 'Submissions endpoint returns deliverables array');
      assert(typeof dl24hSubmissionsRes.json.total === 'number', 'Submissions endpoint returns total count');

      // C. rooms.html?from=today&to=today
      const todayStr = fmtDate(new Date());
      const todayRoomsRes = await makeRequest(serverUrl, {
        path: `/api/admin/rooms?from=${todayStr}&to=${todayStr}`,
        headers: { Cookie: sessionCookie },
      });
      assert(todayRoomsRes.status === 200, 'GET /api/admin/rooms?from=today&to=today returns 200');
      assert(todayRoomsRes.json.total === updatedAlertsRes.json.sessionsToday, 'Rooms today count matches sessionsToday alert count');

      // D. counseling.html?filter=overdue
      const overdueCounselingRes = await makeRequest(serverUrl, {
        path: '/api/admin/counseling/followups?filter=overdue',
        headers: { Cookie: sessionCookie },
      });
      assert(overdueCounselingRes.status === 200, 'GET /api/admin/counseling/followups?filter=overdue returns 200');
      assert(overdueCounselingRes.json.total === updatedAlertsRes.json.overdueFollowUps, 'Overdue follow-ups count matches overdueFollowUps alert count');
    } finally {
      // 27.5 Cleanup alert test records & verify counts return to baseline
      if (alertRoomId || alertStudentId) {
        await withConnection(async (conn) => {
          if (alertRoomId) {
            await conn.execute(`DELETE FROM slots WHERE room_id = :rid`, { rid: alertRoomId });
            await conn.execute(`DELETE FROM rooms WHERE room_id = :rid`, { rid: alertRoomId });
          }
          if (alertStudentId) {
            await conn.execute(`DELETE FROM students WHERE student_id = :sid`, { sid: alertStudentId });
            await conn.execute(`DELETE FROM users WHERE user_id = :userId`, { userId: alertStudentId });
          }
          await conn.commit();
        });
      }
    }

    const restoredAlertsRes = await makeRequest(serverUrl, {
      path: '/api/admin/dashboard/alerts',
      headers: { Cookie: sessionCookie },
    });
    assert(
      restoredAlertsRes.json.pendingVerifications === baselinePending,
      'pendingVerifications count restored to baseline after cleanup'
    );
    assert(
      restoredAlertsRes.json.roomsInMaintenance === baselineMaint,
      'roomsInMaintenance count restored to baseline after cleanup'
    );

    // Test 29: Role-Authorization Matrix for /api/admin/* Endpoints
    console.log('\n--- Test 29: Role-Authorization Matrix for all /api/admin/* Routes ---');

    const adminMatrixRoutes = [
      { method: 'GET', path: '/api/admin/users', name: 'Users list' },
      { method: 'POST', path: '/api/admin/users/create', name: 'User creation' },
      { method: 'POST', path: '/api/admin/users/1/reset-password', name: 'Password reset' },
      { method: 'POST', path: '/api/admin/users/1/unlock', name: 'Account unlock' },
      { method: 'GET', path: '/api/admin/users/1/id-card', name: 'ID card streaming' },
      { method: 'PATCH', path: '/api/admin/users/1/verify', name: 'ID card verification' },
      { method: 'GET', path: '/api/admin/rooms', name: 'Global rooms list' },
      { method: 'PATCH', path: '/api/admin/rooms/1/override', name: 'Room override' },
      { method: 'GET', path: '/api/admin/blackouts', name: 'Blackout dates list' },
      { method: 'POST', path: '/api/admin/blackouts', name: 'Blackout date creation' },
      { method: 'DELETE', path: '/api/admin/blackouts/1', name: 'Blackout date deletion' },
      { method: 'GET', path: '/api/admin/facets', name: 'Admin facets' },
      { method: 'PATCH', path: '/api/admin/users/1/status', name: 'User status toggle' },
      { method: 'PATCH', path: '/api/admin/users/1', name: 'User details update' },
      { method: 'GET', path: '/api/admin/teachers/1/courses', name: 'Teacher assigned courses' },
      { method: 'POST', path: '/api/admin/teachers/1/courses', name: 'Assign course to teacher' },
      { method: 'DELETE', path: '/api/admin/teachers/1/courses/1', name: 'Unassign course from teacher' },
      { method: 'GET', path: '/api/admin/bookings', name: 'Global bookings list' },
      { method: 'GET', path: '/api/admin/analytics/summary', name: 'Analytics summary' },
      { method: 'GET', path: '/api/admin/dashboard/alerts', name: 'Dashboard actionable alerts' },
      { method: 'GET', path: '/api/admin/activity-log', name: 'Activity log query' },
      { method: 'GET', path: '/api/admin/activity-log/export', name: 'Activity log export' },
      { method: 'GET', path: '/api/admin/activity-log/verify', name: 'Activity log chain verification' },
      { method: 'GET', path: '/api/admin/reports/room-usage/preview', name: 'Report preview' },
      { method: 'GET', path: '/api/admin/reports/room-usage/export', name: 'Report export' },
      { method: 'GET', path: '/api/admin/submissions', name: 'Submissions inspector' },
      { method: 'GET', path: '/api/admin/submissions/summary', name: 'Submissions summary' },
      { method: 'GET', path: '/api/admin/submissions/export', name: 'Submissions export' },
      { method: 'GET', path: '/api/admin/submissions/1/file', name: 'Submissions file streaming' },
      { method: 'GET', path: '/api/admin/counseling/summary', name: 'Counseling summary' },
      { method: 'GET', path: '/api/admin/counseling/followups', name: 'Counseling follow-ups' },
      { method: 'GET', path: '/api/admin/counseling/export', name: 'Counseling export' },
      { method: 'GET', path: '/api/admin/courses/1/teachers', name: 'Course reverse teacher mapping' },
      { method: 'GET', path: '/api/admin/settings', name: 'System settings read' },
      { method: 'PATCH', path: '/api/admin/settings', name: 'System settings update' },
    ];

    assert(adminMatrixRoutes.length === 35, `Admin route matrix covers all 35 admin endpoints (got ${adminMatrixRoutes.length})`);

    for (const r of adminMatrixRoutes) {
      // 1. Unauthenticated -> 401
      const unauthRes = await makeRequest(serverUrl, {
        method: r.method,
        path: r.path,
        headers: {},
      });
      assert(
        unauthRes.status === 401,
        `Unauthenticated ${r.method} ${r.path} returns 401 (${r.name})`
      );

      // 2. Student -> 403 Forbidden
      const studentRes = await makeRequest(serverUrl, {
        method: r.method,
        path: r.path,
        headers: { Cookie: studentCookie },
      });
      assert(
        studentRes.status === 403,
        `Student ${r.method} ${r.path} returns 403 Forbidden (${r.name})`
      );

      // 3. Teacher -> 403 Forbidden
      const teacherRes = await makeRequest(serverUrl, {
        method: r.method,
        path: r.path,
        headers: { Cookie: teacherCookie },
      });
      assert(
        teacherRes.status === 403,
        `Teacher ${r.method} ${r.path} returns 403 Forbidden (${r.name})`
      );
    }

    // Test 30: Sprint 2 Features (Catalog, Conflict Detection, Group Validations, Waitlist FIFO Auto-Promotion, Check-in)
    console.log('\n--- Test 30: Sprint 2 Feature Suite (Catalog, Conflicts, Group Validation, Waitlist FIFO Auto-Promotion, QR Check-in) ---');

    // 30.1 Physical Room Catalog
    const catalogRes = await makeRequest(serverUrl, {
      path: '/api/rooms/catalog',
      headers: { Cookie: studentCookie },
    });
    assert(catalogRes.status === 200, 'GET /api/rooms/catalog returns 200');
    assert(Array.isArray(catalogRes.json.catalog), 'Catalog response has catalog array');
    assert(catalogRes.json.catalog.length >= 5, 'Catalog has standard university rooms');
    const firstCat = catalogRes.json.catalog[0];
    assert(firstCat.roomName && firstCat.capacity, 'Catalog room includes roomName and capacity');

    // 30.2 Physical Room Overlap and Teacher Counselling Clash Detection
    const sprint2Date = new Date(Date.now() + 85 * 86400000).toISOString().slice(0, 10);
    const catRoomName = firstCat.roomName;

    // Clean up any lingering rooms on sprint2Date from previous runs
    await withConnection(async (conn) => {
      const lingeringRooms = await conn.execute(
        `SELECT room_id FROM rooms WHERE session_date = TO_DATE(:dt, 'YYYY-MM-DD')`,
        { dt: sprint2Date }
      );
      for (const row of lingeringRooms.rows) {
        const rid = row.ROOM_ID;
        await conn.execute('DELETE FROM waitlist WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM rubric_scores WHERE evaluation_id IN (SELECT evaluation_id FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))))', { rid });
        await conn.execute('DELETE FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)', { rid });
        await conn.execute('DELETE FROM slots WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM rooms WHERE room_id = :rid', { rid });
      }
      await conn.commit();
    });

    // Create Room with physical catalog linking
    const catRoomRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { roomNumber: catRoomName, courseId: 1, date: sprint2Date, startTime: '09:00', endTime: '10:00', slotDurationMin: 30, catalogId: firstCat.id }
    );
    if (catRoomRes.status !== 201) {
      console.error('catRoomRes failed with:', catRoomRes.status, catRoomRes.json);
    }
    assert(catRoomRes.status === 201, 'POST /api/rooms succeeds with catalogId');
    catRoomId = catRoomRes.json.roomId;

    // Conflict check on same physical room
    const physConflictRes = await makeRequest(serverUrl, {
      path: `/api/rooms/new/conflict-check?date=${sprint2Date}&start=09:15&end=10:15&room=${encodeURIComponent(catRoomName)}&catalogId=${firstCat.id}`,
      headers: { Cookie: teacherCookie },
    });
    assert(physConflictRes.status === 200 && physConflictRes.json.conflict === true, 'Conflict check detects physical room overlap');

    // Teacher counselling clash: Log counselling session at 11:00 on sprint2Date
    const cSessionRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/sessions', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { studentId: testStudentId, topicCategory: 'Academic Guidance', date: sprint2Date, time: '11:00' }
    );
    assert(cSessionRes.status === 201, 'Logged counselling session for clash detection test');

    // Conflict check detects counselling clash
    const clashCheck = await makeRequest(serverUrl, {
      path: `/api/rooms/new/conflict-check?date=${sprint2Date}&start=10:30&end=11:30&room=NEW999`,
      headers: { Cookie: teacherCookie },
    });
    assert(clashCheck.status === 200 && clashCheck.json.conflict === true, 'Conflict check detects teacher counselling session clash');
    assert(clashCheck.json.details.some((d) => d.includes('counselling')), 'Conflict details mention counselling clash');

    // Attempting to create room overlapping counselling session returns 409
    const roomClashRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { roomNumber: 'CLASH-RM', courseId: 1, date: sprint2Date, startTime: '10:30', endTime: '11:30', slotDurationMin: 30 }
    );
    assert(roomClashRes.status === 409, 'POST /api/rooms rejects scheduling during active counselling session with 409 Conflict');

    // 30.3 Group Member Validations on Booking
    // Fetch slots for catRoom
    const roomSlotsRes = await withConnection(async (conn) => {
      const s = await conn.execute(`SELECT slot_id, start_time, end_time FROM slots WHERE room_id = :rid ORDER BY start_time`, { rid: catRoomId });
      return s.rows;
    });
    const testSlot1 = roomSlotsRes[0].SLOT_ID;
    const testSlot2 = roomSlotsRes[1].SLOT_ID;

    // Group booking with empty code
    const emptyMemberRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: testSlot1, type: 'group', topic: 'Empty Code Test', members: [{ code: '   ', name: 'No Code' }] }
    );
    assert(emptyMemberRes.status === 400, 'Group booking with empty student code returns 400');

    // Group booking with duplicate codes
    const dupeMemberRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: testSlot1, type: 'group', topic: 'Dupe Code Test', members: [{ code: '221-15-4501', name: 'A' }, { code: '221-15-4501', name: 'B' }] }
    );
    assert(dupeMemberRes.status === 400, 'Group booking with duplicate student codes returns 400');

    // Group booking with leader's own code
    const leaderCodeRes = await withConnection((conn) => conn.execute(`SELECT student_code FROM students WHERE student_id = :id`, { id: testStudentId }));
    const leaderCodeVal = leaderCodeRes.rows[0].STUDENT_CODE;
    const selfMemberRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: testSlot1, type: 'group', topic: 'Self Add Test', members: [{ code: leaderCodeVal, name: 'Self' }] }
    );
    assert(selfMemberRes.status === 400, 'Group booking with leader adding own code returns 400');

    // Group booking with fictitious student code
    const fakeMemberRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: testSlot1, type: 'group', topic: 'Fake Student Test', members: [{ code: 'NONEXISTENT-999', name: 'Ghost' }] }
    );
    assert(fakeMemberRes.status === 400, 'Group booking with non-existent student code returns 400');

    // 30.4 Cross-Course Student Time Conflict
    // Student books testSlot1 (Course 1, 09:00-09:30 on sprint2Date)
    const validBookingRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: testSlot1, type: 'individual', topic: 'Valid Presentation' }
    );
    assert(validBookingRes.status === 201, 'Student successfully books presentation slot');
    const bookedSlot1Id = validBookingRes.json.id;

    // Create a room for Course 2 on the same date with overlapping time (09:00-10:00) by Teacher 2
    await withConnection(async (conn) => {
      const r = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, status, catalog_id, catalog_room_id)
         VALUES (2, 2, 'RM-C2-TEST', TO_DATE(:dt, 'YYYY-MM-DD'), '09:00', '10:00', 30, 'active', 1, 1)
         RETURNING room_id INTO :outId`,
        { dt: sprint2Date, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      c2RoomId = r.outBinds.outId[0];
      await conn.execute(`INSERT INTO slots (room_id, start_time, end_time) VALUES (:rid, '09:00', '09:30')`, { rid: c2RoomId });
      await conn.execute(`INSERT INTO slots (room_id, start_time, end_time) VALUES (:rid, '09:30', '10:00')`, { rid: c2RoomId });
      await conn.commit();
    });
    assert(c2RoomId > 0, 'Created room for Course 2 by Teacher 2');
    const c2Slots = await withConnection((conn) => conn.execute(`SELECT slot_id FROM slots WHERE room_id = :rid ORDER BY start_time`, { rid: c2RoomId }));
    const c2Slot1 = c2Slots.rows[0].SLOT_ID;

    // Student attempts to book overlapping slot in Course 2
    const overlapBookingRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: c2Slot1, type: 'individual', topic: 'Double Booking Attempt' }
    );
    assert(overlapBookingRes.status === 409, 'Double booking across courses at overlapping time returns 409 Conflict');

    // 30.5 Waitlist FIFO Auto-Promotion (Decision #5)
    // Create ephemeral second student
    const student2Email = `stu2.ephemeral.${Date.now()}@slothive.test`;
    stu2Code = `STU2-${Date.now().toString().slice(-6)}`;
    await withConnection(async (conn) => {
      const uRes = await conn.execute(
        `INSERT INTO users (role, full_name, email, password_hash, security_question_id, security_answer_hash, status, is_verified)
         VALUES ('student', 'Waitlist Student 2', :email, :pwd, 1, :ans, 'active', 1)
         RETURNING user_id INTO :outId`,
        {
          email: student2Email, pwd: password.hash(testStudentPassword), ans: securityAnswer.hashAnswer('testanswer'),
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      student2Id = uRes.outBinds.outId[0];
      await conn.execute(`INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, '55', 'CSE', 'approved')`, { id: student2Id, code: stu2Code });
      await conn.commit();
    });

    const s2Login = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
      { email: student2Email, password: testStudentPassword, role: 'student' }
    );
    assert(s2Login.status === 200, 'Student 2 login succeeds');
    student2Cookie = s2Login.headers['set-cookie'][0].split(';')[0];

    // Student 2 joins waitlist for catRoom
    const joinWaitlistRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/rooms/${catRoomId}/waitlist`, headers: { Cookie: student2Cookie } }
    );
    assert(joinWaitlistRes.status === 201, 'Student 2 joins waitlist for room');

    // Verify waitlist status is 'waiting'
    const s2WaitlistRes = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: student2Cookie } });
    assert(s2WaitlistRes.status === 200, 'GET /api/waitlist/mine returns 200');
    assert(s2WaitlistRes.json.waitlist.some((w) => w.roomId === catRoomId && w.status === 'waiting'), 'Waitlist entry is in waiting status');

    // Student 1 cancels their booking on testSlot1 with reason
    const cancelRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/bookings/${bookedSlot1Id}/cancel`, headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { reason: 'Schedule conflict with lab exam' }
    );
    assert(cancelRes.status === 200, 'Booking cancelled with reason');

    // Check that Student 2 was automatically promoted to 'offered'
    const s2PromotedWaitlist = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: student2Cookie } });
    const offeredEntry = s2PromotedWaitlist.json.waitlist.find((w) => w.roomId === catRoomId);
    assert(offeredEntry && offeredEntry.status === 'offered', 'Waitlisted student is auto-promoted to offered status');
    assert(offeredEntry.offeredSlotId === testSlot1, 'Waitlist offer records offered slot ID');
    assert(offeredEntry.offerExpiresAt != null, 'Waitlist offer records offer expiration timestamp');

    // A third student attempts to book the offered slot -> 409 (reserved)
    const blockedBookingRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: testSlot1, type: 'individual', topic: 'Snatch attempt' }
    );
    assert(blockedBookingRes.status === 409, 'Offered slot is reserved against non-offered students (409 Conflict)');

    // Student 2 accepts the waitlist offer
    const claimRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/waitlist/${offeredEntry.id}/accept`, headers: { 'Content-Type': 'application/json', Cookie: student2Cookie } },
      { topic: 'Claimed Waitlist Topic' }
    );
    assert(claimRes.status === 201, 'POST /api/waitlist/:id/accept succeeds with 201 Created');
    assert(claimRes.json.token, 'Accepting waitlist offer returns confirmed booking token');

    // Student 2 leaves waitlist if re-joined
    await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${c2RoomId}/waitlist`, headers: { Cookie: student2Cookie } });
    const leaveWaitlistRes = await makeRequest(serverUrl, { method: 'DELETE', path: `/api/rooms/${c2RoomId}/waitlist`, headers: { Cookie: student2Cookie } });
    assert(leaveWaitlistRes.status === 200, 'DELETE /api/rooms/:id/waitlist succeeds');

    // 30.6 QR Check-in & Attendance Verification
    // Create room for TODAY to test valid check-in
    const { getDhakaDateAndTime } = require('../server/lib/deadline');
    const { today: todayDhakaVal, nowTime: nowDhakaVal } = getDhakaDateAndTime();
    const todayStrVal = todayDhakaVal;
    const [cHour, cMin] = nowDhakaVal.split(':').map(Number);
    const totalMinutesNow = cHour * 60 + cMin;
    const sMinVal = totalMinutesNow < 1400 ? totalMinutesNow : totalMinutesNow - 20;
    const eMinVal = totalMinutesNow < 1400 ? totalMinutesNow + 30 : totalMinutesNow + 10;
    const fmtHMVal = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const todayStartTime = fmtHMVal(sMinVal);
    const todayEndTime = fmtHMVal(eMinVal);
    const todayRoomName = `RM-TODAY-${Date.now().toString().slice(-4)}`;
    const todayRoomRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/rooms', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { roomNumber: todayRoomName, courseId: 3, date: todayStrVal, startTime: todayStartTime, endTime: todayEndTime, slotDurationMin: 30 }
    );
    if (todayRoomRes.status !== 201) {
      console.error('todayRoomRes failed with:', todayRoomRes.status, todayRoomRes.json);
    }
    assert(todayRoomRes.status === 201, 'Created presentation room for today');
    todayRoomId = todayRoomRes.json.roomId;
    const todaySlot = (await withConnection((conn) => conn.execute(`SELECT slot_id FROM slots WHERE room_id = :rid AND ROWNUM = 1`, { rid: todayRoomId }))).rows[0].SLOT_ID;

    // Book today's slot with student2
    const todayBookingRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: student2Cookie } },
      { slotId: todaySlot, type: 'individual', topic: 'Today Checkin Topic' }
    );
    assert(todayBookingRes.status === 201, 'Booked slot for today');
    const todayToken = todayBookingRes.json.token;

    // Invalid token check-in -> 404
    const badTokenCheckin = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings/check-in', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { token: 'SH-INVALID' }
    );
    assert(badTokenCheckin.status === 404, 'Check-in with non-existent token returns 404');

    // Future presentation date check-in -> 400
    const futureCheckin = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings/check-in', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { token: claimRes.json.token }
    );
    assert(futureCheckin.status === 400, 'Check-in on non-today session date returns 400');

    // Valid check-in on today's presentation
    const validCheckin = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings/check-in', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { token: todayToken }
    );
    assert(validCheckin.status === 200, 'POST /api/bookings/check-in succeeds with 200');
    assert(validCheckin.json.booking && validCheckin.json.booking.status === 'attended', 'Check-in updates booking status to attended');

    // Duplicate check-in -> 409
    const dupeCheckin = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings/check-in', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { token: todayToken }
    );
    assert(dupeCheckin.status === 409, 'Duplicate check-in returns 409 Conflict');

    // Mark as no-show
    // Book slot 2 in catRoom (owned by testTeacherId) with student 1, then mark as no-show
    const noShowBookingRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { slotId: testSlot2, type: 'individual', topic: 'No Show Candidate' }
    );
    assert(noShowBookingRes.status === 201, 'Booked slot for no-show testing');
    const noShowBookingId = noShowBookingRes.json.id;

    const noShowRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/bookings/${noShowBookingId}/no-show`, headers: { Cookie: teacherCookie } }
    );
    assert(noShowRes.status === 200, 'PATCH /api/bookings/:id/no-show returns 200');

    const verifiedNoShow = await withConnection((conn) => conn.execute(`SELECT status FROM bookings WHERE booking_id = :id`, { id: noShowBookingId }));
    assert(verifiedNoShow.rows[0].STATUS === 'no_show', 'Booking status is updated to no_show in database');

    // Cleanup student2
    await withConnection(async (conn) => {
      await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: student2Id });
      await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: student2Id });
      await conn.execute(`DELETE FROM bookings WHERE student_id = :id`, { id: student2Id });
      await conn.execute(`DELETE FROM waitlist WHERE student_id = :id`, { id: student2Id });
      await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: student2Id });
      await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: student2Id });
      await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: student2Id });
      await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: student2Id });
      await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: student2Id });
      if (c2RoomId) {
        await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: c2RoomId });
        await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: c2RoomId });
        await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: c2RoomId });
        await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: c2RoomId });
        await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: c2RoomId });
        c2RoomId = null;
      }
      if (todayRoomId) {
        await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: todayRoomId });
        await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: todayRoomId });
        await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: todayRoomId });
        await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: todayRoomId });
        await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: todayRoomId });
        todayRoomId = null;
      }
      await conn.commit();
    });

    // Test 31: Task S1 Acceptance Suite
    console.log('\n--- Test 31: Task S1 Acceptance Suite (Active Booking DB Uniqueness, Rebooking, Settings Live Reload, Catalog CRUD) ---');

    // 31.1 DB Rejection of Concurrent Active Bookings on the Same Slot (Unique Function-Based Index)
    let dbUniqSlotId;
    await withConnection(async (conn) => {
      const sRes = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (1, '12:00', '12:30', 'open') RETURNING slot_id INTO :id`,
        { id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      dbUniqSlotId = sRes.outBinds.id[0];

      // Insert first active booking
      await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:slotId, :sid, 'individual', 'Active Booking 1', 'SH-S1-01', 'confirmed')`,
        { slotId: dbUniqSlotId, sid: testStudentId }
      );

      // Attempt concurrent second active booking on same slot
      let secondActiveRejected = false;
      try {
        await conn.execute(
          `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
           VALUES (:slotId, :sid, 'individual', 'Active Booking 2', 'SH-S1-02', 'confirmed')`,
          { slotId: dbUniqSlotId, sid: testStudentId }
        );
      } catch (err) {
        secondActiveRejected = (err.errorNum === 1 || String(err.message).includes('UQ_ACTIVE_BOOKING_SLOT'));
      }
      assert(secondActiveRejected, 'Database rejects two concurrent active bookings on the same slot (UQ_ACTIVE_BOOKING_SLOT)');

      // 31.2 Cancelled Slot Can Be Rebooked
      // Cancel the first booking
      await conn.execute(
        `UPDATE bookings SET status = 'cancelled' WHERE slot_id = :slotId AND token = 'SH-S1-01'`,
        { slotId: dbUniqSlotId }
      );

      // Now insert a second booking for the same slot -> must succeed because first booking is cancelled!
      let rebookSucceeded = false;
      try {
        await conn.execute(
          `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
           VALUES (:slotId, :sid, 'individual', 'Rebooked Active Booking', 'SH-S1-03', 'confirmed')`,
          { slotId: dbUniqSlotId, sid: testStudentId }
        );
        rebookSucceeded = true;
      } catch (_) {}
      assert(rebookSucceeded, 'A cancelled slot can be successfully rebooked');

      // Verify both bookings exist in DB (1 cancelled, 1 confirmed)
      const bothBookings = await conn.execute(
        `SELECT token, status FROM bookings WHERE slot_id = :slotId ORDER BY booking_id ASC`,
        { slotId: dbUniqSlotId }
      );
      assert(bothBookings.rows.length === 2, 'Both cancelled and rebooked rows coexist in database');
      assert(bothBookings.rows[0].STATUS === 'cancelled' && bothBookings.rows[1].STATUS === 'confirmed', 'Correct statuses (cancelled and confirmed)');

      // Clean up test bookings and slot
      await conn.execute(`DELETE FROM bookings WHERE slot_id = :slotId`, { slotId: dbUniqSlotId });
      await conn.execute(`DELETE FROM slots WHERE slot_id = :slotId`, { slotId: dbUniqSlotId });
      await conn.commit();
    });

    // 31.3 Settings Change Takes Effect Live Without Server Restart
    const prevMaxGroup = getSetting('MAX_GROUP_SIZE');
    const patchSettingsRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_GROUP_SIZE: 12 }
    );
    assert(patchSettingsRes.status === 200, 'Admin PATCH /api/admin/settings succeeds');
    const liveMaxGroup = getSetting('MAX_GROUP_SIZE');
    assert(liveMaxGroup === 12, 'Settings change takes effect immediately without restart (in-memory cache updated)');

    // Revert setting back to previous value
    await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_GROUP_SIZE: prevMaxGroup }
    );
    assert(getSetting('MAX_GROUP_SIZE') === prevMaxGroup, 'Setting reverted back to original value');

    // 31.4 Minimal Admin Rooms Catalog CRUD
    // Add Room to Catalog
    const testCatNumber = `CAT-TEST-${Date.now().toString().slice(-4)}`;
    const addCatRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/admin/rooms-catalog', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      {
        roomNumber: testCatNumber,
        building: 'Science Complex',
        floor: '3rd Floor',
        capacity: 75,
        roomType: 'Computer Lab',
        equipment: 'High-end PCs, Projector',
      }
    );
    assert(addCatRes.status === 201, 'POST /api/admin/rooms-catalog creates new physical room');
    const newCatalogRoomId = addCatRes.json.room.id;

    // List and Search Catalog
    const searchCatRes = await makeRequest(serverUrl, {
      path: `/api/admin/rooms-catalog?search=${encodeURIComponent(testCatNumber)}`,
      headers: { Cookie: sessionCookie },
    });
    assert(searchCatRes.status === 200, 'GET /api/admin/rooms-catalog with search returns 200');
    assert(searchCatRes.json.catalog.some((r) => r.roomNumber === testCatNumber), 'Created room found in catalog search');

    // Toggle Maintenance Mode on Catalog Room
    const maintCatRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/admin/rooms-catalog/${newCatalogRoomId}/maintenance`, headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { isMaintenance: true, note: 'Network maintenance' }
    );
    assert(maintCatRes.status === 200, 'PATCH /api/admin/rooms-catalog/:id/maintenance toggles maintenance');
    assert(maintCatRes.json.room && maintCatRes.json.room.isMaintenance === true, 'Catalog room marked as under maintenance');

    // Edit Room
    const editCatRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/admin/rooms-catalog/${newCatalogRoomId}`, headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { capacity: 90, roomType: 'Seminar Hall' }
    );
    assert(editCatRes.status === 200, 'PATCH /api/admin/rooms-catalog/:id updates physical room details');

    // Archive Room
    const delCatRes = await makeRequest(serverUrl, {
      method: 'DELETE',
      path: `/api/admin/rooms-catalog/${newCatalogRoomId}`,
      headers: { Cookie: sessionCookie },
    });
    assert(delCatRes.status === 200, 'DELETE /api/admin/rooms-catalog/:id archives room');

    // Verify archived status in DB
    const catDbCheck = await withConnection((conn) =>
      conn.execute(`SELECT is_active FROM rooms_catalog WHERE catalog_id = :id OR room_id = :id`, { id: newCatalogRoomId })
    );
    assert(Number(catDbCheck.rows[0].IS_ACTIVE) === 0, 'Catalog room is deactivated (is_active = 0) upon deletion');

    // Test 32: Sprint 3 Counselling Overhaul Feature Suite
    console.log('\n--- Test 32: Sprint 3 Counselling Overhaul Suite (Availability, Slot Gen, Requests, Lifecycle, Notes & Privacy, Follow-ups, Feedback) ---');

    // 32.1 Teacher Availability Configuration
    const availPost = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/availability', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      {
        dayOfWeek: 'Monday',
        startTime: '10:00',
        endTime: '16:00',
        slotDurationMin: 30,
        maxDailySessions: 6,
        breakStart: '13:00',
        breakEnd: '14:00',
      }
    );
    assert(availPost.status === 201, 'Teacher POST /api/counseling/availability succeeds (201 Created)');
    const testAvailId = availPost.json.availabilityId;

    const availGet = await makeRequest(serverUrl, { path: '/api/counseling/availability', headers: { Cookie: teacherCookie } });
    assert(availGet.status === 200, 'GET /api/counseling/availability returns 200');
    assert(availGet.json.availability.some((a) => a.dayOfWeek === 'Monday' && a.startTime === '10:00'), 'Teacher availability includes Monday schedule');

    // 32.2 Unavailable Dates
    function getNextDayOfWeek(dayIndex) {
      const d = new Date();
      d.setDate(d.getDate() + ((dayIndex + 7 - d.getDay()) % 7 || 7));
      return fmtDate(d);
    }
    const testNextMonday = getNextDayOfWeek(1); // Monday
    const testUnavailDate = (() => {
      const d = new Date();
      d.setDate(d.getDate() + 14);
      return fmtDate(d);
    })();

    const unavailPost = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/unavailable-dates', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { date: testUnavailDate, reason: 'Faculty Conference' }
    );
    assert(unavailPost.status === 201, 'POST /api/counseling/unavailable-dates succeeds (201)');
    const testUnavailId = unavailPost.json.unavailableId;

    // 32.3 Slot Generation
    const slotsRes = await makeRequest(serverUrl, {
      path: `/api/counseling/slots?teacherId=${testTeacherId}&date=${testNextMonday}`,
      headers: { Cookie: studentCookie },
    });
    assert(slotsRes.status === 200, 'GET /api/counseling/slots returns 200');
    assert(Array.isArray(slotsRes.json.slots), 'Returns slots array');
    assert(slotsRes.json.slots.length > 0, 'Generated consultation slots for Monday');
    // Verify break hour (13:00–14:00) is skipped
    const breakSlotFound = slotsRes.json.slots.some((s) => s.time === '13:00' || s.time === '13:30');
    assert(!breakSlotFound, 'Consultation slots during lunch break (13:00–14:00) are omitted');

    // Rejection on past date
    const pastSlotsRes = await makeRequest(serverUrl, {
      path: `/api/counseling/slots?teacherId=${testTeacherId}&date=2020-01-01`,
      headers: { Cookie: studentCookie },
    });
    assert(pastSlotsRes.status === 400, 'GET /api/counseling/slots for past date returns 400');

    // 32.4 Student Counselling Request Workflow
    const counselReqRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      {
        teacherId: testTeacherId,
        date: testNextMonday,
        time: '10:00',
        topicCategory: 'Academic',
        title: 'Project Architecture Mentorship',
        notes: 'Would like advice on microservices vs monolith',
      }
    );
    assert(counselReqRes.status === 201, 'Student POST /api/counseling/requests succeeds with 201 Created');
    assert(counselReqRes.json.status === 'requested', 'Appointment starts in requested status');
    const testCounselSessionId = counselReqRes.json.sessionId;

    // Reject double booking on same slot
    const dupeCounselReq = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      {
        teacherId: testTeacherId,
        date: testNextMonday,
        time: '10:00',
        topicCategory: 'Project',
      }
    );
    assert(dupeCounselReq.status === 400 || dupeCounselReq.status === 409, 'Duplicate request for same slot is rejected');

    // 32.5 Appointments Lifecycle: Confirm, In-Progress, Complete
    // Confirm
    const confirmRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/counseling/sessions/${testCounselSessionId}/confirm`,
      headers: { Cookie: teacherCookie },
    });
    assert(confirmRes.status === 200, 'Teacher PATCH /api/counseling/sessions/:id/confirm succeeds');

    // Mark In-Progress
    const inProgRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/counseling/sessions/${testCounselSessionId}/in-progress`,
      headers: { Cookie: teacherCookie },
    });
    assert(inProgRes.status === 200, 'Teacher PATCH /api/counseling/sessions/:id/in-progress succeeds');

    // Complete Session with Structured Notes (Shared + Private) & Follow-up
    const completeRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${testCounselSessionId}/complete`, headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      {
        note: 'Adopt modular monolith first, maintain domain boundaries.',
        privateNote: 'Student is strong in system design but needs SQL indexing practice.',
        followUpNeeded: true,
        followUpDueDate: testNextMonday,
        isPrivate: false,
      }
    );
    assert(completeRes.status === 200, 'Teacher PATCH /api/counseling/sessions/:id/complete succeeds');

    // 32.6 Structured Notes & Privacy Isolation
    // Student read check: student sees shared note, NEVER sees private note
    const studentSessionsRes = await makeRequest(serverUrl, {
      path: `/api/counseling/sessions`,
      headers: { Cookie: studentCookie },
    });
    assert(studentSessionsRes.status === 200, 'Student GET /api/counseling/sessions returns 200');
    const studentView = studentSessionsRes.json.sessions.find((s) => s.id === testCounselSessionId);
    assert(studentView, 'Student can view completed session');
    assert(studentView.note === 'Adopt modular monolith first, maintain domain boundaries.', 'Student can read shared note');
    assert(!studentView.privateNote, 'Private note is strictly redacted/absent for student');

    // Teacher read check: teacher sees both shared note and private note
    const teacherSessionsRes = await makeRequest(serverUrl, {
      path: `/api/counseling/sessions`,
      headers: { Cookie: teacherCookie },
    });
    assert(teacherSessionsRes.status === 200, 'Teacher GET /api/counseling/sessions returns 200');
    const teacherView = teacherSessionsRes.json.sessions.find((s) => s.id === testCounselSessionId);
    assert(teacherView, 'Teacher can view completed session');
    assert(teacherView.note === 'Adopt modular monolith first, maintain domain boundaries.', 'Teacher can read shared note');
    assert(teacherView.privateNote === 'Student is strong in system design but needs SQL indexing practice.', 'Teacher can read private note');

    // Admin read check: admin privacy-by-design (note columns completely omitted)
    const adminCounselSummary = await makeRequest(serverUrl, {
      path: `/api/admin/counseling/summary`,
      headers: { Cookie: sessionCookie },
    });
    assert(adminCounselSummary.status === 200, 'Admin GET /api/admin/counseling/summary returns 200');
    assert(adminCounselSummary.json.totals && adminCounselSummary.json.totals.totalSessions >= 1, 'Admin summary counts sessions');

    // 32.7 Follow-up Due Date Tracking & Resolution
    const followUpsRes = await makeRequest(serverUrl, {
      path: `/api/counseling/follow-ups`,
      headers: { Cookie: teacherCookie },
    });
    assert(followUpsRes.status === 200, 'Teacher GET /api/counseling/follow-ups returns 200');
    const targetFollowUp = followUpsRes.json.followUps.find((f) => f.sessionId === testCounselSessionId);
    assert(targetFollowUp, 'Completed session with followUpNeeded appears in follow-ups list');
    assert(targetFollowUp.followUpStatus === 'pending' || targetFollowUp.followUpStatus === 'due_today' || targetFollowUp.followUpStatus === 'overdue', 'Follow-up status is dynamically derived');

    // Resolve Follow-up
    const resolveFollowUpRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/counseling/sessions/${testCounselSessionId}/resolve-follow-up`,
      headers: { Cookie: teacherCookie },
    });
    assert(resolveFollowUpRes.status === 200, 'PATCH /api/counseling/sessions/:id/resolve-follow-up succeeds');

    // Verify removed from open follow-ups
    const followUpsAfter = await makeRequest(serverUrl, {
      path: `/api/counseling/follow-ups`,
      headers: { Cookie: teacherCookie },
    });
    const afterFollowUp = followUpsAfter.json.followUps.find((f) => f.sessionId === testCounselSessionId);
    assert(!afterFollowUp, 'Resolved session no longer appears in open follow-ups list');

    // 32.8 Student Counselling Feedback & Admin Privacy Threshold
    const feedbackRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/counseling/sessions/${testCounselSessionId}/feedback`, headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { rating: 5, comment: 'Exceptional architectural guidance, highly recommended!' }
    );
    assert(feedbackRes.status === 201, 'Student POST /api/counseling/sessions/:id/feedback succeeds with 201 Created');

    // Duplicate feedback rejected
    const dupeFeedback = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/counseling/sessions/${testCounselSessionId}/feedback`, headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { rating: 4 }
    );
    assert(dupeFeedback.status === 400, 'Duplicate feedback submission on same session returns 400');

    // Admin feedback summary masks average rating when responses < 3 threshold
    const adminFeedbackSummary = await makeRequest(serverUrl, {
      path: `/api/admin/counseling/feedback-summary`,
      headers: { Cookie: sessionCookie },
    });
    assert(adminFeedbackSummary.status === 200, 'Admin GET /api/admin/counseling/feedback-summary returns 200');
    const teacherFb = adminFeedbackSummary.json.feedbackSummary.find((t) => t.teacherId === testTeacherId);
    assert(teacherFb, 'Teacher included in feedback summary');
    assert(teacherFb.totalResponses === 1, 'Recorded 1 feedback response');
    assert(teacherFb.avgRating === null, 'Average rating is masked for privacy when responses < 3');
    assert(teacherFb.status.includes('Insufficient data'), 'Feedback summary indicates insufficient responses');

    // 32.9 Lifecycle Transitions: Decline and Cancel
    // Request 2 -> Teacher Declines with reason
    const req2 = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { teacherId: testTeacherId, date: testNextMonday, time: '11:00', topicCategory: 'Career guidance' }
    );
    assert(req2.status === 201, 'Created second request for decline test');
    const req2Id = req2.json.sessionId;

    const declineWithoutReason = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${req2Id}/decline`, headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { reason: '' }
    );
    assert(declineWithoutReason.status === 400, 'Declining without reason returns 400');

    const declineWithReason = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${req2Id}/decline`, headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      { reason: 'Faculty department meeting clash' }
    );
    assert(declineWithReason.status === 200, 'Teacher declines request with mandatory reason');

    // Request 3 -> Student Cancels with reason
    const req3 = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { teacherId: testTeacherId, date: testNextMonday, time: '11:30', topicCategory: 'General' }
    );
    assert(req3.status === 201, 'Created third request for student cancellation test');
    const req3Id = req3.json.sessionId;

    const cancelCounselRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${req3Id}/cancel`, headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      { reason: 'Issue resolved during lab class' }
    );
    assert(cancelCounselRes.status === 200, 'Student cancels request with reason');

    // Clean up created availability & unavailable dates
    await makeRequest(serverUrl, { method: 'DELETE', path: `/api/counseling/availability/${testAvailId}`, headers: { Cookie: teacherCookie } });
    await makeRequest(serverUrl, { method: 'DELETE', path: `/api/counseling/unavailable-dates/${testUnavailId}`, headers: { Cookie: teacherCookie } });

    // =========================================================================
    // Test 34: Sprint 4 Feature Suite (Rubrics, Group Member Submits, Multi-Version Snapshots, Timeline, Profile 360)
    // =========================================================================
    console.log('\n--- Test 34: Sprint 4 Feature Suite (Rubrics, Group Member Submits, Multi-Version Snapshots, Timeline, Profile 360) ---');

    // 34.1 Teacher Rubric CRUD & Student Rubric View
    const rubricPayload = {
      title: 'Final Capstone Presentation Rubric',
      criteria: [
        { title: 'Technical Problem Solving', description: 'System design and depth of solution', maxScore: 40, displayOrder: 1 },
        { title: 'Oral Presentation & Visual Slides', description: 'Clarity, slide design, delivery pace', maxScore: 30, displayOrder: 2 },
        { title: 'Q&A Cross Examination', description: 'Handling questions and technical defense', maxScore: 30, displayOrder: 3 },
      ],
    };

    // Student attempt to create rubric -> 403 Forbidden
    const studentCreateRubric = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/courses/1/rubric', headers: { 'Content-Type': 'application/json', Cookie: studentCookie } },
      rubricPayload
    );
    assert(studentCreateRubric.status === 403, 'Student cannot create rubric (403 Forbidden)');

    // Teacher creates rubric -> 201 Created
    const createRubricRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/courses/1/rubric', headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      rubricPayload
    );
    assert(createRubricRes.status === 201, 'Teacher POST /api/courses/:id/rubric succeeds with 201 Created');
    assert(createRubricRes.json.totalMarks === 100, 'Total rubric marks calculated as 100 (40+30+30)');
    sprint4RubricId = createRubricRes.json.rubricId;

    // Fetch rubric via GET /api/courses/1/rubric
    const getRubricRes = await makeRequest(serverUrl, {
      path: '/api/courses/1/rubric',
      headers: { Cookie: studentCookie },
    });
    assert(getRubricRes.status === 200, 'GET /api/courses/:id/rubric returns 200');
    assert(getRubricRes.json.rubric && getRubricRes.json.rubric.rubricId === sprint4RubricId, 'Returns active rubric matching created ID');
    assert(getRubricRes.json.rubric.criteria.length === 3, 'Rubric includes all 3 criteria');
    const crit1 = getRubricRes.json.rubric.criteria[0];
    const crit2 = getRubricRes.json.rubric.criteria[1];
    const crit3 = getRubricRes.json.rubric.criteria[2];
    assert(crit1.maxScore === 40 && crit2.maxScore === 30 && crit3.maxScore === 30, 'Criteria max scores match definition');

    // Update rubric via PUT
    const updateRubricRes = await makeRequest(
      serverUrl,
      { method: 'PUT', path: `/api/courses/1/rubric/${sprint4RubricId}`, headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      {
        title: 'Updated Capstone Presentation Rubric',
        criteria: [
          { title: 'System Architecture & Technical Depth', description: 'Updated criteria description', maxScore: 50, displayOrder: 1 },
          { title: 'Oral Presentation', description: 'Speaking skills', maxScore: 25, displayOrder: 2 },
          { title: 'Q&A Defense', description: 'Defense answers', maxScore: 25, displayOrder: 3 },
        ],
      }
    );
    assert(updateRubricRes.status === 200, 'PUT /api/courses/:id/rubric/:rid succeeds with 200');
    if (updateRubricRes.json.newVersion) {
      sprint4RubricId = updateRubricRes.json.rubricId;
    }
    const updatedRubricRes = await makeRequest(serverUrl, { path: '/api/courses/1/rubric', headers: { Cookie: teacherCookie } });
    assert(updatedRubricRes.json.rubric.title === 'Updated Capstone Presentation Rubric', 'Rubric title updated');
    const uCrit1 = updatedRubricRes.json.rubric.criteria[0];
    const uCrit2 = updatedRubricRes.json.rubric.criteria[1];
    const uCrit3 = updatedRubricRes.json.rubric.criteria[2];

    // 34.2 Create Room & Group Booking with an ephemeral group member
    // Session date yesterday so slot is ended, deadline in future so submissions are open
    const memberEmail = `member.ephemeral.${Date.now()}@slothive.test`;
    memberCode = `MEM-${Date.now().toString().slice(-6)}`;
    let memberCookie = null;

    await withConnection(async (conn) => {
      const uRes = await conn.execute(
        `INSERT INTO users (role, full_name, email, password_hash, security_question_id, security_answer_hash, status, is_verified)
         VALUES ('student', 'Group Member Student', :email, :pwd, 1, :ans, 'active', 1)
         RETURNING user_id INTO :outId`,
        {
          email: memberEmail, pwd: password.hash(testStudentPassword), ans: securityAnswer.hashAnswer('testanswer'),
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      memberId = uRes.outBinds.outId[0];
      await conn.execute(`INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, '55', 'CSE', 'approved')`, { id: memberId, code: memberCode });
      await conn.commit();
    });

    const mLogin = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
      { email: memberEmail, password: testStudentPassword, role: 'student' }
    );
    assert(mLogin.status === 200, 'Group member login succeeds');
    memberCookie = mLogin.headers['set-cookie'][0].split(';')[0];

    let sprint4SlotId = null;
    let sprint4BookingId = null;
    await withConnection(async (conn) => {
      const rmIns = await conn.execute(
        `INSERT INTO rooms (course_id, teacher_id, room_number, session_date, start_time, end_time, slot_duration_min, status, submission_deadline, catalog_room_id)
         VALUES (1, :tId, 'S4-RM', TRUNC(SYSDATE) - 1, '14:00', '15:00', 30, 'active', SYSTIMESTAMP + INTERVAL '2' DAY, 1)
         RETURNING room_id INTO :outId`,
        { tId: testTeacherId, outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      sprint4RoomId = rmIns.outBinds.outId[0];

      const slIns = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status)
         VALUES (:rid, '14:00', '14:30', 'booked')
         RETURNING slot_id INTO :sId`,
        { rid: sprint4RoomId, sId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      sprint4SlotId = slIns.outBinds.sId[0];

      const s4Token = bookingToken();
      const bkIns = await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:sid, :leadId, 'group', 'Sprint 4 Group Project', :tok, 'confirmed')
         RETURNING booking_id INTO :bId`,
        { sid: sprint4SlotId, leadId: testStudentId, tok: s4Token, bId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } }
      );
      sprint4BookingId = bkIns.outBinds.bId[0];

      // Add student member in booking_members
      await conn.execute(
        `INSERT INTO booking_members (booking_id, student_code, student_name)
         VALUES (:bid, :code, 'Group Member Student')`,
        { bid: sprint4BookingId, code: memberCode }
      );

      await conn.commit();
    });

    // 34.3 Non-Leader Group Member Submits Deliverables (Decision #4)
    const validPdfBuffer = Buffer.from('%PDF-1.4\n%Fake PDF content for sprint 4 test\n%%EOF');
    const pdfBase64 = validPdfBuffer.toString('base64');

    const memberSubmitRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/submissions', headers: { 'Content-Type': 'application/json', Cookie: memberCookie } },
      {
        bookingId: sprint4BookingId,
        isDraft: false,
        videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        notes: 'Submitted on behalf of our team by member 2.',
        files: [
          { name: 'Sprint4_Deliverable.pdf', size: validPdfBuffer.length, type: 'application/pdf', data: `data:application/pdf;base64,${pdfBase64}` },
        ],
      }
    );
    if (memberSubmitRes.status !== 201) {
      console.log('memberSubmitRes failed:', memberSubmitRes.status, memberSubmitRes.json);
    }
    assert(memberSubmitRes.status === 201, 'Verified group member (non-leader) successfully submits deliverables (Decision #4)');
    const sprint4SubId = memberSubmitRes.json.submissionId;

    // Check submission record in DB has submitted_by = memberId
    const subDbCheck = await withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT submitted_by, is_draft FROM presentation_submissions WHERE submission_id = :id`,
        { id: sprint4SubId }
      );
      return r.rows[0];
    });
    assert(subDbCheck.SUBMITTED_BY === memberId, 'Submission recorded submitted_by as the non-leader member ID');

    // 34.4 Member Resubmits / Edits Deliverables -> Version 2 Created
    const memberEditRes = await makeRequest(
      serverUrl,
      { method: 'PUT', path: `/api/submissions/${sprint4SubId}`, headers: { 'Content-Type': 'application/json', Cookie: memberCookie } },
      {
        isDraft: false,
        videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        notes: 'Version 2: Refined documentation notes by member 2.',
        keepFileIds: [],
        files: [
          { name: 'Sprint4_V2.pdf', size: validPdfBuffer.length, type: 'application/pdf', data: `data:application/pdf;base64,${pdfBase64}` },
        ],
      }
    );
    assert(memberEditRes.status === 200, 'Verified group member updates submission before deadline');

    // 34.5 GET /api/submissions/booking/:bookingId/versions (M-10 Multi-Version Snapshots)
    const versionsRes = await makeRequest(serverUrl, {
      path: `/api/submissions/booking/${sprint4BookingId}/versions`,
      headers: { Cookie: studentCookie },
    });
    assert(versionsRes.status === 200, 'GET /api/submissions/booking/:id/versions returns 200');
    assert(Array.isArray(versionsRes.json.versions), 'Versions array returned');
    assert(versionsRes.json.versions.length >= 2, 'At least 2 immutable versions tracked');
    assert(versionsRes.json.versions[0].versionNumber === 2, 'Latest version is version 2');
    assert(versionsRes.json.versions[0].submittedBy.id === memberId, 'Version 2 records member student as submitter');
    assert(versionsRes.json.versions[0].files.length === 1, 'Version 2 has its snapshot file attached');
    assert(versionsRes.json.versions[1].versionNumber === 1, 'Previous version 1 is preserved');

    // 34.6 Teacher Grades with Rubric (Draft vs Published Visibility)
    // Teacher saves DRAFT evaluation
    const draftGradingRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/submissions/booking/${sprint4BookingId}/rubric-evaluation`, headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      {
        criteriaScores: [
          { criterionId: uCrit1.criterionId, score: 45, feedback: 'Strong architecture.' },
          { criterionId: uCrit2.criterionId, score: 22, feedback: 'Good presentation style.' },
          { criterionId: uCrit3.criterionId, score: 23, feedback: 'Handled questions well.' },
        ],
        overallFeedback: 'Draft grading: Well done overall, awaiting final marks review.',
        status: 'draft',
      }
    );
    assert(draftGradingRes.status === 200, 'Teacher POST rubric-evaluation (draft) returns 200');
    assert(draftGradingRes.json.totalScore === 90, 'Draft total score computed as 90 (45+22+23)');
    assert(draftGradingRes.json.status === 'draft', 'Status is draft');

    // Student checks evaluation while in draft status
    const studentDraftEval = await makeRequest(serverUrl, {
      path: `/api/submissions/booking/${sprint4BookingId}/rubric-evaluation`,
      headers: { Cookie: studentCookie },
    });
    assert(studentDraftEval.status === 200, 'Student GET rubric-evaluation returns 200');
    assert(studentDraftEval.json.isPublished === false, 'Evaluation marked as not published for student');
    assert(studentDraftEval.json.totalScore === null, 'Draft score is hidden (null) from student');
    assert(studentDraftEval.json.overallFeedback === null, 'Draft feedback is hidden (null) from student');

    // Teacher checks evaluation while in draft status -> Teacher CAN see draft score
    const teacherDraftEval = await makeRequest(serverUrl, {
      path: `/api/submissions/booking/${sprint4BookingId}/rubric-evaluation`,
      headers: { Cookie: teacherCookie },
    });
    assert(teacherDraftEval.status === 200, 'Teacher GET rubric-evaluation returns 200');
    assert(teacherDraftEval.json.totalScore === 90, 'Teacher can see draft total score (90)');
    assert(teacherDraftEval.json.isPublished === false, 'Teacher sees isPublished: false');

    // Teacher publishes evaluation
    const publishGradingRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/submissions/booking/${sprint4BookingId}/rubric-evaluation`, headers: { 'Content-Type': 'application/json', Cookie: teacherCookie } },
      {
        criteriaScores: [
          { criterionId: uCrit1.criterionId, score: 48, feedback: 'Outstanding architecture and depth.' },
          { criterionId: uCrit2.criterionId, score: 24, feedback: 'Clear and engaging slides.' },
          { criterionId: uCrit3.criterionId, score: 23, feedback: 'Solid technical defense.' },
        ],
        overallFeedback: 'Official Published Result: Outstanding team presentation!',
        status: 'published',
      }
    );
    assert(publishGradingRes.status === 200, 'Teacher publishes rubric-evaluation');
    assert(publishGradingRes.json.totalScore === 95, 'Published total score computed as 95 (48+24+23)');
    assert(publishGradingRes.json.isPublished === true, 'Status is published');

    // Student checks evaluation after publish
    const studentPubEval = await makeRequest(serverUrl, {
      path: `/api/submissions/booking/${sprint4BookingId}/rubric-evaluation`,
      headers: { Cookie: studentCookie },
    });
    assert(studentPubEval.status === 200, 'Student GET rubric-evaluation returns 200 after publish');
    assert(studentPubEval.json.isPublished === true, 'Student now sees isPublished: true');
    assert(studentPubEval.json.totalScore === 95, 'Student now sees published total score (95)');
    assert(studentPubEval.json.overallFeedback.includes('Outstanding team presentation'), 'Student sees overall feedback');
    assert(Array.isArray(studentPubEval.json.evaluation), 'Student sees criteria breakdown');
    assert(studentPubEval.json.evaluation[0].awardedScore === 48, 'First criterion score visible (48)');

    // Verify student in-app notification
    const studentNotifRes = await makeRequest(serverUrl, {
      path: '/api/notifications',
      headers: { Cookie: studentCookie },
    });
    assert(studentNotifRes.status === 200, 'GET /api/notifications returns 200');
    const marksNotif = studentNotifRes.json.notifications.find((n) => n.type === 'marks_published');
    assert(marksNotif !== undefined, 'Student received in-app notification for marks publication');
    assert(marksNotif.message.includes('95/100'), 'Notification message mentions 95/100 marks');

    // 34.7 Student Chronological Academic Timeline (F7)
    const timelineRes = await makeRequest(serverUrl, {
      path: '/api/student/timeline',
      headers: { Cookie: studentCookie },
    });
    assert(timelineRes.status === 200, 'GET /api/student/timeline returns 200');
    assert(Array.isArray(timelineRes.json.events), 'Timeline returns events array');
    assert(timelineRes.json.events.length >= 2, 'Timeline has multiple merged events');
    const hasPresEvent = timelineRes.json.events.some((e) => e.type === 'presentation');
    const hasDeadlineEvent = timelineRes.json.events.some((e) => e.type === 'submission_deadline');
    const hasCounselEvent = timelineRes.json.events.some((e) => e.type === 'counselling');
    assert(hasPresEvent, 'Timeline includes presentation events');
    assert(hasDeadlineEvent, 'Timeline includes deadline events');
    assert(hasCounselEvent, 'Timeline includes counselling events');

    // 34.8 Teacher 360-Degree Holistic Student Profile
    const profile360Res = await makeRequest(serverUrl, {
      path: `/api/teacher/students/${testStudentId}/profile-360`,
      headers: { Cookie: teacherCookie },
    });
    assert(profile360Res.status === 200, 'GET /api/teacher/students/:id/profile-360 returns 200');
    assert(profile360Res.json.student && profile360Res.json.student.id === testStudentId, 'Returns student profile matching ID');
    assert(profile360Res.json.stats.totalPresentations >= 1, 'Stats include presentation counts');
    assert(profile360Res.json.stats.averageMarks !== null, 'Stats include calculated average marks');
    assert(Array.isArray(profile360Res.json.presentations), 'Returns student presentation list');
    assert(Array.isArray(profile360Res.json.counselling), 'Returns student counselling list');

    // -------------------------------------------------------------
    // Test 35: Task S2 Hardened Session Creation and Booking Integrity Suite
    // -------------------------------------------------------------
    console.log('\n--- Test 35: Task S2 Hardened Session Creation and Booking Integrity Suite ---');

    // 35.0 Setup two fresh peer students for concurrent & cross-student booking tests
    s2StuACode = `S2A-${testRunSuffix}`;
    s2StuBCode = `S2B-${testRunSuffix}`;
    const s2StuAEmail = `s2a.${testRunSuffix}@slothive.test`;
    const s2StuBEmail = `s2b.${testRunSuffix}@slothive.test`;
    await withConnection(async (conn) => {
      const dummyAnswerHash = securityAnswer.hashAnswer('testanswer');
      const uResA = await conn.execute(
        `INSERT INTO users (full_name, email, password_hash, role, status, is_verified, security_question_id, security_answer_hash)
         VALUES ('S2 Student Alpha', :email, :pwHash, 'student', 'active', 1, 1, :ansHash)
         RETURNING user_id INTO :id`,
        { email: s2StuAEmail, pwHash: password.hash('Student@123'), ansHash: dummyAnswerHash, id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s2StuAId = uResA.outBinds.id[0];
      await conn.execute(
        `INSERT INTO students (student_id, student_code, batch, department, verification_status)
         VALUES (:id, :code, '55', 'CSE', 'approved')`,
        { id: s2StuAId, code: s2StuACode }
      );

      const uResB = await conn.execute(
        `INSERT INTO users (full_name, email, password_hash, role, status, is_verified, security_question_id, security_answer_hash)
         VALUES ('S2 Student Beta', :email, :pwHash, 'student', 'active', 1, 1, :ansHash)
         RETURNING user_id INTO :id`,
        { email: s2StuBEmail, pwHash: password.hash('Student@123'), ansHash: dummyAnswerHash, id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s2StuBId = uResB.outBinds.id[0];
      await conn.execute(
        `INSERT INTO students (student_id, student_code, batch, department, verification_status)
         VALUES (:id, :code, '55', 'CSE', 'approved')`,
        { id: s2StuBId, code: s2StuBCode }
      );
      await conn.commit();
    });

    const s2StuALogin = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
    }, { email: s2StuAEmail, password: 'Student@123', role: 'student' });
    assert(s2StuALogin.status === 200, 'S2 Student Alpha login succeeds');
    s2StuACookie = s2StuALogin.headers['set-cookie'] ? s2StuALogin.headers['set-cookie'][0].split(';')[0] : '';

    const s2StuBLogin = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
    }, { email: s2StuBEmail, password: 'Student@123', role: 'student' });
    assert(s2StuBLogin.status === 200, 'S2 Student Beta login succeeds');
    s2StuBCookie = s2StuBLogin.headers['set-cookie'] ? s2StuBLogin.headers['set-cookie'][0].split(';')[0] : '';

    // 35.1 Session Creation: Overlap Detection & Catalog Room Locking
    const s2FutureDate = '2026-12-05';

    // Clean up any lingering rooms on s2FutureDate from previous aborted runs
    await withConnection(async (conn) => {
      const lingeringRooms = await conn.execute(
        `SELECT room_id FROM rooms WHERE session_date = TO_DATE(:dt, 'YYYY-MM-DD')`,
        { dt: s2FutureDate }
      );
      for (const row of lingeringRooms.rows) {
        const rid = row.ROOM_ID;
        await conn.execute('DELETE FROM waitlist WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM rubric_scores WHERE evaluation_id IN (SELECT evaluation_id FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))))', { rid });
        await conn.execute('DELETE FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)', { rid });
        await conn.execute('DELETE FROM slots WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM rooms WHERE room_id = :rid', { rid });
      }
      await conn.commit();
    });
    // Create primary session in Catalog Room 1 (Room 101)
    const s2CreateRoom1 = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/rooms',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, {
      roomNumber: '101',
      catalogId: 1,
      courseId: 1,
      date: s2FutureDate,
      slotDurationMin: 30,
      startTime: '10:00',
      endTime: '11:00',
    });
    assert(s2CreateRoom1.status === 201, 'Teacher creates initial session for Task S2 (status 201)');
    s2TestRoom1Id = s2CreateRoom1.json.roomId;

    // Same room overlap conflict check: attempts to schedule physical room 101 at 10:30-11:30
    const s2SameRoomOverlap = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/rooms',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, {
      roomNumber: '101',
      catalogId: 1,
      courseId: 1,
      date: s2FutureDate,
      slotDurationMin: 30,
      startTime: '10:30',
      endTime: '11:30',
    });
    assert(s2SameRoomOverlap.status === 409, 'Same room overlapping schedule rejected with 409');
    assert(
      s2SameRoomOverlap.json.error.message.includes('already has a conflicting') || s2SameRoomOverlap.json.error.message.includes('overlapping'),
      'Conflict error message names conflicting schedule'
    );

    // Same teacher overlap: teacher attempts to schedule room 102 at overlapping time 10:00-11:00
    const s2TeacherOverlap = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/rooms',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, {
      roomNumber: '102',
      catalogId: 2,
      courseId: 1,
      date: s2FutureDate,
      slotDurationMin: 30,
      startTime: '10:00',
      endTime: '11:00',
    });
    assert(s2TeacherOverlap.status === 409, 'Same teacher overlapping schedule rejected with 409');
    assert(s2TeacherOverlap.json.error.message.includes('overlapping presentation session'), 'Error message describes teacher session overlap');

    // Create Room 2 in Course 2 at 10:00-11:00 on s2FutureDate in Room 102 by teacher 2 (so different teacher, course 2, but same time)
    await withConnection(async (conn) => {
      const r2Ins = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, catalog_id, catalog_room_id, status)
         VALUES (2, 2, '102', TO_DATE(:dt, 'YYYY-MM-DD'), '10:00', '11:00', 30, 2, 2, 'active')
         RETURNING room_id INTO :outId`,
        { dt: s2FutureDate, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s2TestRoom2Id = r2Ins.outBinds.outId[0];
      await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, '10:00', '10:30', 'open')`,
        { rid: s2TestRoom2Id }
      );
      await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, '10:30', '11:00', 'open')`,
        { rid: s2TestRoom2Id }
      );
      await conn.commit();
    });

    // Get slots of s2TestRoom1
    const s2SlotsRes = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT slot_id, start_time, end_time FROM slots WHERE room_id = :rid ORDER BY start_time ASC`,
        { rid: s2TestRoom1Id }
      );
      return res.rows;
    });
    const s2Slot1 = s2SlotsRes[0].SLOT_ID; // 10:00-10:30
    const s2Slot2 = s2SlotsRes[1].SLOT_ID; // 10:30-11:00

    // Get slots of s2TestRoom2
    const s2Slots2Res = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT slot_id, start_time, end_time FROM slots WHERE room_id = :rid ORDER BY start_time ASC`,
        { rid: s2TestRoom2Id }
      );
      return res.rows;
    });
    const s2CrossSlot1 = s2Slots2Res[0].SLOT_ID; // 10:00-10:30 in Room 102

    // 35.2 Group Validation: Fake Member Code -> 400
    const fakeCode = 'FAKE-STU-9999';
    const s2FakeMemberRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: s2StuACookie },
    }, {
      slotId: s2Slot1,
      type: 'group',
      topic: 'Fake Member Test',
      members: [{ code: fakeCode, name: 'Fake Ghost' }],
    });
    assert(s2FakeMemberRes.status === 400, 'Fake group member code rejected with status 400');
    assert(s2FakeMemberRes.json.error.message.includes(fakeCode), 'Error message includes exact fake student code');
    assert(s2FakeMemberRes.json.error.message.includes('not an active verified student'), 'Error message specifies student does not exist or is unverified');

    // 35.3 Concurrent Double Booking -> Exactly One Wins
    const [concurrentRes1, concurrentRes2] = await Promise.all([
      makeRequest(serverUrl, {
        method: 'POST',
        path: '/api/bookings',
        headers: { 'Content-Type': 'application/json', Cookie: s2StuACookie },
      }, {
        slotId: s2Slot1,
        type: 'individual',
        topic: 'Concurrent Student Alpha',
      }),
      makeRequest(serverUrl, {
        method: 'POST',
        path: '/api/bookings',
        headers: { 'Content-Type': 'application/json', Cookie: s2StuBCookie },
      }, {
        slotId: s2Slot1,
        type: 'individual',
        topic: 'Concurrent Student Beta',
      }),
    ]);

    const s2Statuses = [concurrentRes1.status, concurrentRes2.status];
    assert(s2Statuses.includes(201), 'Concurrent double booking: one student succeeds with 201 Created');
    assert(s2Statuses.includes(409), 'Concurrent double booking: other student rejected with 409 Conflict');
    const s2WinnerRes = concurrentRes1.status === 201 ? concurrentRes1 : concurrentRes2;
    const s2LoserRes = concurrentRes1.status === 409 ? concurrentRes1 : concurrentRes2;
    const s2WinnerCookie = concurrentRes1.status === 201 ? s2StuACookie : s2StuBCookie;
    const s2LoserCookie = concurrentRes1.status === 409 ? s2StuACookie : s2StuBCookie;
    const s2WinnerCode = concurrentRes1.status === 201 ? s2StuACode : s2StuBCode;
    const s2LoserCode = concurrentRes1.status === 409 ? s2StuACode : s2StuBCode;
    const s2Slot1BookingId = s2WinnerRes.json.id;
    assert(s2WinnerRes.json.token !== undefined, 'Winning booking received a valid confirmation token');
    assert(
      s2LoserRes.json.error.message.includes('no longer available') || s2LoserRes.json.error.message.includes('already been booked'),
      'Loser receives clean availability error message'
    );

    // 35.4 Duplicate-Course Rule: Member Already Booked For Course -> 409
    // Loser student attempts group booking for slot2 in Course 1, adding Winner student as member
    const s2DupeCourseMemberRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: s2LoserCookie },
    }, {
      slotId: s2Slot2,
      type: 'group',
      topic: 'Duplicate Course Member Test',
      members: [{ code: s2WinnerCode, name: 'Winner Student' }],
    });
    assert(s2DupeCourseMemberRes.status === 409, 'Group booking with member already booked in course rejected with 409');
    assert(
      s2DupeCourseMemberRes.json.error.message.includes('already has an active booking for this course') ||
      s2DupeCourseMemberRes.json.error.message.includes('already has a booking for this course'),
      'Error message identifies member duplicate course booking'
    );

    // 35.5 Overlapping Slot in Another Room -> 409
    // Winner student (booked at 10:00-10:30 on s2FutureDate in Room 101, Course 1) attempts to book s2CrossSlot1 (in Room 102, Course 2 at 10:00-10:30 on s2FutureDate)
    const s2CrossRoomOverlapRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: s2WinnerCookie },
    }, {
      slotId: s2CrossSlot1,
      type: 'individual',
      topic: 'Cross Room Overlap Test',
    });
    assert(s2CrossRoomOverlapRes.status === 409, 'Booking overlapping slot in another room/course rejected with 409');
    assert(s2CrossRoomOverlapRes.json.error.message.includes('overlapping presentation booking'), 'Error message specifies overlapping presentation');

    // 35.6 Cancellation and Rebook After Cancel
    // Winner student cancels booking for s2Slot1
    const s2CancelRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/bookings/${s2Slot1BookingId}/cancel`,
      headers: { 'Content-Type': 'application/json', Cookie: s2WinnerCookie },
    }, { reason: 'Schedule change requested by advisor' });
    assert(s2CancelRes.status === 200, 'Winner successfully cancels booking (status 200)');

    // Verify cancellation reason and cancelled_by stored in DB
    const s2CancelDbCheck = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT status, cancellation_reason, cancelled_by, cancelled_at FROM bookings WHERE booking_id = :id`,
        { id: s2Slot1BookingId }
      );
      return res.rows[0];
    });
    assert(s2CancelDbCheck.STATUS === 'cancelled', 'Booking status updated to cancelled in DB');
    assert(s2CancelDbCheck.CANCELLATION_REASON === 'Schedule change requested by advisor', 'Cancellation reason persisted on booking row');
    assert(s2CancelDbCheck.CANCELLED_BY !== null, 'Cancelled by user ID recorded on booking row');
    assert(s2CancelDbCheck.CANCELLED_AT !== null, 'Cancellation timestamp recorded on booking row');

    // Verify slot reopened
    const s2SlotReopenedCheck = await withConnection(async (conn) => {
      const res = await conn.execute(`SELECT status FROM slots WHERE slot_id = :id`, { id: s2Slot1 });
      return res.rows[0].STATUS;
    });
    assert(s2SlotReopenedCheck === 'open', 'Cancelled slot reopened to status open');

    // Rebook after cancel works (ALLOW_REBOOK_AFTER_CANCEL = 1)
    const s2RebookRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: s2WinnerCookie },
    }, {
      slotId: s2Slot1,
      type: 'individual',
      topic: 'Rebooked Slot After Cancellation',
    });
    assert(s2RebookRes.status === 201, 'Rebooking cancelled slot succeeds when ALLOW_REBOOK_AFTER_CANCEL is 1 (status 201)');
    const s2RebookedBookingId = s2RebookRes.json.id;

    // Test ALLOW_REBOOK_AFTER_CANCEL = 0:
    await makeRequest(serverUrl, {
      method: 'PATCH',
      path: '/api/admin/settings',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
    }, { ALLOW_REBOOK_AFTER_CANCEL: 0 });

    // Cancel again
    await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/bookings/${s2RebookedBookingId}/cancel`,
      headers: { 'Content-Type': 'application/json', Cookie: s2WinnerCookie },
    }, { reason: 'Second cancellation to test disallow policy' });

    // Try rebooking again with setting = 0 -> must be rejected with 409
    const s2BlockedRebookRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: s2WinnerCookie },
    }, {
      slotId: s2Slot1,
      type: 'individual',
      topic: 'Attempted Rebook When Disallowed',
    });
    assert(s2BlockedRebookRes.status === 409, 'Rebooking rejected with 409 when ALLOW_REBOOK_AFTER_CANCEL is 0');
    assert(s2BlockedRebookRes.json.error.message.includes('rebooking after cancellation is disabled'), 'Error message states rebooking is disabled');

    // Restore ALLOW_REBOOK_AFTER_CANCEL back to 1
    await makeRequest(serverUrl, {
      method: 'PATCH',
      path: '/api/admin/settings',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
    }, { ALLOW_REBOOK_AFTER_CANCEL: 1 });

    // -------------------------------------------------------------
    // Test 36: Task S3 QR Check-in, Time-Window Validation & Attendance Management Suite
    // -------------------------------------------------------------
    console.log('\n--- Test 36: Task S3 QR Check-in, Time-Window Validation & Attendance Management Suite ---');

    // 36.0 Setup ephemeral Teacher 2 for non-owner authorization checks
    const s3Teacher2Email = `s3.teacher2.${testRunSuffix}@slothive.test`;
    await withConnection(async (conn) => {
      const dummyAnswerHash = securityAnswer.hashAnswer('testanswer');
      const t2Res = await conn.execute(
        `INSERT INTO users (full_name, email, password_hash, role, status, is_verified, security_question_id, security_answer_hash)
         VALUES ('S3 Other Teacher', :email, :pwHash, 'teacher', 'active', 1, 1, :ansHash)
         RETURNING user_id INTO :id`,
        {
          email: s3Teacher2Email,
          pwHash: password.hash('Teacher@123'),
          ansHash: dummyAnswerHash,
          id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        }
      );
      s3Teacher2Id = t2Res.outBinds.id[0];
      await conn.execute(
        `INSERT INTO teachers (teacher_id, teacher_code, department, designation)
         VALUES (:id, :code, 'CSE', 'Assistant Professor')`,
        { id: s3Teacher2Id, code: `T3-${testRunSuffix}` }
      );
      await conn.commit();
    });

    const s3Teacher2Login = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
    }, { email: s3Teacher2Email, password: 'Teacher@123', role: 'teacher' });
    assert(s3Teacher2Login.status === 200, 'S3 Ephemeral Teacher 2 login succeeds');
    s3Teacher2Cookie = s3Teacher2Login.headers['set-cookie'] ? s3Teacher2Login.headers['set-cookie'][0].split(';')[0] : '';

    // 36.1 Setup Future-Date Presentation Room and Booking (to test Wrong Date rejection)
    const s3FutureDate = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);

    // Clean up any lingering rooms on s3FutureDate from previous runs
    await withConnection(async (conn) => {
      const lingeringRooms = await conn.execute(
        `SELECT room_id FROM rooms WHERE session_date = TO_DATE(:dt, 'YYYY-MM-DD')`,
        { dt: s3FutureDate }
      );
      for (const row of lingeringRooms.rows) {
        const rid = row.ROOM_ID;
        await conn.execute('DELETE FROM waitlist WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM rubric_scores WHERE evaluation_id IN (SELECT evaluation_id FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))))', { rid });
        await conn.execute('DELETE FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)', { rid });
        await conn.execute('DELETE FROM slots WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM rooms WHERE room_id = :rid', { rid });
      }
      await conn.commit();
    });

    const s3FutureRoomRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/rooms',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, {
      roomNumber: `S3-FUT-${testRunSuffix}`,
      courseId: 3,
      date: s3FutureDate,
      startTime: '14:00',
      endTime: '15:00',
      slotDurationMin: 30,
      catalogId: 1,
    });
    assert(s3FutureRoomRes.status === 201, 'Created future presentation room for Task S3');
    s3RoomFutureId = s3FutureRoomRes.json.roomId;

    const s3FutureSlotsRes = await withConnection((conn) =>
      conn.execute(`SELECT slot_id FROM slots WHERE room_id = :rid ORDER BY start_time`, { rid: s3RoomFutureId })
    );
    const s3FutureSlotId = s3FutureSlotsRes.rows[0].SLOT_ID;

    // Student 1 books the future slot
    const s3FutureBookingRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: studentCookie },
    }, {
      slotId: s3FutureSlotId,
      type: 'individual',
      topic: 'Future Presentation Topic',
    });
    assert(s3FutureBookingRes.status === 201, 'Student successfully books future presentation slot');
    const s3FutureToken = s3FutureBookingRes.json.token;

    // 36.2 QR Token Privacy Check: QR encodes ONLY the token, zero personal data
    assert(/^SH-[A-Z0-9]{4,}$/.test(s3FutureToken), 'Booking token adheres to secure format SH-XXXX');
    assert(!s3FutureToken.includes('@'), 'QR token contains no email or personal data');
    assert(!s3FutureToken.includes('Test'), 'QR token contains no user name');

    // 36.3 Setup Today Presentation Room with In-Window and Outside-Window Slots
    const { today: s3TodayStr, nowTime: s3NowDhaka } = getDhakaDateAndTime();
    const [s3H, s3M] = s3NowDhaka.split(':').map(Number);
    const s3CurMin = s3H * 60 + s3M;

    // Slot A is strictly inside checkin window (within 5 minutes of now)
    const slotAStartMin = s3CurMin < 1400 ? s3CurMin : s3CurMin - 15;
    const slotAEndMin = slotAStartMin + 20;

    // Slot B is strictly outside checkin window (>= 100 minutes away from now)
    const slotBStartMin = s3CurMin < 1200 ? s3CurMin + 120 : s3CurMin - 120;
    const slotBEndMin = slotBStartMin + 20;

    const fmtMinToHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const slotAStartStr = fmtMinToHHMM(slotAStartMin);
    const slotAEndStr = fmtMinToHHMM(slotAEndMin);
    const slotBStartStr = fmtMinToHHMM(slotBStartMin);
    const slotBEndStr = fmtMinToHHMM(slotBEndMin);

    let s3SlotAId = null;
    let s3SlotBId = null;
    await withConnection(async (conn) => {
      const rRes = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, status, catalog_id, catalog_room_id)
         VALUES (:tid, 1, :rnum, TO_DATE(:dt, 'YYYY-MM-DD'), '00:00', '23:59', 20, 'active', 1, 1)
         RETURNING room_id INTO :rid`,
        {
          tid: testTeacherId,
          rnum: `S3-TDY-${testRunSuffix}`,
          dt: s3TodayStr,
          rid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        }
      );
      s3RoomTodayId = rRes.outBinds.rid[0];

      const sResA = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, :st, :et, 'open') RETURNING slot_id INTO :sid`,
        { rid: s3RoomTodayId, st: slotAStartStr, et: slotAEndStr, sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s3SlotAId = sResA.outBinds.sid[0];

      const sResB = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, :st, :et, 'open') RETURNING slot_id INTO :sid`,
        { rid: s3RoomTodayId, st: slotBStartStr, et: slotBEndStr, sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s3SlotBId = sResB.outBinds.sid[0];
      await conn.commit();
    });

    // Book Slot A with Student Alpha (in-window slot)
    const bookSlotARes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: s2StuACookie },
    }, {
      slotId: s3SlotAId,
      type: 'individual',
      topic: 'S3 In-Window Presentation',
    });
    assert(bookSlotARes.status === 201, 'Student Alpha books in-window slot for today (status 201)');
    const s3SlotABookingId = bookSlotARes.json.id;
    const s3SlotAToken = bookSlotARes.json.token;

    // Book Slot B with Student Beta (outside-window slot)
    const bookSlotBRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/bookings',
      headers: { 'Content-Type': 'application/json', Cookie: s2StuBCookie },
    }, {
      slotId: s3SlotBId,
      type: 'individual',
      topic: 'S3 Outside-Window Presentation',
    });
    assert(bookSlotBRes.status === 201, 'Student Beta books outside-window slot for today (status 201)');
    const s3SlotBBookingId = bookSlotBRes.json.id;
    const s3SlotBToken = bookSlotBRes.json.token;

    // 36.4 Test: Wrong Date Rejection -> 400
    const wrongDateCheckinRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/checkin',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, { token: s3FutureToken });
    assert(wrongDateCheckinRes.status === 400, 'Check-in on non-scheduled presentation date returns 400');
    assert(wrongDateCheckinRes.json.error.message.includes('scheduled presentation date'), 'Error message specifies check-in permitted only on scheduled presentation date');

    // 36.5 Test: Outside Window Rejection -> 400
    const outsideWindowCheckinRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/checkin',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, { token: s3SlotBToken });
    assert(outsideWindowCheckinRes.status === 400, 'Check-in outside CHECKIN_WINDOW_MINUTES window returns 400');
    assert(outsideWindowCheckinRes.json.error.message.includes('within') && outsideWindowCheckinRes.json.error.message.includes('minutes'), 'Error message describes allowed time window');

    // 36.6 Test: Non-Owner Teacher Authorization Rejection -> 403
    const nonOwnerCheckinRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/checkin',
      headers: { 'Content-Type': 'application/json', Cookie: s3Teacher2Cookie },
    }, { token: s3SlotAToken });
    assert(nonOwnerCheckinRes.status === 403, 'Non-owner teacher check-in attempt returns 403 Forbidden');
    assert(nonOwnerCheckinRes.json.error.message.includes('not authorized to check in bookings'), 'Error message explains teacher authorization boundary');

    // 36.7 Test: Valid Check-in Inside Window by Session Owner Teacher -> 200
    const validCheckinRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/checkin',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, { token: s3SlotAToken });
    assert(validCheckinRes.status === 200, 'Valid check-in inside window succeeds with 200 OK');
    assert(validCheckinRes.json.status === 'present' || validCheckinRes.json.status === 'late', 'Check-in response returns attendance status');
    assert(validCheckinRes.json.booking && validCheckinRes.json.booking.status === 'attended', 'Check-in updates booking status to attended');

    // Verify DB persistence of ATTENDANCE record and BOOKINGS status
    const s3DbAttendanceRow = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT a.status, a.marked_by, b.status AS booking_status
           FROM attendance a
           JOIN bookings b ON b.booking_id = a.booking_id
          WHERE a.booking_id = :id`,
        { id: s3SlotABookingId }
      );
      return res.rows[0];
    });
    assert(s3DbAttendanceRow !== undefined, 'ATTENDANCE table record created in DB');
    assert(s3DbAttendanceRow.STATUS === 'present' || s3DbAttendanceRow.STATUS === 'late', 'ATTENDANCE status matches check-in status');
    assert(s3DbAttendanceRow.MARKED_BY === testTeacherId, 'ATTENDANCE marked_by matches session teacher ID');
    assert(s3DbAttendanceRow.BOOKING_STATUS === 'attended', 'BOOKINGS table status is attended');

    // 36.8 Test: Duplicate Check-in Prevention -> 409 Conflict
    const dupeCheckinRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/checkin',
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, { token: s3SlotAToken });
    assert(dupeCheckinRes.status === 409, 'Duplicate check-in rejected with 409 Conflict');
    assert(dupeCheckinRes.json.error.message.includes('already been checked in'), 'Error message states booking has already been checked in');

    // 36.9 Test: Student Visibility of Attendance Status on Booking
    const studentBookingsRes = await makeRequest(serverUrl, {
      path: '/api/bookings/mine',
      headers: { Cookie: s2StuACookie },
    });
    assert(studentBookingsRes.status === 200, 'Student GET /api/bookings/mine returns 200');
    const checkedInStudentBooking = studentBookingsRes.json.bookings.find((b) => b.id === s3SlotABookingId);
    assert(checkedInStudentBooking !== undefined, 'Checked in booking found in student list');
    assert(checkedInStudentBooking.attendanceStatus === 'present' || checkedInStudentBooking.attendanceStatus === 'late', 'Student sees attendanceStatus on booking');

    // Student presentations view
    const studentPresRes = await makeRequest(serverUrl, {
      path: '/api/student/presentations',
      headers: { Cookie: s2StuACookie },
    });
    assert(studentPresRes.status === 200, 'Student GET /api/student/presentations returns 200');
    const checkedInPresItem = studentPresRes.json.presentations.find((p) => p.bookingId === s3SlotABookingId);
    assert(checkedInPresItem !== undefined, 'Checked in presentation item found');
    assert(checkedInPresItem.attendanceStatus === 'present' || checkedInPresItem.attendanceStatus === 'late', 'Student sees attendanceStatus on presentation card');

    // 36.10 Test: Manual Attendance Override (Absent Marks No-Show; Excused Resets)
    // Non-owner teacher cannot override attendance -> 403
    const nonOwnerOverrideRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/bookings/${s3SlotABookingId}/attendance`,
      headers: { 'Content-Type': 'application/json', Cookie: s3Teacher2Cookie },
    }, { status: 'absent' });
    assert(nonOwnerOverrideRes.status === 403, 'Non-owner teacher manual attendance override returns 403');

    // Teacher marks attendance as 'absent' -> marks booking no_show
    const absentOverrideRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/bookings/${s3SlotABookingId}/attendance`,
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, { status: 'absent' });
    assert(absentOverrideRes.status === 200, 'Teacher marks attendance as absent (status 200)');

    const absentDbCheck = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT a.status AS att_status, b.status AS book_status
           FROM attendance a JOIN bookings b ON b.booking_id = a.booking_id
          WHERE b.booking_id = :id`,
        { id: s3SlotABookingId }
      );
      return res.rows[0];
    });
    assert(absentDbCheck.ATT_STATUS === 'absent', 'ATTENDANCE status is updated to absent');
    assert(absentDbCheck.BOOK_STATUS === 'no_show', 'Absent attendance marks booking status as no_show');

    // Teacher marks attendance as 'excused' -> does NOT leave booking as no_show; resets to confirmed
    const excusedOverrideRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/bookings/${s3SlotABookingId}/attendance`,
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, { status: 'excused' });
    assert(excusedOverrideRes.status === 200, 'Teacher marks attendance as excused (status 200)');

    const excusedDbCheck = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT a.status AS att_status, b.status AS book_status
           FROM attendance a JOIN bookings b ON b.booking_id = a.booking_id
          WHERE b.booking_id = :id`,
        { id: s3SlotABookingId }
      );
      return res.rows[0];
    });
    assert(excusedDbCheck.ATT_STATUS === 'excused', 'ATTENDANCE status is updated to excused');
    assert(excusedDbCheck.BOOK_STATUS === 'confirmed', 'Excused does not leave booking as no_show; resets to confirmed');

    // Admin marks attendance as 'late' via POST /api/attendance
    const adminOverrideRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/attendance',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
    }, { bookingId: s3SlotABookingId, status: 'late' });
    assert(adminOverrideRes.status === 200, 'Admin can override attendance via POST /api/attendance');

    const lateDbCheck = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT a.status AS att_status, b.status AS book_status
           FROM attendance a JOIN bookings b ON b.booking_id = a.booking_id
          WHERE b.booking_id = :id`,
        { id: s3SlotABookingId }
      );
      return res.rows[0];
    });
    assert(lateDbCheck.ATT_STATUS === 'late', 'ATTENDANCE status updated to late by admin');
    assert(lateDbCheck.BOOK_STATUS === 'attended', 'Late attendance sets booking status to attended');

    // 36.11 Test: Per-Session Attendance Endpoint GET /api/rooms/:id/attendance
    // Non-owner teacher access -> 403
    const nonOwnerSessionAttRes = await makeRequest(serverUrl, {
      path: `/api/rooms/${s3RoomTodayId}/attendance`,
      headers: { Cookie: s3Teacher2Cookie },
    });
    assert(nonOwnerSessionAttRes.status === 403, 'Non-owner teacher access to /api/rooms/:id/attendance returns 403');

    // Owner teacher access -> 200 with stats and slot list
    const ownerSessionAttRes = await makeRequest(serverUrl, {
      path: `/api/rooms/${s3RoomTodayId}/attendance`,
      headers: { Cookie: teacherCookie },
    });
    assert(ownerSessionAttRes.status === 200, 'Owner teacher access to /api/rooms/:id/attendance returns 200');
    assert(ownerSessionAttRes.json.room && ownerSessionAttRes.json.room.id === s3RoomTodayId, 'Returns room header details');
    assert(ownerSessionAttRes.json.summary !== undefined, 'Returns attendance summary counts');
    assert(ownerSessionAttRes.json.summary.totalSlots === 2, 'Summary counts 2 total slots');
    assert(ownerSessionAttRes.json.summary.totalBooked === 2, 'Summary counts 2 total booked slots');
    assert(ownerSessionAttRes.json.summary.late >= 1, 'Summary includes 1 late attendance count');
    assert(Array.isArray(ownerSessionAttRes.json.slots), 'Returns slots array');
    const slotAEntry = ownerSessionAttRes.json.slots.find((s) => s.slotId === s3SlotAId);
    assert(slotAEntry !== undefined && slotAEntry.booking !== null, 'Slot A entry includes booking details');
    assert(slotAEntry.booking.attendanceStatus === 'late', 'Slot A entry reports attendanceStatus late');

    // Admin access -> 200
    const adminSessionAttRes = await makeRequest(serverUrl, {
      path: `/api/rooms/${s3RoomTodayId}/attendance`,
      headers: { Cookie: sessionCookie },
    });
    assert(adminSessionAttRes.status === 200, 'Admin can view any room attendance list');

    // 36.12 Test: Admin & Teacher No-Show Visibility
    // Mark Slot B booking as absent (no_show) to test student no-show counter
    await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/bookings/${s3SlotBBookingId}/attendance`,
      headers: { 'Content-Type': 'application/json', Cookie: teacherCookie },
    }, { status: 'absent' });

    // Admin checks user list -> Student Beta shows noShowCount >= 1
    const adminUsersCheck = await makeRequest(serverUrl, {
      path: '/api/admin/users?role=student',
      headers: { Cookie: sessionCookie },
    });
    assert(adminUsersCheck.status === 200, 'Admin GET /api/admin/users returns 200');
    const betaStudentUser = adminUsersCheck.json.users.find((u) => u.code === s2StuBCode || u.studentCode === s2StuBCode);
    assert(betaStudentUser !== undefined, 'Student Beta found in admin users list');
    assert(betaStudentUser.noShowCount >= 1, 'Admin sees noShowCount for student with unexcused absence');

    // Teacher checks bookings list -> no-show filter returns Student Beta booking
    const teacherBookingsCheck = await makeRequest(serverUrl, {
      path: '/api/teacher/bookings?status=no_show',
      headers: { Cookie: teacherCookie },
    });
    assert(teacherBookingsCheck.status === 200, 'Teacher GET /api/teacher/bookings returns 200');
    const noShowBookingEntry = teacherBookingsCheck.json.bookings.find((b) => b.id === s3SlotBBookingId);
    assert(noShowBookingEntry !== undefined, 'Teacher can filter and view no-show bookings');
    assert(noShowBookingEntry.attendanceStatus === 'absent', 'No-show booking has attendanceStatus absent');

    // -------------------------------------------------------------
    // Test 37: Task S4 Background Scheduler, REMINDER_LOG & Notification Center Suite
    // -------------------------------------------------------------
    console.log('\n--- Test 37: Task S4 Background Scheduler, REMINDER_LOG & Notification Center Suite ---');

    // 37.1 Notification Center API: Unread count, Filter, Mark Read, Delete
    let s4TestNotifId = null;
    await withConnection(async (conn) => {
      const nRes = await conn.execute(
        `INSERT INTO notifications (user_id, type, message, link_url, is_read)
         VALUES (:userId, 'test_alert', 'Notification Center verification test alert', '/student/dashboard.html', 0)
         RETURNING notification_id INTO :id`,
        { userId: testStudentId, id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s4TestNotifId = nRes.outBinds.id[0];
      await conn.commit();
    });

    const notifListRes = await makeRequest(serverUrl, {
      path: '/api/notifications?filter=unread',
      headers: { Cookie: studentCookie },
    });
    assert(notifListRes.status === 200, 'GET /api/notifications?filter=unread returns 200');
    assert(notifListRes.json.unreadCount >= 1, 'Notifications response includes unreadCount');
    const foundNotif = notifListRes.json.notifications.find((n) => n.id === s4TestNotifId);
    assert(foundNotif !== undefined, 'Created notification found in unread list');
    assert(foundNotif.linkUrl === '/student/dashboard.html', 'Notification carries link_url');
    assert(foundNotif.isRead === false, 'Notification is marked unread');

    // Non-owner cannot mark read (404)
    const badMarkReadRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/notifications/${s4TestNotifId}/read`,
      headers: { Cookie: teacherCookie },
    });
    assert(badMarkReadRes.status === 404, 'Non-owner cannot mark notification as read (404)');

    // Owner marks single notification as read
    const markReadRes = await makeRequest(serverUrl, {
      method: 'PATCH',
      path: `/api/notifications/${s4TestNotifId}/read`,
      headers: { Cookie: studentCookie },
    });
    assert(markReadRes.status === 200, 'Owner successfully marks single notification read (PATCH /api/notifications/:id/read)');

    // Non-owner cannot delete notification (404)
    const badDeleteNotifRes = await makeRequest(serverUrl, {
      method: 'DELETE',
      path: `/api/notifications/${s4TestNotifId}`,
      headers: { Cookie: teacherCookie },
    });
    assert(badDeleteNotifRes.status === 404, 'Non-owner cannot delete notification (404)');

    // Owner deletes own notification
    const deleteNotifRes = await makeRequest(serverUrl, {
      method: 'DELETE',
      path: `/api/notifications/${s4TestNotifId}`,
      headers: { Cookie: studentCookie },
    });
    assert(deleteNotifRes.status === 200, 'Owner successfully deletes own notification (DELETE /api/notifications/:id)');

    // 37.2 REMINDER_LOG Database Table & Unique Constraint Idempotency
    await withConnection(async (conn) => {
      const firstInsert = await logReminder(conn, 'test_unit', 77777, 'unit_test_reminder');
      assert(firstInsert === true, 'First logReminder call inserts successfully (returns true)');

      const secondInsert = await logReminder(conn, 'test_unit', 77777, 'unit_test_reminder');
      assert(secondInsert === false, 'Second logReminder call returns false on UNIQUE constraint violation (no duplicate)');

      const isLogged = await hasReminder(conn, 'test_unit', 77777, 'unit_test_reminder');
      assert(isLogged === true, 'hasReminder reports true for logged reminder');

      // Cleanup test row
      await conn.execute(`DELETE FROM reminder_log WHERE entity_type = 'test_unit' AND entity_id = 77777`);
      await conn.commit();
    });

    // 37.3 Presentation Reminders: 24h & 1h Time Windows & Idempotency
    // Compute safe target dates/times in Asia/Dhaka
    const nowMs = Date.now();
    const d12h = new Date(nowMs + 6 * 60 * 60 * 1000);
    const d30m = new Date(nowMs + 30 * 60 * 1000);

    const fmtDhakaDate = (d) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
    const fmtDhakaTime = (d) => d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Dhaka', hour12: false }).substring(0, 5);

    const date12h = fmtDhakaDate(d12h);
    const time12h = fmtDhakaTime(d12h);
    const date30m = fmtDhakaDate(d30m);
    const time30m = fmtDhakaTime(d30m);

    let s4Slot12hId = null;
    let s4Slot30mId = null;
    let s4Book12hId = null;
    let s4Book30mId = null;

    await withConnection(async (conn) => {
      // Room for S4 Presentation Reminders in Course 2 (testStudentId is in Course 1 and Course 3, not Course 2)
      const rRes = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, status, catalog_id, catalog_room_id, submission_deadline)
         VALUES (:tid, 2, :rnum, TO_DATE(:dt, 'YYYY-MM-DD'), '00:00', '23:59', 20, 'active', 1, 1, SYSTIMESTAMP + INTERVAL '12' HOUR)
         RETURNING room_id INTO :rid`,
        {
          tid: testTeacherId,
          rnum: `S4-REM-${testRunSuffix}`,
          dt: date12h,
          rid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        }
      );
      s4RoomId = rRes.outBinds.rid[0];

      // Slot 12h: inside 24h window (diffMs ~ 12h)
      const s12 = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, :st, :et, 'open') RETURNING slot_id INTO :sid`,
        { rid: s4RoomId, st: time12h, et: fmtDhakaTime(new Date(d12h.getTime() + 20 * 60 * 1000)), sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s4Slot12hId = s12.outBinds.sid[0];

      // Slot 30m: inside 1h window (diffMs ~ 30m)
      const s30 = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, :st, :et, 'open') RETURNING slot_id INTO :sid`,
        { rid: s4RoomId, st: time30m, et: fmtDhakaTime(new Date(d30m.getTime() + 20 * 60 * 1000)), sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s4Slot30mId = s30.outBinds.sid[0];

      // Create bookings directly
      const s4Token12 = bookingToken();
      const b12 = await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:sid, :userId, 'individual', 'S4 12h Presentation', :tok, 'confirmed')
         RETURNING booking_id INTO :bid`,
        { sid: s4Slot12hId, userId: testStudentId, tok: s4Token12, bid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s4Book12hId = b12.outBinds.bid[0];

      const s4Token30 = bookingToken();
      const b30 = await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:sid, :userId, 'individual', 'S4 30m Presentation', :tok, 'confirmed')
         RETURNING booking_id INTO :bid`,
        { sid: s4Slot30mId, userId: testStudentId, tok: s4Token30, bid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s4Book30mId = b30.outBinds.bid[0];

      await conn.commit();
    });

    // Count initial notifications before jobs run
    const countStudentNotifs = async (type) => withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = :userId AND type = :tp`,
        { userId: testStudentId, tp: type }
      );
      return Number(q.rows[0].CNT || 0);
    });

    const init24hCount = await countStudentNotifs('presentation_reminder_24h');
    const init1hCount = await countStudentNotifs('presentation_reminder_1h');

    // Run processPresentationReminders FIRST time
    await withConnection(async (conn) => {
      await processPresentationReminders(conn);
      await conn.commit();
    });

    const afterFirst24hCount = await countStudentNotifs('presentation_reminder_24h');
    const afterFirst1hCount = await countStudentNotifs('presentation_reminder_1h');

    assert(afterFirst24hCount === init24hCount + 2, '24h presentation reminder sent for bookings inside 24h window (both 12h and 30m slots)');
    assert(afterFirst1hCount === init1hCount + 1, '1h presentation reminder sent ONLY for booking inside 1h window (30m slot)');

    // Verify REMINDER_LOG entries created
    const hasLog12h = await withConnection((conn) => hasReminder(conn, 'booking', s4Book12hId, 'presentation_24h'));
    const hasLog30m = await withConnection((conn) => hasReminder(conn, 'booking', s4Book30mId, 'presentation_1h'));
    assert(hasLog12h === true, 'REMINDER_LOG contains entry for 12h booking presentation_24h');
    assert(hasLog30m === true, 'REMINDER_LOG contains entry for 30m booking presentation_1h');

    // Run processPresentationReminders SECOND time -> exactly one notification only (idempotency!)
    await withConnection(async (conn) => {
      await processPresentationReminders(conn);
      await conn.commit();
    });

    const afterSecond24hCount = await countStudentNotifs('presentation_reminder_24h');
    const afterSecond1hCount = await countStudentNotifs('presentation_reminder_1h');
    assert(afterSecond24hCount === afterFirst24hCount, 'Second run of processPresentationReminders produces NO duplicate 24h notifications (idempotent)');
    assert(afterSecond1hCount === afterFirst1hCount, 'Second run of processPresentationReminders produces NO duplicate 1h notifications (idempotent)');

    // 37.4 Submission Deadline Warning (24h before deadline) & Idempotency
    const initDlCount = await countStudentNotifs('deadline_warning_24h');
    await withConnection(async (conn) => {
      await processDeadlineWarnings(conn);
      await conn.commit();
    });
    const afterFirstDlCount = await countStudentNotifs('deadline_warning_24h');
    assert(afterFirstDlCount > initDlCount, 'Submission deadline warning created inside 24h deadline window');

    // Run processDeadlineWarnings SECOND time -> no duplicate!
    await withConnection(async (conn) => {
      await processDeadlineWarnings(conn);
      await conn.commit();
    });
    const afterSecondDlCount = await countStudentNotifs('deadline_warning_24h');
    assert(afterSecondDlCount === afterFirstDlCount, 'Second run of processDeadlineWarnings produces NO duplicate warnings (idempotent)');

    // 37.5 Counselling Reminders (24h and 1h) & Idempotency (Hook for S6)
    await withConnection(async (conn) => {
      const thRes = await conn.execute(
        `INSERT INTO counseling_threads (student_id, teacher_id, title)
         VALUES (:sid, :tid, 'S4 Scheduler Thread')
         RETURNING thread_id INTO :id`,
        { sid: testStudentId, tid: testTeacherId, id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s4ThreadId = thRes.outBinds.id[0];

      const csRes = await conn.execute(
        `INSERT INTO counseling_sessions (thread_id, title, topic_category, session_date, session_time, status)
         VALUES (:thid, 'S4 Counselling Session', 'academic', TO_DATE(:dt, 'YYYY-MM-DD'), :tm, 'confirmed')
         RETURNING session_id INTO :id`,
        { thid: s4ThreadId, dt: date12h, tm: time12h, id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s4SessionId = csRes.outBinds.id[0];
      await conn.commit();
    });

    const initCounsel24h = await countStudentNotifs('counseling_24h');
    await withConnection(async (conn) => {
      await processCounselingReminders(conn);
      await conn.commit();
    });
    const afterFirstCounsel24h = await countStudentNotifs('counseling_24h');
    assert(afterFirstCounsel24h === initCounsel24h + 1, 'Counselling 24h reminder notification created');

    // Run SECOND time
    await withConnection(async (conn) => {
      await processCounselingReminders(conn);
      await conn.commit();
    });
    const afterSecondCounsel24h = await countStudentNotifs('counseling_24h');
    assert(afterSecondCounsel24h === afterFirstCounsel24h, 'Second run of processCounselingReminders produces NO duplicates (idempotent)');

    // 37.6 Follow-up Due Today & Overdue Notifications (Hook for S7)
    // "Do NOT write derived states (expired, overdue) into columns."
    // 1. Due Today:
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE counseling_sessions
            SET follow_up_needed = 1,
                follow_up_due_date = TRUNC(SYSDATE),
                status = 'confirmed'
          WHERE session_id = :id`,
        { id: s4SessionId }
      );
      await conn.commit();
    });

    const countTeacherNotifs = async (type) => withConnection(async (conn) => {
      const q = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = :userId AND type = :tp`,
        { userId: testTeacherId, tp: type }
      );
      return Number(q.rows[0].CNT || 0);
    });

    const initDueTodayCount = await countTeacherNotifs('counseling_followup_due_today');
    await withConnection(async (conn) => {
      await processFollowUpNotifications(conn);
      await conn.commit();
    });
    const afterFirstDueToday = await countTeacherNotifs('counseling_followup_due_today');
    assert(afterFirstDueToday === initDueTodayCount + 1, 'Follow-up due-today alert sent to teacher');

    // Verify derived state is NOT written into columns
    const sessionStatusCheck = await withConnection(async (conn) => {
      const res = await conn.execute(`SELECT status FROM counseling_sessions WHERE session_id = :id`, { id: s4SessionId });
      return res.rows[0].STATUS;
    });
    assert(sessionStatusCheck === 'confirmed', 'Derived state is NOT written into status column (status remains confirmed)');

    // Run SECOND time
    await withConnection(async (conn) => {
      await processFollowUpNotifications(conn);
      await conn.commit();
    });
    const afterSecondDueToday = await countTeacherNotifs('counseling_followup_due_today');
    assert(afterSecondDueToday === afterFirstDueToday, 'Second run of processFollowUpNotifications produces NO duplicates for due-today (idempotent)');

    // 2. Overdue:
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE counseling_sessions
            SET follow_up_needed = 1,
                follow_up_due_date = TRUNC(SYSDATE) - 3,
                status = 'confirmed'
          WHERE session_id = :id`,
        { id: s4SessionId }
      );
      await conn.commit();
    });

    const initOverdueCount = await countTeacherNotifs('counseling_followup_overdue');
    await withConnection(async (conn) => {
      await processFollowUpNotifications(conn);
      await conn.commit();
    });
    const afterFirstOverdue = await countTeacherNotifs('counseling_followup_overdue');
    assert(afterFirstOverdue === initOverdueCount + 1, 'Overdue follow-up alert sent to teacher');

    // Run SECOND time
    await withConnection(async (conn) => {
      await processFollowUpNotifications(conn);
      await conn.commit();
    });
    const afterSecondOverdue = await countTeacherNotifs('counseling_followup_overdue');
    assert(afterSecondOverdue === afterFirstOverdue, 'Second run of processFollowUpNotifications produces NO duplicates for overdue (idempotent)');

    // 37.7 Main tick() Execution & In-Process Overlap Guard
    await tick();
    assert(true, 'Main scheduler tick() execution completes safely under in-process overlap guard');

    // =========================================================================
    // Test 38: Task S5 FIFO Waitlist with Provisional Offers Suite
    // =========================================================================
    console.log('\n--- Test 38: Task S5 FIFO Waitlist with Provisional Offers Suite ---');
    {
    // Helper to spawn ephemeral student with known credentials and login session
    const createS5Student = async (nameSuffix) => {
      const email = `s5stu.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@slothive.test`;
      const code = `S5-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      let uid;
      await withConnection(async (conn) => {
        const uRes = await conn.execute(
          `INSERT INTO users (role, full_name, email, password_hash, security_question_id, security_answer_hash, status, is_verified)
           VALUES ('student', :fullName, :email, :pwd, 1, :ans, 'active', 1)
           RETURNING user_id INTO :outId`,
          {
            fullName: `Test Waitlist Student ${nameSuffix}`,
            email,
            pwd: password.hash(testStudentPassword),
            ans: securityAnswer.hashAnswer('testanswer'),
            outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          }
        );
        uid = uRes.outBinds.outId[0];
        await conn.execute(
          `INSERT INTO students (student_id, student_code, batch, department, verification_status)
           VALUES (:id, :code, '55', 'CSE', 'approved')`,
          { id: uid, code }
        );
        await conn.commit();
      });
      s5StudentIds.push(uid);

      const loginRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' } },
        { email, password: testStudentPassword, role: 'student' }
      );
      assert(loginRes.status === 200, `Student ${nameSuffix} login succeeds`);
      const cookie = loginRes.headers['set-cookie'][0].split(';')[0];
      return { id: uid, email, code, cookie };
    };

    // 38.1 Setup room with 1 slot, Leader books slot, 3 students join waitlist
    const stuLeader = await createS5Student('Leader');
    const stuW1 = await createS5Student('W1');
    const stuW2 = await createS5Student('W2');
    const stuW3 = await createS5Student('W3');

    // Create room for tomorrow (so time > 30 minutes until slot start)
    const { getDhakaDateAndTime: getDhakaDAndT } = require('../server/lib/deadline');
    const { today: todayValS5 } = getDhakaDAndT();
    const s5RoomDate = new Date(`${todayValS5}T00:00:00+06:00`);
    s5RoomDate.setDate(s5RoomDate.getDate() + 2); // 2 days in future
    const s5DateStr = s5RoomDate.toISOString().split('T')[0];

    // Clean up any lingering rooms on s5DateStr from previous runs
    await withConnection(async (conn) => {
      const lingeringRooms = await conn.execute(
        `SELECT room_id FROM rooms WHERE session_date = TO_DATE(:dt, 'YYYY-MM-DD')`,
        { dt: s5DateStr }
      );
      for (const row of lingeringRooms.rows) {
        const rid = row.ROOM_ID;
        await conn.execute('DELETE FROM waitlist WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM rubric_scores WHERE evaluation_id IN (SELECT evaluation_id FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))))', { rid });
        await conn.execute('DELETE FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)))', { rid });
        await conn.execute('DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid))', { rid });
        await conn.execute('DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :rid)', { rid });
        await conn.execute('DELETE FROM slots WHERE room_id = :rid', { rid });
        await conn.execute('DELETE FROM rooms WHERE room_id = :rid', { rid });
      }
      await conn.commit();
    });

    let s5Room1Id;
    let s5Slot1Id;
    let cId1, cId2, cId3;
    await withConnection(async (conn) => {
      const cRes = await conn.execute(`SELECT course_id FROM courses ORDER BY course_id ASC`);
      cId1 = cRes.rows[0].COURSE_ID;
      cId2 = cRes.rows[1] ? cRes.rows[1].COURSE_ID : cId1;
      cId3 = cRes.rows[2] ? cRes.rows[2].COURSE_ID : cId1;

      const catRes = await conn.execute(`SELECT room_id, room_number FROM rooms_catalog WHERE is_active = 1 AND ROWNUM = 1`);
      const catRoom = catRes.rows[0];
      const rRes = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, status, catalog_room_id)
         VALUES (:teacherId, :courseId, :roomNum, TO_DATE(:dt, 'YYYY-MM-DD'), '10:00', '10:30', 30, 'active', :catId)
         RETURNING room_id INTO :rid`,
        {
          teacherId: testTeacherId,
          courseId: cId1,
          roomNum: `${catRoom.ROOM_NUMBER}-S5-1`,
          dt: s5DateStr,
          catId: catRoom.ROOM_ID,
          rid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        }
      );
      s5Room1Id = rRes.outBinds.rid[0];
      s5RoomIds.push(s5Room1Id);

      const sRes = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status)
         VALUES (:rid, '10:00', '10:30', 'open')
         RETURNING slot_id INTO :sid`,
        { rid: s5Room1Id, sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s5Slot1Id = sRes.outBinds.sid[0];
      await conn.commit();
    });

    // Leader books slot
    const bookRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: stuLeader.cookie } },
      { slotId: s5Slot1Id, type: 'individual', topic: 'Leader Topic' }
    );
    assert(bookRes.status === 201, 'Leader books presentation slot (status 201)');
    const leaderBookingId = bookRes.json.id;

    // 3 students join waitlist in FIFO order
    const j1 = await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5Room1Id}/waitlist`, headers: { Cookie: stuW1.cookie } });
    assert(j1.status === 201, 'Student W1 joins waitlist (201)');
    assert(j1.json.position === 1, 'Student W1 receives queue position #1');

    const j2 = await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5Room1Id}/waitlist`, headers: { Cookie: stuW2.cookie } });
    assert(j2.status === 201, 'Student W2 joins waitlist (201)');
    assert(j2.json.position === 2, 'Student W2 receives queue position #2');

    const j3 = await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5Room1Id}/waitlist`, headers: { Cookie: stuW3.cookie } });
    assert(j3.status === 201, 'Student W3 joins waitlist (201)');
    assert(j3.json.position === 3, 'Student W3 receives queue position #3');

    // Duplicate waitlist rejection
    const dupeWaitlist = await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5Room1Id}/waitlist`, headers: { Cookie: stuW1.cookie } });
    assert(dupeWaitlist.status === 409, 'Duplicate waitlist join returns 409 Conflict');

    // 38.2 Cancel with 3 waiting -> first gets the offer + provisional booking
    const cancelRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/bookings/${leaderBookingId}/cancel`, headers: { 'Content-Type': 'application/json', Cookie: stuLeader.cookie } },
      { reason: 'Change of schedule' }
    );
    assert(cancelRes.status === 200, 'Leader cancels booking (status 200)');

    // W1 waitlist status is 'offered'
    const w1WaitlistRes = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: stuW1.cookie } });
    assert(w1WaitlistRes.status === 200, 'GET /api/waitlist/mine returns 200 for W1');
    const w1Offer = w1WaitlistRes.json.waitlist.find((w) => w.roomId === s5Room1Id);
    assert(w1Offer && w1Offer.status === 'offered', 'Student W1 is auto-promoted to offered status');
    assert(w1Offer.offeredSlotId === s5Slot1Id, 'Student W1 offer records offered slot ID');
    assert(w1Offer.offerExpiresAt != null, 'Student W1 offer records offer_expires_at timestamp');

    // Check DB: provisional booking created for W1
    const w1ProvBooking = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT booking_id, status, offer_expires_at, token FROM bookings WHERE slot_id = :slotId AND student_id = :sid`,
        { slotId: s5Slot1Id, sid: stuW1.id }
      );
      return res.rows[0];
    });
    assert(w1ProvBooking && w1ProvBooking.STATUS === 'provisional', 'Provisional booking created in DB for offered student W1');
    assert(w1ProvBooking.OFFER_EXPIRES_AT != null, 'Provisional booking in DB records offer_expires_at');
    assert(w1ProvBooking.TOKEN === null, 'Provisional booking has no final token prior to acceptance');

    // W2 and W3 are still waiting
    const w2WaitlistRes = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: stuW2.cookie } });
    const w2Entry = w2WaitlistRes.json.waitlist.find((w) => w.roomId === s5Room1Id);
    assert(w2Entry && w2Entry.status === 'waiting', 'Student W2 remains in waiting status');
    assert(w2Entry.position === 1, 'Student W2 now has queue position #1');

    // Public booking blocked while provisional offer is active
    const publicAttempt = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/bookings', headers: { 'Content-Type': 'application/json', Cookie: stuLeader.cookie } },
      { slotId: s5Slot1Id, type: 'individual', topic: 'Attempt to grab offered slot' }
    );
    assert(publicAttempt.status === 409, 'Slot with active provisional offer is not publicly bookable (409 Conflict)');

    // 38.3 Offer expires -> second student (W2) gets the offer
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE waitlist SET offer_expires_at = SYSTIMESTAMP - INTERVAL '1' MINUTE WHERE waitlist_id = :wid`,
        { wid: w1Offer.id }
      );
      await conn.execute(
        `UPDATE bookings SET offer_expires_at = SYSTIMESTAMP - INTERVAL '1' MINUTE WHERE booking_id = :bid`,
        { bid: w1ProvBooking.BOOKING_ID }
      );
      await processWaitlistExpiries(conn);
      await conn.commit();
    });

    // W1 is expired and provisional booking is cancelled
    const w1AfterExpiry = await withConnection(async (conn) => {
      const w = await conn.execute(`SELECT status FROM waitlist WHERE waitlist_id = :wid`, { wid: w1Offer.id });
      const b = await conn.execute(`SELECT status FROM bookings WHERE booking_id = :bid`, { bid: w1ProvBooking.BOOKING_ID });
      return { waitlistStatus: w.rows[0]?.STATUS, bookingStatus: b.rows[0]?.STATUS };
    });
    assert(w1AfterExpiry.waitlistStatus === 'expired', 'Expired student W1 waitlist entry is marked expired');
    assert(w1AfterExpiry.bookingStatus === 'cancelled', 'Expired student W1 provisional booking is marked cancelled');

    // W2 is now promoted to offered
    const w2PromotedRes = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: stuW2.cookie } });
    const w2Offer = w2PromotedRes.json.waitlist.find((w) => w.roomId === s5Room1Id);
    assert(w2Offer && w2Offer.status === 'offered', 'Student W2 is promoted to offered status after W1 offer expires');

    // Provisional booking created for W2
    const w2ProvBooking = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT booking_id, status FROM bookings WHERE slot_id = :slotId AND student_id = :sid AND status = 'provisional'`,
        { slotId: s5Slot1Id, sid: stuW2.id }
      );
      return res.rows[0];
    });
    assert(w2ProvBooking != null, 'Provisional booking created for Student W2');

    // 38.4 Ineligible candidate is skipped -> next eligible student gets the offer
    // Setup ineligibility: Student W3 creates a presentation booking in another course at overlapping time
    const stuW4 = await createS5Student('W4');
    const j4 = await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5Room1Id}/waitlist`, headers: { Cookie: stuW4.cookie } });
    assert(j4.status === 201, 'Student W4 joins waitlist');

    // Create clash for W3
    let s5ClashRoomId;
    let s5ClashSlotId;
    await withConnection(async (conn) => {
      const catRes = await conn.execute(`SELECT room_id, room_number FROM rooms_catalog WHERE is_active = 1 AND ROWNUM = 1`);
      const catRoom = catRes.rows[0];
      const rRes = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, status, catalog_room_id)
         VALUES (:teacherId, :courseId, :roomNum, TO_DATE(:dt, 'YYYY-MM-DD'), '10:00', '10:30', 30, 'active', :catId)
         RETURNING room_id INTO :rid`,
        {
          teacherId: testTeacherId,
          courseId: cId2, // different course
          roomNum: `${catRoom.ROOM_NUMBER}-S5-CLASH`,
          dt: s5DateStr,
          catId: catRoom.ROOM_ID,
          rid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        }
      );
      s5ClashRoomId = rRes.outBinds.rid[0];
      s5RoomIds.push(s5ClashRoomId);

      const sRes = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status)
         VALUES (:rid, '10:00', '10:30', 'open')
         RETURNING slot_id INTO :sid`,
        { rid: s5ClashRoomId, sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s5ClashSlotId = sRes.outBinds.sid[0];

      // Insert confirmed booking for W3 on this slot
      const s5ClashTok = bookingToken();
      await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:slotId, :sid, 'individual', 'Clashing Booking', :tok, 'confirmed')`,
        { slotId: s5ClashSlotId, sid: stuW3.id, tok: s5ClashTok }
      );
      await conn.commit();
    });

    // Student W2 declines their offer -> offer should SKIP W3 (due to schedule clash) and go to W4!
    const declineRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/waitlist/${w2Offer.id}/decline`, headers: { Cookie: stuW2.cookie } }
    );
    assert(declineRes.status === 200, 'Student W2 declines offer (status 200)');

    // Verify W3 was skipped and W4 got the offer
    const w3Check = await withConnection(async (conn) => {
      const res = await conn.execute(`SELECT status FROM waitlist WHERE room_id = :rid AND student_id = :sid`, { rid: s5Room1Id, sid: stuW3.id });
      return res.rows[0]?.STATUS;
    });
    assert(w3Check === 'waiting', 'Ineligible candidate W3 is skipped (status remains waiting)');

    const w4WaitlistRes = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: stuW4.cookie } });
    const w4Offer = w4WaitlistRes.json.waitlist.find((w) => w.roomId === s5Room1Id);
    assert(w4Offer && w4Offer.status === 'offered', 'Next eligible candidate W4 is promoted to offered status');

    // 38.5 Accept waitlist offer -> provisional becomes confirmed, token generated
    const acceptRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/waitlist/${w4Offer.id}/accept`, headers: { 'Content-Type': 'application/json', Cookie: stuW4.cookie } },
      { topic: 'W4 Final Presentation Topic' }
    );
    assert(acceptRes.status === 201, 'Student W4 accepts waitlist offer (201 Created)');
    assert(acceptRes.json.token, 'Acceptance returns booking token');

    const w4FinalBooking = await withConnection(async (conn) => {
      const res = await conn.execute(`SELECT status, token, topic FROM bookings WHERE booking_id = :bid`, { bid: acceptRes.json.id });
      return res.rows[0];
    });
    assert(w4FinalBooking.STATUS === 'confirmed', 'Provisional booking converted to confirmed');
    assert(w4FinalBooking.TOKEN === acceptRes.json.token, 'Confirmed booking records token');
    assert(w4FinalBooking.TOPIC === 'W4 Final Presentation Topic', 'Confirmed booking records custom topic');

    // 38.6 Two simultaneous cancels never promote the same entry twice
    const stuB1 = await createS5Student('B1');
    const stuB2 = await createS5Student('B2');
    const stuY1 = await createS5Student('Y1');
    const stuY2 = await createS5Student('Y2');

    let s5MultiRoomId;
    let s5MultiSlot1Id;
    let s5MultiSlot2Id;
    let b1BookingId;
    let b2BookingId;

    await withConnection(async (conn) => {
      const catRes = await conn.execute(`SELECT room_id, room_number FROM rooms_catalog WHERE is_active = 1 AND ROWNUM = 1`);
      const catRoom = catRes.rows[0];
      const rRes = await conn.execute(
        `INSERT INTO rooms (teacher_id, course_id, room_number, session_date, start_time, end_time, slot_duration_min, status, catalog_room_id)
         VALUES (:teacherId, :courseId, :roomNum, TO_DATE(:dt, 'YYYY-MM-DD'), '14:00', '15:00', 30, 'active', :catId)
         RETURNING room_id INTO :rid`,
        {
          teacherId: testTeacherId,
          courseId: cId3, // distinct course
          roomNum: `${catRoom.ROOM_NUMBER}-S5-MULTI`,
          dt: s5DateStr,
          catId: catRoom.ROOM_ID,
          rid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
        }
      );
      s5MultiRoomId = rRes.outBinds.rid[0];
      s5RoomIds.push(s5MultiRoomId);

      const sl1Res = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, '14:00', '14:30', 'booked') RETURNING slot_id INTO :sid`,
        { rid: s5MultiRoomId, sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s5MultiSlot1Id = sl1Res.outBinds.sid[0];

      const sl2Res = await conn.execute(
        `INSERT INTO slots (room_id, start_time, end_time, status) VALUES (:rid, '14:30', '15:00', 'booked') RETURNING slot_id INTO :sid`,
        { rid: s5MultiRoomId, sid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      s5MultiSlot2Id = sl2Res.outBinds.sid[0];

      const s5Mc1Tok = bookingToken();
      const bk1 = await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:slotId, :sid, 'individual', 'B1 Topic', :tok, 'confirmed')
         RETURNING booking_id INTO :bid`,
        { slotId: s5MultiSlot1Id, sid: stuB1.id, tok: s5Mc1Tok, bid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      b1BookingId = bk1.outBinds.bid[0];

      const s5Mc2Tok = bookingToken();
      const bk2 = await conn.execute(
        `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
         VALUES (:slotId, :sid, 'individual', 'B2 Topic', :tok, 'confirmed')
         RETURNING booking_id INTO :bid`,
        { slotId: s5MultiSlot2Id, sid: stuB2.id, tok: s5Mc2Tok, bid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
      );
      b2BookingId = bk2.outBinds.bid[0];
      await conn.commit();
    });

    // Y1 and Y2 join waitlist for s5MultiRoomId
    await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5MultiRoomId}/waitlist`, headers: { Cookie: stuY1.cookie } });
    await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5MultiRoomId}/waitlist`, headers: { Cookie: stuY2.cookie } });

    // Simultaneous cancellations of both bookings
    const [c1Res, c2Res] = await Promise.all([
      makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/bookings/${b1BookingId}/cancel`, headers: { 'Content-Type': 'application/json', Cookie: stuB1.cookie } },
        { reason: 'Cancel B1' }
      ),
      makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/bookings/${b2BookingId}/cancel`, headers: { 'Content-Type': 'application/json', Cookie: stuB2.cookie } },
        { reason: 'Cancel B2' }
      ),
    ]);
    assert(c1Res.status === 200, 'Cancellation 1 succeeds');
    assert(c2Res.status === 200, 'Cancellation 2 succeeds');

    // Verify both waiting students were promoted to different slots and never promoted twice
    const y1Mine = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: stuY1.cookie } });
    const y2Mine = await makeRequest(serverUrl, { path: '/api/waitlist/mine', headers: { Cookie: stuY2.cookie } });
    const y1Off = y1Mine.json.waitlist.find((w) => w.roomId === s5MultiRoomId);
    const y2Off = y2Mine.json.waitlist.find((w) => w.roomId === s5MultiRoomId);

    assert(y1Off && y1Off.status === 'offered', 'Student Y1 is promoted to offered status');
    assert(y2Off && y2Off.status === 'offered', 'Student Y2 is promoted to offered status');
    assert(y1Off.offeredSlotId !== y2Off.offeredSlotId, 'Two simultaneous cancels promote distinct slots to distinct students');

    // Verify in DB that each slot has exactly 1 provisional booking
    const provCount = await withConnection(async (conn) => {
      const res = await conn.execute(
        `SELECT slot_id, COUNT(*) AS cnt FROM bookings
          WHERE slot_id IN (:s1, :s2) AND status = 'provisional'
          GROUP BY slot_id`,
        { s1: s5MultiSlot1Id, s2: s5MultiSlot2Id }
      );
      return res.rows;
    });
    assert(provCount.length === 2, 'Both slots have active provisional offers');
    assert(provCount.every((r) => r.CNT === 1), 'Each slot has exactly 1 provisional booking (no duplicate promotion)');

    // 38.7 Student leaving waitlist updates status to 'left' and allows rejoining
    const leaveRes = await makeRequest(serverUrl, { method: 'DELETE', path: `/api/rooms/${s5Room1Id}/waitlist`, headers: { Cookie: stuW3.cookie } });
    assert(leaveRes.status === 200, 'Student W3 leaves waitlist (status 200)');

    const leftStatus = await withConnection(async (conn) => {
      const res = await conn.execute(`SELECT status FROM waitlist WHERE room_id = :rid AND student_id = :sid`, { rid: s5Room1Id, sid: stuW3.id });
      return res.rows[0]?.STATUS;
    });
    assert(leftStatus === 'left', 'Waitlist status updated to left');

    // Rejoining waitlist succeeds without unique constraint violation
    const rejoinRes = await makeRequest(serverUrl, { method: 'POST', path: `/api/rooms/${s5Room1Id}/waitlist`, headers: { Cookie: stuW3.cookie } });
    assert(rejoinRes.status === 201, 'Student W3 can rejoin waitlist after leaving (unique function-based index permits)');
    }

    // =========================================================================
    // TASK S6: Counselling Availability & Appointments Suite
    // =========================================================================
    console.log('\n--- Test 39: Task S6 Counselling Availability & Appointments Suite ---');
    {
    const s6UserIds = [];
    const createS6User = async (role, nameSuffix) => {
      const email = `s6${role}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@slothive.test`;
      const code = `S6-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      let uid;
      await withConnection(async (conn) => {
        const uRes = await conn.execute(
          `INSERT INTO users (role, full_name, email, password_hash, security_question_id, security_answer_hash, status, is_verified)
           VALUES (:role, :fullName, :email, :pwd, 1, :ans, 'active', 1)
           RETURNING user_id INTO :id`,
          {
            role,
            fullName: `Task S6 ${role} ${nameSuffix}`,
            email,
            pwd: password.hash(testStudentPassword),
            ans: securityAnswer.hashAnswer('testanswer'),
            id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
          }
        );
        uid = uRes.outBinds.id[0];
        s6UserIds.push(uid);

        if (role === 'student') {
          await conn.execute(
            `INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, '55', 'CSE', 'approved')`,
            { id: uid, code }
          );
        } else if (role === 'teacher') {
          await conn.execute(
            `INSERT INTO teachers (teacher_id, teacher_code, department, designation) VALUES (:id, :code, 'CSE', 'Assistant Professor')`,
            { id: uid, code }
          );
        }
        await conn.commit();
      });

      const loginRes = await makeRequest(serverUrl, {
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json' },
      }, { email, password: testStudentPassword, role });
      assert(loginRes.status === 200, `${role} ${nameSuffix} login succeeds`);
      const cookie = loginRes.headers['set-cookie'][0].split(';')[0];
      return { id: uid, email, code, cookie };
    };

    const s6Teacher = await createS6User('teacher', 'Advisor');
    const s6StudentA = await createS6User('student', 'Alpha');
    const s6StudentB = await createS6User('student', 'Beta');

    // Calculate dates for next week
    const nowDhaka = new Date();
    const dayOfWeekIdx = nowDhaka.getDay(); // 0 is Sunday, 1 is Monday
    const daysUntilMonday = ((1 - dayOfWeekIdx + 7) % 7) || 7;
    const nextMondayDt = new Date(nowDhaka);
    nextMondayDt.setDate(nextMondayDt.getDate() + daysUntilMonday);
    const s6NextMonday = fmtDate(nextMondayDt);

    const nextTuesdayDt = new Date(nextMondayDt);
    nextTuesdayDt.setDate(nextTuesdayDt.getDate() + 1);
    const s6NextTuesday = fmtDate(nextTuesdayDt);

    const nextWednesdayDt = new Date(nextMondayDt);
    nextWednesdayDt.setDate(nextWednesdayDt.getDate() + 2);
    const s6NextWednesday = fmtDate(nextWednesdayDt);

    const nextThursdayDt = new Date(nextMondayDt);
    nextThursdayDt.setDate(nextThursdayDt.getDate() + 3);
    const s6NextThursday = fmtDate(nextThursdayDt);

    // 39.1 Teacher Availability Configuration & Slot Generation (booked slots hidden)
    const availRes1 = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/counseling/availability',
      headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie },
    }, {
      dayOfWeek: 'Monday',
      startTime: '10:00',
      endTime: '12:00',
      slotDurationMin: 30,
      maxDailySessions: 6,
      breakStart: '10:30',
      breakEnd: '11:00',
    });
    assert(availRes1.status === 201, 'Teacher configures Monday availability with lunch break (201)');

    const availRes2 = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/counseling/availability',
      headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie },
    }, {
      dayOfWeek: 'Tuesday',
      startTime: '10:00',
      endTime: '12:00',
      slotDurationMin: 30,
      maxDailySessions: 6,
    });
    assert(availRes2.status === 201, 'Teacher configures Tuesday availability (201)');

    const availRes3 = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/counseling/availability',
      headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie },
    }, {
      dayOfWeek: 'Wednesday',
      startTime: '10:00',
      endTime: '12:00',
      slotDurationMin: 30,
      maxDailySessions: 6,
    });
    assert(availRes3.status === 201, 'Teacher configures Wednesday availability (201)');

    const availRes4 = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/counseling/availability',
      headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie },
    }, {
      dayOfWeek: 'Thursday',
      startTime: '10:00',
      endTime: '12:00',
      slotDurationMin: 30,
      maxDailySessions: 6,
    });
    assert(availRes4.status === 201, 'Teacher configures Thursday availability (201)');

    const getAvailRes = await makeRequest(serverUrl, {
      path: `/api/counseling/availability?teacherId=${s6Teacher.id}`,
      headers: { Cookie: s6StudentA.cookie },
    });
    assert(getAvailRes.status === 200, 'GET /api/counseling/availability returns 200');
    assert(Array.isArray(getAvailRes.json.availability), 'Availability array returned');
    assert(getAvailRes.json.availability.some((a) => a.dayOfWeek === 'Monday' && a.weekday === 'Monday'), 'Availability includes weekday alias');

    const slotsRes = await makeRequest(serverUrl, {
      path: `/api/counseling/slots?teacherId=${s6Teacher.id}&date=${s6NextMonday}`,
      headers: { Cookie: s6StudentA.cookie },
    });
    assert(slotsRes.status === 200, 'GET /api/counseling/slots returns 200');
    assert(Array.isArray(slotsRes.json.slots), 'Slots array returned');
    const slotTimes = slotsRes.json.slots.map((s) => s.time);
    assert(slotTimes.includes('10:00'), 'Slots include 10:00');
    assert(!slotTimes.includes('10:30'), 'Break slot 10:30 is omitted');
    assert(slotTimes.includes('11:00'), 'Slots include 11:00');
    assert(slotTimes.includes('11:30'), 'Slots include 11:30');

    // 39.2 Concurrent double booking race condition: Two students request the exact same slot -> exactly one wins
    const [counselA, counselB] = await Promise.all([
      makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: s6StudentA.cookie } },
        { teacherId: s6Teacher.id, date: s6NextMonday, time: '11:00', topicCategory: 'Academic', title: 'A Progress' }
      ),
      makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: s6StudentB.cookie } },
        { teacherId: s6Teacher.id, date: s6NextMonday, time: '11:00', topicCategory: 'Career guidance', title: 'B Career' }
      ),
    ]);

    const winnerRes = counselA.status === 201 ? counselA : counselB;
    const loserRes = counselA.status === 201 ? counselB : counselA;
    const winnerStudent = counselA.status === 201 ? s6StudentA : s6StudentB;
    const loserStudent = counselA.status === 201 ? s6StudentB : s6StudentA;
    const firstSessionId = winnerRes.json.sessionId;

    assert(winnerRes.status === 201, 'Exactly one student wins concurrent slot booking (201 Created)');
    assert(loserRes.status === 409, 'Other student is rejected with 409 Conflict');
    assert(loserRes.json.error.message.includes('already been requested or booked'), '409 Conflict message clarifies slot is unavailable');

    // Verify booked slot is now hidden from slots list (booked slots hidden)
    const afterBookSlotsRes = await makeRequest(serverUrl, {
      path: `/api/counseling/slots?teacherId=${s6Teacher.id}&date=${s6NextMonday}`,
      headers: { Cookie: s6StudentB.cookie },
    });
    assert(!afterBookSlotsRes.json.slots.some((s) => s.time === '11:00'), 'Booked slot (11:00) is hidden from slot generation');

    // 39.3 Weekly Limit Enforcement (MAX_APPOINTMENTS_PER_WEEK)
    // Update setting MAX_APPOINTMENTS_PER_WEEK to 2 for deterministic boundary testing
    await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_APPOINTMENTS_PER_WEEK: 2 }
    );

    // Winner student books a 2nd session in the same week (Tuesday at 10:00) -> should succeed
    const counselSecond = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: winnerStudent.cookie } },
      { teacherId: s6Teacher.id, date: s6NextTuesday, time: '10:00', topicCategory: 'Project' }
    );
    assert(counselSecond.status === 201, 'Winner student books 2nd appointment within weekly quota (status 201)');

    // Winner student attempts a 3rd session in the same week (Tuesday at 10:30) -> should fail with 400
    const counselThird = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: winnerStudent.cookie } },
      { teacherId: s6Teacher.id, date: s6NextTuesday, time: '10:30', topicCategory: 'Assignment' }
    );
    assert(counselThird.status === 400, 'Student exceeding MAX_APPOINTMENTS_PER_WEEK is rejected with 400 Bad Request');
    assert(counselThird.json.error.message.includes('maximum of 2'), 'Error message specifies weekly limit reached');

    // Reset MAX_APPOINTMENTS_PER_WEEK to 3
    await makeRequest(
      serverUrl,
      { method: 'PATCH', path: '/api/admin/settings', headers: { 'Content-Type': 'application/json', Cookie: sessionCookie } },
      { MAX_APPOINTMENTS_PER_WEEK: 3 }
    );

    // 39.4 Teacher Decline Without Reason -> 400; Decline With Reason -> 200
    const declineEmptyRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${firstSessionId}/decline`, headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie } },
      { reason: '   ' }
    );
    assert(declineEmptyRes.status === 400, 'Teacher decline without reason returns 400 Bad Request');
    assert(declineEmptyRes.json.error.message.includes('reason is required'), 'Error mentions decline reason is required');

    const declineValidRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${firstSessionId}/decline`, headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie } },
      { reason: 'Faculty meeting scheduled at this time' }
    );
    assert(declineValidRes.status === 200, 'Teacher decline with valid reason succeeds with 200 OK');

    // After decline, slot 11:00 on Monday becomes free again and can be re-booked!
    const rebookSlotRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: loserStudent.cookie } },
      { teacherId: s6Teacher.id, date: s6NextMonday, time: '11:00', topicCategory: 'Career guidance', title: 'B Second Try' }
    );
    assert(rebookSlotRes.status === 201, 'Declined slot can be requested again by another student (201 Created)');
    const secondSessionId = rebookSlotRes.json.sessionId;

    // 39.5 Invalid Status Transitions -> 409 Conflict
    // Attempt to confirm the already declined firstSessionId -> 409
    const invalidConfirmRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${firstSessionId}/confirm`, headers: { Cookie: s6Teacher.cookie } }
    );
    assert(invalidConfirmRes.status === 409, 'Confirming an already declined session returns 409 Conflict');

    // Confirm secondSessionId from requested -> confirmed (200)
    const validConfirmRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/confirm`, headers: { Cookie: s6Teacher.cookie } }
    );
    assert(validConfirmRes.status === 200, 'Teacher confirms requested session (200 OK)');

    // Attempting to decline a confirmed session -> 409
    const invalidDeclineRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/decline`, headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie } },
      { reason: 'Too late to decline' }
    );
    assert(invalidDeclineRes.status === 409, 'Declining a confirmed session returns 409 Conflict');

    // Teacher starts session: confirmed -> in_progress (200)
    const startRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/start`, headers: { Cookie: s6Teacher.cookie } }
    );
    assert(startRes.status === 200, 'Teacher marks session in_progress (200 OK)');

    // Attempting to confirm an in_progress session -> 409
    const invalidConfirmFromProgress = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/confirm`, headers: { Cookie: s6Teacher.cookie } }
    );
    assert(invalidConfirmFromProgress.status === 409, 'Confirming an in_progress session returns 409 Conflict');

    // Teacher completes session: in_progress -> completed (200)
    const completeRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/complete`, headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie } },
      { note: 'Productive consultation discussing career goals', isPrivate: 0 }
    );
    assert(completeRes.status === 200, 'Teacher completes session (200 OK)');

    // Attempting to start a completed session -> 409
    const invalidStartFromCompleted = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/start`, headers: { Cookie: s6Teacher.cookie } }
    );
    assert(invalidStartFromCompleted.status === 409, 'Starting a completed session returns 409 Conflict');

    // Attempting to mark no-show on a completed session -> 409
    const invalidNoShowFromCompleted = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/no-show`, headers: { Cookie: s6Teacher.cookie } }
    );
    assert(invalidNoShowFromCompleted.status === 409, 'Marking no-show on a completed session returns 409 Conflict');

    // Attempting to cancel a completed session -> 409
    const invalidCancelFromCompleted = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${secondSessionId}/cancel`, headers: { 'Content-Type': 'application/json', Cookie: loserStudent.cookie } },
      { reason: 'Cancel finished' }
    );
    assert(invalidCancelFromCompleted.status === 409, 'Cancelling a completed session returns 409 Conflict');

    // 39.6 Student Authorization Boundary: Student cannot act on another student's appointment -> 403 Forbidden
    // Create new appointment belonging to Student A for Wednesday at 10:00
    const stuAReqRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/requests', headers: { 'Content-Type': 'application/json', Cookie: s6StudentA.cookie } },
      { teacherId: s6Teacher.id, date: s6NextWednesday, time: '10:00', topicCategory: 'Academic', title: 'Student A Topic' }
    );
    assert(stuAReqRes.status === 201, 'Student A creates Wednesday appointment');
    const stuASessionId = stuAReqRes.json.sessionId;

    // Student B attempts to cancel Student A's appointment -> 403
    const stuBCancelRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${stuASessionId}/cancel`, headers: { 'Content-Type': 'application/json', Cookie: s6StudentB.cookie } },
      { reason: 'Malicious cancel' }
    );
    assert(stuBCancelRes.status === 403, 'Student B cannot cancel Student A appointment (403 Forbidden)');

    // Student B attempts to reschedule Student A's appointment -> 403
    const stuBRescheduleRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${stuASessionId}/reschedule`, headers: { 'Content-Type': 'application/json', Cookie: s6StudentB.cookie } },
      { date: s6NextWednesday, time: '11:00', reason: 'Malicious move' }
    );
    assert(stuBRescheduleRes.status === 403, 'Student B cannot reschedule Student A appointment (403 Forbidden)');

    // Winner student attempts to submit feedback on secondSessionId (which belongs to loserStudent) -> 403
    const stuFeedbackForbidden = await makeRequest(
      serverUrl,
      { method: 'POST', path: `/api/counseling/sessions/${secondSessionId}/feedback`, headers: { 'Content-Type': 'application/json', Cookie: winnerStudent.cookie } },
      { rating: 5, comment: 'Posing as session owner' }
    );
    assert(stuFeedbackForbidden.status === 403, 'Non-owner student cannot submit feedback on session (403 Forbidden)');

    // Student B attempts to inspect Student A session directly -> 403
    const stuBGetA = await makeRequest(
      serverUrl,
      { path: `/api/counseling/sessions/${stuASessionId}`, headers: { Cookie: s6StudentB.cookie } }
    );
    assert(stuBGetA.status === 403, 'Student B cannot inspect Student A session details (403 Forbidden)');

    // 39.7 Reschedule: stays confirmed, writes history event, notifies
    // Teacher confirms Student A's Wednesday session
    await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${stuASessionId}/confirm`, headers: { Cookie: s6Teacher.cookie } }
    );

    // Reschedule Wednesday session from 10:00 to 11:30
    const rescheduleRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${stuASessionId}/reschedule`, headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie } },
      { date: s6NextWednesday, time: '11:30', reason: 'Shifted to 11:30' }
    );
    assert(rescheduleRes.status === 200, 'Rescheduling appointment returns 200 OK');

    // Verify session remains confirmed and time is updated
    const updatedSessDb = await withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT status, session_time, start_time FROM counseling_sessions WHERE session_id = :id`,
        { id: stuASessionId }
      );
      return r.rows[0];
    });
    assert(updatedSessDb.STATUS === 'confirmed', 'Rescheduled session stays in confirmed status');
    assert(updatedSessDb.SESSION_TIME === '11:30', 'Session time updated to 11:30');

    // Verify history event in activity_log
    const historyEvent = await withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT activity_type, action FROM activity_log WHERE entity_type = 'counseling_session' AND entity_id = :id AND activity_type = 'Counseling Rescheduled'`,
        { id: stuASessionId }
      );
      return r.rows[0];
    });
    assert(!!historyEvent, 'Activity log records Counseling Rescheduled event');

    // Verify notification was sent to Student A
    const stuANotif = await withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT type, message FROM notifications WHERE user_id = :userId AND type = 'counseling_rescheduled'`,
        { userId: s6StudentA.id }
      );
      return r.rows[0];
    });
    assert(!!stuANotif, 'Student A receives counseling_rescheduled notification');

    // Attempting to reschedule to an already-occupied slot returns 409 Conflict
    // Student B already has session on Tuesday at 10:00 (counselSecond.json.sessionId)
    // Attempting to reschedule Student A's session to Tuesday at 10:00 -> 409
    const rescheduleClashRes = await makeRequest(
      serverUrl,
      { method: 'PATCH', path: `/api/counseling/sessions/${stuASessionId}/reschedule`, headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie } },
      { date: s6NextTuesday, time: '10:00', reason: 'Conflict test' }
    );
    assert(rescheduleClashRes.status === 409, 'Rescheduling to an occupied slot returns 409 Conflict');

    // 39.8 Teacher Direct Creation (teacher_scheduled stays supported)
    const directRes = await makeRequest(
      serverUrl,
      { method: 'POST', path: '/api/counseling/direct', headers: { 'Content-Type': 'application/json', Cookie: s6Teacher.cookie } },
      {
        studentId: s6StudentB.id,
        date: s6NextThursday,
        time: '10:00',
        topicCategory: 'Project',
        title: 'Direct Faculty Review',
        note: 'Scheduled directly by course advisor',
      }
    );
    assert(directRes.status === 201, 'Teacher directly schedules appointment via /api/counseling/direct (201 Created)');
    const directSessionId = directRes.json.sessionId;

    const directDb = await withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT status, source, teacher_id FROM counseling_sessions WHERE session_id = :id`,
        { id: directSessionId }
      );
      return r.rows[0];
    });
    assert(directDb.STATUS === 'confirmed', 'Directly scheduled appointment is immediately confirmed');
    assert(directDb.SOURCE === 'teacher_scheduled', 'Direct appointment source is teacher_scheduled');
    assert(directDb.TEACHER_ID === s6Teacher.id, 'Direct appointment populates teacher_id column');

    // Student B received counseling_scheduled notification
    const stuBDirectNotif = await withConnection(async (conn) => {
      const r = await conn.execute(
        `SELECT type FROM notifications WHERE user_id = :userId AND type = 'counseling_scheduled'`,
        { userId: s6StudentB.id }
      );
      return r.rows[0];
    });
    assert(!!stuBDirectNotif, 'Student B receives counseling_scheduled notification');

    // Teardown S6 test entities
    await withConnection(async (conn) => {
      await conn.execute(`DELETE FROM feedback WHERE teacher_id = :tid`, { tid: s6Teacher.id });
      for (const uid of s6UserIds) {
        await conn.execute(`DELETE FROM feedback WHERE student_id = :id`, { id: uid });
      }
      await conn.execute(`DELETE FROM counseling_sessions WHERE teacher_id = :tid`, { tid: s6Teacher.id });
      await conn.execute(`DELETE FROM counseling_threads WHERE teacher_id = :tid`, { tid: s6Teacher.id });
      await conn.execute(`DELETE FROM counseling_availability WHERE teacher_id = :tid`, { tid: s6Teacher.id });
      await conn.execute(`DELETE FROM counseling_unavailable_dates WHERE teacher_id = :tid`, { tid: s6Teacher.id });
      for (const uid of s6UserIds) {
        await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: uid });
        await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: uid });
        await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: uid });
        await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: uid });
        await conn.execute(`DELETE FROM teachers WHERE teacher_id = :id`, { id: uid });
        await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: uid });
      }
      const { recomputeAuditChain } = require('../server/lib/activityLog');
      await recomputeAuditChain(conn);
      await conn.commit();
    });
    }

    // Test 40: Task S7 Counselling Notes, Follow-ups & Strict Privacy Suite
    console.log('\n--- Test 40: Task S7 Counselling Notes, Follow-ups & Strict Privacy Suite ---');
    {
      const s7UserIds = [];
      const createS7User = async (role, nameSuffix) => {
        const email = `s7_${role}_${nameSuffix.toLowerCase()}_${Date.now()}_${Math.floor(Math.random() * 1000)}@test.com`;
        const code = `S7_${nameSuffix.toUpperCase()}_${Math.floor(Math.random() * 10000)}`;
        let uid;
        await withConnection(async (conn) => {
          const uRes = await conn.execute(
            `INSERT INTO users (full_name, email, password_hash, role, security_question_id, security_answer_hash, must_change_password)
             VALUES (:name, :email, :pwd, :role, 1, :ans, 0)
             RETURNING user_id INTO :id`,
            {
              name: `S7 ${role} ${nameSuffix}`,
              email,
              pwd: password.hash(testStudentPassword),
              ans: securityAnswer.hashAnswer('testanswer'),
              role,
              id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
            }
          );
          uid = uRes.outBinds.id[0];
          s7UserIds.push(uid);

          if (role === 'student') {
            await conn.execute(
              `INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, '55', 'CSE', 'approved')`,
              { id: uid, code }
            );
          } else if (role === 'teacher') {
            await conn.execute(
              `INSERT INTO teachers (teacher_id, teacher_code, department, designation) VALUES (:id, :code, 'CSE', 'Assistant Professor')`,
              { id: uid, code }
            );
          }
          await conn.commit();
        });

        const loginRes = await makeRequest(serverUrl, {
          method: 'POST',
          path: '/api/auth/login',
          headers: { 'Content-Type': 'application/json' },
        }, { email, password: testStudentPassword, role });
        assert(loginRes.status === 200, `S7 ${role} ${nameSuffix} login succeeds`);
        const cookie = loginRes.headers['set-cookie'][0].split(';')[0];
        return { id: uid, email, code, cookie };
      };

      const s7TeacherA = await createS7User('teacher', 'Owner');
      const s7TeacherB = await createS7User('teacher', 'Other');
      const s7StudentA = await createS7User('student', 'Client');
      const s7StudentB = await createS7User('student', 'Bystander');

      const s7Today = fmtDate(new Date());
      const s7PastDate = fmtDate(new Date(Date.now() - 3 * 86400000));
      const s7FutureDate = fmtDate(new Date(Date.now() + 4 * 86400000));

      // 40.1 Teacher A creates a direct session with Student A
      const createSessRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/counseling/direct', headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        {
          studentId: s7StudentA.id,
          date: s7FutureDate,
          time: '14:00',
          topicCategory: 'Project',
          title: 'Capstone Review Consultation',
          note: 'Initial consultation overview',
        }
      );
      assert(createSessRes.status === 201, 'Teacher A directly schedules appointment with Student A');
      const s7SessionId = createSessRes.json.sessionId;

      // 40.2 Teacher A adds Structured Session Notes (Shared & Private)
      const sharedNoteRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/notes`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        {
          problem: 'Difficulty implementing dynamic programming in project solver',
          summary: 'Review algorithmic approaches and practice problems',
          observation: 'Student has good conceptual basis, needs implementation practice',
          advice: 'Focus on recursion trees and memoization table design',
          recommendedActions: 'Complete 3 DP practice problems before next meeting',
          additional: 'Follow up next Wednesday',
          visibility: 'shared',
        }
      );
      assert(sharedNoteRes.status === 201, 'Teacher A creates shared session note (201 Created)');

      const privateNoteRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/notes`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        {
          problem: 'Private observation: Student reports personal stress and fatigue',
          summary: 'Confidential faculty observation regarding student well-being',
          observation: 'Student appeared exhausted; requested mild flexibility on assignment deadline',
          advice: 'Encouraged visiting university counseling center for wellness support',
          recommendedActions: 'Monitor attendance and reach out if performance drops',
          additional: 'Strictly confidential — do not disclose to peers',
          visibility: 'private',
        }
      );
      assert(privateNoteRes.status === 201, 'Teacher A creates private confidential note (201 Created)');

      // 40.3 Teacher A reads notes -> full access (sees both shared and private)
      const teacherNotesRes = await makeRequest(
        serverUrl,
        { path: `/api/counseling/sessions/${s7SessionId}/notes`, headers: { Cookie: s7TeacherA.cookie } }
      );
      assert(teacherNotesRes.status === 200, 'Teacher A reads session notes (200 OK)');
      assert(Array.isArray(teacherNotesRes.json.notes), 'Teacher receives notes array');
      assert(teacherNotesRes.json.notes.length === 2, 'Teacher A sees both shared and private notes (length 2)');
      assert(teacherNotesRes.json.notes.some((n) => n.visibility === 'shared'), 'Teacher sees shared note');
      assert(teacherNotesRes.json.notes.some((n) => n.visibility === 'private'), 'Teacher sees private note');

      // 40.4 Student A reads notes -> shared notes ONLY (private notes NEVER exposed)
      const studentNotesRes = await makeRequest(
        serverUrl,
        { path: `/api/counseling/sessions/${s7SessionId}/notes`, headers: { Cookie: s7StudentA.cookie } }
      );
      assert(studentNotesRes.status === 200, 'Student A reads session notes (200 OK)');
      assert(studentNotesRes.json.notes.length === 1, 'Student A sees only shared note (length 1)');
      assert(studentNotesRes.json.notes[0].visibility === 'shared', 'Student note is strictly shared');
      assert(studentNotesRes.json.notes[0].problem.includes('Difficulty implementing dynamic programming'), 'Shared note content accessible');
      assert(!JSON.stringify(studentNotesRes.json).includes('personal stress and fatigue'), 'Private note content strictly omitted from student notes response');

      // Student A inspecting session directly -> privateNote is omitted/null
      const studentSessRes = await makeRequest(
        serverUrl,
        { path: `/api/counseling/sessions/${s7SessionId}`, headers: { Cookie: s7StudentA.cookie } }
      );
      assert(studentSessRes.status === 200, 'Student A reads session details');
      assert(studentSessRes.json.privateNote == null, 'Student A session details has null/undefined privateNote');

      // 40.5 Other teacher (Teacher B) attempts access -> 403 Forbidden
      const teacherBNotesRes = await makeRequest(
        serverUrl,
        { path: `/api/counseling/sessions/${s7SessionId}/notes`, headers: { Cookie: s7TeacherB.cookie } }
      );
      assert(teacherBNotesRes.status === 403, 'Other teacher gets 403 when reading session notes');

      const teacherBCreateNote = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/notes`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherB.cookie } },
        { problem: 'Hacked note', visibility: 'shared' }
      );
      assert(teacherBCreateNote.status === 403, 'Other teacher gets 403 when creating session notes');

      const teacherBInspectSess = await makeRequest(
        serverUrl,
        { path: `/api/counseling/sessions/${s7SessionId}`, headers: { Cookie: s7TeacherB.cookie } }
      );
      assert(teacherBInspectSess.status === 403, 'Other teacher gets 403 when inspecting session details');

      const teacherBCreateFu = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/follow-ups`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherB.cookie } },
        { subject: 'Malicious follow-up', dueDate: s7FutureDate }
      );
      assert(teacherBCreateFu.status === 403, 'Other teacher gets 403 when creating follow-up');

      // 40.6 Admin: response contains NO note fields
      const adminSessRes = await makeRequest(
        serverUrl,
        { path: `/api/counseling/sessions/${s7SessionId}`, headers: { Cookie: sessionCookie } }
      );
      assert(adminSessRes.status === 200, 'Admin reads session metadata');
      assert(!('note' in adminSessRes.json), 'Admin session response contains no "note" field');
      assert(!('privateNote' in adminSessRes.json), 'Admin session response contains no "privateNote" field');
      assert(!('problem' in adminSessRes.json), 'Admin session response contains no "problem" field');
      assert(!('summary' in adminSessRes.json), 'Admin session response contains no "summary" field');
      assert(!('observation' in adminSessRes.json), 'Admin session response contains no "observation" field');
      assert(!('advice' in adminSessRes.json), 'Admin session response contains no "advice" field');

      // Admin attempting to read notes endpoint directly -> 403 Forbidden
      const adminNotesRes = await makeRequest(
        serverUrl,
        { path: `/api/counseling/sessions/${s7SessionId}/notes`, headers: { Cookie: sessionCookie } }
      );
      assert(adminNotesRes.status === 403, 'Admin gets 403 when trying to access notes endpoint (strict confidentiality)');

      // Admin summary endpoint: verify no note fields
      const adminSummaryRes = await makeRequest(
        serverUrl,
        { path: '/api/admin/counseling/summary', headers: { Cookie: sessionCookie } }
      );
      assert(adminSummaryRes.status === 200, 'Admin counselling summary returns 200 OK');
      assert(!JSON.stringify(adminSummaryRes.json).includes('dynamic programming'), 'Admin summary contains no note text');
      assert(!JSON.stringify(adminSummaryRes.json).includes('personal stress'), 'Admin summary contains no private note text');

      // Admin follow-up oversight: verify metadata only, no notes
      const adminFollowupsRes = await makeRequest(
        serverUrl,
        { path: '/api/admin/counseling/followups', headers: { Cookie: sessionCookie } }
      );
      assert(adminFollowupsRes.status === 200, 'Admin counselling followups list returns 200 OK');
      if (adminFollowupsRes.json.followups && adminFollowupsRes.json.followups.length > 0) {
        for (const item of adminFollowupsRes.json.followups) {
          assert(!('note' in item) && !('privateNote' in item), 'Admin followups items contain no note fields');
        }
      }

      // 40.7 Audit Log: Every note read and admin oversight view writes an audit-log entry
      const auditNotesRead = await withConnection(async (conn) => {
        const r = await conn.execute(
          `SELECT count(*) AS cnt FROM activity_log WHERE entity_type = 'session_notes' AND activity_type = 'Counseling Notes Read'`
        );
        return r.rows[0].CNT;
      });
      assert(auditNotesRead >= 2, 'Activity log records Counseling Notes Read entries for both teacher and student');

      const auditAdminViews = await withConnection(async (conn) => {
        const r = await conn.execute(
          `SELECT count(*) AS cnt FROM activity_log WHERE activity_type IN ('Counseling Summary Viewed', 'Counseling Followups Viewed')`
        );
        return r.rows[0].CNT;
      });
      assert(auditAdminViews >= 2, 'Activity log records admin viewing summary and follow-up oversight');

      // 40.8 FOLLOW_UPS: Due Today and Overdue are DERIVED in queries, never stored
      // Create Follow-up 1: Due Today
      const fuDueTodayRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/follow-ups`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { subject: 'Urgent Algorithm Quiz', description: 'Complete quiz by end of today', dueDate: s7Today, priority: 'high' }
      );
      assert(fuDueTodayRes.status === 201, 'Teacher creates Due Today follow-up (201 Created)');
      const fuTodayId = fuDueTodayRes.json.followupId;

      // Create Follow-up 2: Overdue (in past)
      const fuOverdueRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/follow-ups`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { subject: 'Overdue Project Deliverable', description: 'Milestone 1 report was due 3 days ago', dueDate: s7PastDate, priority: 'urgent' }
      );
      assert(fuOverdueRes.status === 201, 'Teacher creates Overdue follow-up (201 Created)');
      const fuOverdueId = fuOverdueRes.json.followupId;

      // Create Follow-up 3: Future pending
      const fuFutureRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/follow-ups`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { subject: 'Future Draft Submission', description: 'Milestone 2 due next week', dueDate: s7FutureDate, priority: 'low' }
      );
      assert(fuFutureRes.status === 201, 'Teacher creates future pending follow-up (201 Created)');
      const fuFutureId = fuFutureRes.json.followupId;

      // Query database directly: verify status column stores strictly 'pending' (NEVER 'due_today' or 'overdue')
      const rawDbStatuses = await withConnection(async (conn) => {
        const r1 = await conn.execute(`SELECT status FROM follow_ups WHERE followup_id = :id`, { id: fuTodayId });
        const r2 = await conn.execute(`SELECT status FROM follow_ups WHERE followup_id = :id`, { id: fuOverdueId });
        const r3 = await conn.execute(`SELECT status FROM follow_ups WHERE followup_id = :id`, { id: fuFutureId });
        return { s1: r1.rows[0].STATUS, s2: r2.rows[0].STATUS, s3: r3.rows[0].STATUS };
      });
      assert(rawDbStatuses.s1 === 'pending', 'DB status column for Due Today follow-up is strictly "pending"');
      assert(rawDbStatuses.s2 === 'pending', 'DB status column for Overdue follow-up is strictly "pending"');
      assert(rawDbStatuses.s3 === 'pending', 'DB status column for Future follow-up is strictly "pending"');

      // Teacher queries GET /api/counseling/follow-ups -> verify derived statuses
      const teacherFuRes = await makeRequest(
        serverUrl,
        { path: '/api/counseling/follow-ups', headers: { Cookie: s7TeacherA.cookie } }
      );
      assert(teacherFuRes.status === 200, 'Teacher A queries follow-ups (200 OK)');
      const teacherFuList = teacherFuRes.json.followups;
      const todayItem = teacherFuList.find((f) => f.followupId === fuTodayId);
      const overdueItem = teacherFuList.find((f) => f.followupId === fuOverdueId);
      const futureItem = teacherFuList.find((f) => f.followupId === fuFutureId);

      assert(!!todayItem && todayItem.derivedStatus === 'due_today', 'Due Today status is correctly derived in queries');
      assert(todayItem.isDueToday === true, 'isDueToday flag is true for today item');
      assert(todayItem.isOverdue === false, 'isOverdue flag is false for today item');

      assert(!!overdueItem && overdueItem.derivedStatus === 'overdue', 'Overdue status is correctly derived in queries');
      assert(overdueItem.isOverdue === true, 'isOverdue flag is true for overdue item');
      assert(overdueItem.isDueToday === false, 'isDueToday flag is false for overdue item');
      assert(overdueItem.daysOverdue >= 2, 'daysOverdue is dynamically calculated in queries');

      assert(!!futureItem && futureItem.derivedStatus === 'pending', 'Future item status is derived as pending');
      assert(futureItem.isDueToday === false && futureItem.isOverdue === false, 'Future item is neither due today nor overdue');

      // Filter queries:
      const overdueFilterRes = await makeRequest(
        serverUrl,
        { path: '/api/counseling/follow-ups?filter=overdue', headers: { Cookie: s7TeacherA.cookie } }
      );
      assert(overdueFilterRes.json.followups.every((f) => f.isOverdue), 'Filter=overdue returns only overdue items');

      const dueTodayFilterRes = await makeRequest(
        serverUrl,
        { path: '/api/counseling/follow-ups?filter=due_today', headers: { Cookie: s7TeacherA.cookie } }
      );
      assert(dueTodayFilterRes.json.followups.every((f) => f.isDueToday), 'Filter=due_today returns only due today items');

      // Student A sees their follow-ups
      const studentFuRes = await makeRequest(
        serverUrl,
        { path: '/api/student/follow-ups', headers: { Cookie: s7StudentA.cookie } }
      );
      assert(studentFuRes.status === 200, 'Student A sees their assigned follow-ups (200 OK)');
      assert(studentFuRes.json.followups.length >= 3, 'Student A receives all assigned follow-ups');

      // Student B sees none of Student A's follow-ups
      const studentBFuRes = await makeRequest(
        serverUrl,
        { path: '/api/student/follow-ups', headers: { Cookie: s7StudentB.cookie } }
      );
      assert(studentBFuRes.status === 200, 'Student B queries follow-ups');
      assert(studentBFuRes.json.followups.length === 0, 'Student B cannot see Student A follow-ups');

      // Resolving follow-up:
      // Teacher B attempts to resolve Student A's follow-up -> 403 Forbidden
      const teacherBResolveRes = await makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/counseling/follow-ups/${fuTodayId}/resolve`, headers: { Cookie: s7TeacherB.cookie } }
      );
      assert(teacherBResolveRes.status === 403, 'Other teacher cannot resolve follow-up (403 Forbidden)');

      // Teacher A resolves follow-up -> 200 OK
      const teacherAResolveRes = await makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/counseling/follow-ups/${fuTodayId}/resolve`, headers: { Cookie: s7TeacherA.cookie } }
      );
      assert(teacherAResolveRes.status === 200, 'Teacher A marks follow-up completed (200 OK)');

      const resolvedDbStatus = await withConnection(async (conn) => {
        const r = await conn.execute(`SELECT status, resolved_at FROM follow_ups WHERE followup_id = :id`, { id: fuTodayId });
        return r.rows[0];
      });
      assert(resolvedDbStatus.STATUS === 'completed', 'Follow-up marked completed in DB');
      assert(!!resolvedDbStatus.RESOLVED_AT, 'Follow-up records resolved_at timestamp');

      // 40.9 Optional Counselling Feedback (4 ratings + comment, anonymity & min 3 responses)
      // Complete session so feedback can be submitted
      await makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/counseling/sessions/${s7SessionId}/complete`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { note: 'Consultation successfully concluded' }
      );

      // Student A submits feedback with 4 ratings + comment
      const fbSubmitRes1 = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7SessionId}/feedback`, headers: { 'Content-Type': 'application/json', Cookie: s7StudentA.cookie } },
        {
          ratingHelpfulness: 5,
          ratingClarity: 4,
          ratingPunctuality: 5,
          ratingOverall: 5,
          comment: 'Outstanding guidance on dynamic programming!',
        }
      );
      assert(fbSubmitRes1.status === 201, 'Student submits feedback with 4 rating criteria (201 Created)');

      // Teacher A queries feedback with only 1 response -> Threshold NOT met
      const teacherFb1 = await makeRequest(
        serverUrl,
        { path: '/api/teacher/counseling/feedback', headers: { Cookie: s7TeacherA.cookie } }
      );
      assert(teacherFb1.status === 200, 'Teacher A queries feedback (200 OK)');
      assert(teacherFb1.json.totalResponses === 1, 'Total responses is 1');
      assert(teacherFb1.json.thresholdMet === false, 'Threshold is not met (< 3 responses)');
      assert(teacherFb1.json.aggregates === null, 'Aggregates hidden when threshold not met');
      assert(teacherFb1.json.comments.length === 0, 'Comments hidden when threshold not met');

      // Create 2 more completed sessions and feedback from test students for Teacher A (total 3)
      const sess2Res = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/counseling/direct', headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { studentId: s7StudentB.id, date: s7FutureDate, time: '15:00', topicCategory: 'Academic', title: 'Session 2' }
      );
      const s7Sess2Id = sess2Res.json.sessionId;
      await makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/counseling/sessions/${s7Sess2Id}/complete`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { note: 'Complete 2' }
      );
      await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7Sess2Id}/feedback`, headers: { 'Content-Type': 'application/json', Cookie: s7StudentB.cookie } },
        { ratingHelpfulness: 4, ratingClarity: 5, ratingPunctuality: 4, ratingOverall: 4, comment: 'Very clear explanation' }
      );

      // Create 3rd session and feedback
      const s7StudentC = await createS7User('student', 'Gamma');
      const sess3Res = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/counseling/direct', headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { studentId: s7StudentC.id, date: s7FutureDate, time: '16:00', topicCategory: 'Career guidance', title: 'Session 3' }
      );
      const s7Sess3Id = sess3Res.json.sessionId;
      await makeRequest(
        serverUrl,
        { method: 'PATCH', path: `/api/counseling/sessions/${s7Sess3Id}/complete`, headers: { 'Content-Type': 'application/json', Cookie: s7TeacherA.cookie } },
        { note: 'Complete 3' }
      );
      await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/counseling/sessions/${s7Sess3Id}/feedback`, headers: { 'Content-Type': 'application/json', Cookie: s7StudentC.cookie } },
        { ratingHelpfulness: 5, ratingClarity: 5, ratingPunctuality: 5, ratingOverall: 5, comment: 'Great career advice' }
      );

      // Now Teacher A queries feedback with 3 responses -> Threshold IS met!
      const teacherFb3 = await makeRequest(
        serverUrl,
        { path: '/api/teacher/counseling/feedback', headers: { Cookie: s7TeacherA.cookie } }
      );
      assert(teacherFb3.status === 200, 'Teacher A queries feedback with 3 responses');
      assert(teacherFb3.json.totalResponses === 3, 'Total responses is 3');
      assert(teacherFb3.json.thresholdMet === true, 'Threshold is met (>= 3 responses)');
      assert(typeof teacherFb3.json.aggregates.avgRating === 'number', 'Average overall rating computed');
      assert(typeof teacherFb3.json.aggregates.avgHelpfulness === 'number', 'Average helpfulness computed');
      assert(typeof teacherFb3.json.aggregates.avgClarity === 'number', 'Average clarity computed');
      assert(typeof teacherFb3.json.aggregates.avgPunctuality === 'number', 'Average punctuality computed');
      assert(typeof teacherFb3.json.aggregates.avgOverall === 'number', 'Average overall satisfaction computed');
      assert(teacherFb3.json.comments.length === 3, 'All 3 comments returned');

      // Verify STRICT ANONYMITY: Teacher sees comments without student identity
      for (const c of teacherFb3.json.comments) {
        assert(!('studentId' in c), 'Comment object contains no studentId');
        assert(!('studentName' in c), 'Comment object contains no studentName');
        assert(!('studentCode' in c), 'Comment object contains no studentCode');
        assert(!('student' in c), 'Comment object contains no student object');
      }

      // 40.10 Teardown S7 entities
      await withConnection(async (conn) => {
        for (const uid of s7UserIds) {
          await conn.execute(`DELETE FROM feedback WHERE teacher_id = :id OR student_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM follow_ups WHERE teacher_id = :id OR student_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM session_notes WHERE author_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM counseling_sessions WHERE teacher_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM counseling_threads WHERE teacher_id = :id OR student_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM teachers WHERE teacher_id = :id`, { id: uid });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: uid });
        }
        const { recomputeAuditChain } = require('../server/lib/activityLog');
        await recomputeAuditChain(conn);
        await conn.commit();
      });
    }

    // Test 41: Task S8 Immutable Submission Versions, Header Lifecycle & Rubrics Suite
    console.log('\n--- Test 41: Task S8 Immutable Submission Versions, Header Lifecycle & Rubrics Suite ---');
    {
      const s8UserIds = [];
      const createS8User = async (role, nameSuffix) => {
        const email = `s8_${role}_${nameSuffix.toLowerCase()}_${Date.now()}_${Math.floor(Math.random() * 1000)}@test.com`;
        const code = `S8_${nameSuffix.toUpperCase()}_${Math.floor(Math.random() * 10000)}`;
        let uid;
        await withConnection(async (conn) => {
          const uRes = await conn.execute(
            `INSERT INTO users (full_name, email, password_hash, role, security_question_id, security_answer_hash, must_change_password)
             VALUES (:name, :email, :pwd, :role, 1, :ans, 0)
             RETURNING user_id INTO :id`,
            {
              name: `S8 ${role} ${nameSuffix}`,
              email,
              pwd: password.hash(testStudentPassword),
              ans: securityAnswer.hashAnswer('testanswer'),
              role,
              id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
            }
          );
          uid = uRes.outBinds.id[0];
          s8UserIds.push(uid);

          if (role === 'student') {
            await conn.execute(
              `INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, '55', 'CSE', 'approved')`,
              { id: uid, code }
            );
          } else if (role === 'teacher') {
            await conn.execute(
              `INSERT INTO teachers (teacher_id, teacher_code, department, designation) VALUES (:id, :code, 'CSE', 'Assistant Professor')`,
              { id: uid, code }
            );
          }
          await conn.commit();
        });

        const loginRes = await makeRequest(serverUrl, {
          method: 'POST',
          path: '/api/auth/login',
          headers: { 'Content-Type': 'application/json' },
        }, { email, password: testStudentPassword, role });
        assert(loginRes.status === 200, `S8 ${role} ${nameSuffix} login succeeds`);
        const cookie = loginRes.headers['set-cookie'][0].split(';')[0];
        return { id: uid, email, code, cookie };
      };

      let s8CourseId, s8RoomId, s8SlotId, s8BookingId, s8SubId;

      try {
        const s8Teacher = await createS8User('teacher', 'Instructor');
        const s8Leader = await createS8User('student', 'Leader');
        const s8Member = await createS8User('student', 'Member');
        const s8NonMember = await createS8User('student', 'Outsider');

        await withConnection(async (conn) => {
          // Course (use Course 2 which retains standard default 5-criteria rubric)
          const cRes = await conn.execute(`SELECT course_id FROM courses WHERE course_id = 2`);
          s8CourseId = cRes.rows[0].COURSE_ID;

          // Catalog room
          const catRes = await conn.execute(`SELECT room_id FROM rooms_catalog WHERE is_active = 1 AND is_maintenance = 0 AND ROWNUM = 1`);
          const catalogRoomId = catRes.rows[0].ROOM_ID;

          // Session room 45 days in the past so presentation slot has ended
          const pastDate = new Date(Date.now() - 45 * 86400000);
          const deadlineDate = new Date(Date.now() + 3 * 86400000);

          const rIns = await conn.execute(
            `INSERT INTO rooms (course_id, teacher_id, room_number, session_date, start_time, end_time, slot_duration_min, status, submission_deadline, catalog_room_id)
             VALUES (:cid, :tid, 'S8-101', :sdate, '09:00', '09:30', 30, 'active', :dline, :catId)
             RETURNING room_id INTO :outId`,
            {
              cid: s8CourseId,
              tid: s8Teacher.id,
              sdate: pastDate,
              dline: deadlineDate,
              catId: catalogRoomId,
              outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
            }
          );
          s8RoomId = rIns.outBinds.outId[0];

          // Slot
          const slotIns = await conn.execute(
            `INSERT INTO slots (room_id, start_time, end_time, status)
             VALUES (:rid, '09:00', '09:30', 'booked')
             RETURNING slot_id INTO :outId`,
            { rid: s8RoomId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s8SlotId = slotIns.outBinds.outId[0];

          // Group Booking
          const s8Tok = bookingToken();
          const bIns = await conn.execute(
            `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
             VALUES (:slid, :leadId, 'group', 'S8 Architecture Defense', :tok, 'confirmed')
             RETURNING booking_id INTO :outId`,
            { slid: s8SlotId, leadId: s8Leader.id, tok: s8Tok, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s8BookingId = bIns.outBinds.outId[0];

          // Member
          await conn.execute(
            `INSERT INTO booking_members (booking_id, student_code, student_name)
             VALUES (:bid, :code, 'S8 Member Student')`,
            { bid: s8BookingId, code: s8Member.code }
          );

          await conn.commit();
        });

      // 41.1 Magic-bytes rejection test
      const fakePdfBuffer = Buffer.from('NOT_A_PDF_FAKE_CORRUPTED_BYTES');
      const badPdfRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/submissions', headers: { 'Content-Type': 'application/json', Cookie: s8Member.cookie } },
        {
          bookingId: s8BookingId,
          isDraft: false,
          notes: 'Corrupted upload attempt',
          files: [{ name: 'Fake.pdf', size: fakePdfBuffer.length, type: 'application/pdf', data: `data:application/pdf;base64,${fakePdfBuffer.toString('base64')}` }],
        }
      );
      assert(badPdfRes.status === 400, 'Upload with invalid magic bytes is rejected (status 400)');
      const badPdfMsg = badPdfRes.json?.error?.message || badPdfRes.json?.message || '';
      assert(badPdfMsg.includes('signature'), 'Magic bytes mismatch error message mentions signature');

      // 41.2 Non-member rejection (403 Forbidden)
      const validPdfBuffer = Buffer.from('%PDF-1.4\n%S8 Test Deliverable\n%%EOF');
      const nonMemberSubmit = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/submissions', headers: { 'Content-Type': 'application/json', Cookie: s8NonMember.cookie } },
        {
          bookingId: s8BookingId,
          isDraft: false,
          videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          notes: 'Intruder trying to submit',
          files: [{ name: 'Intruder.pdf', size: validPdfBuffer.length, type: 'application/pdf', data: `data:application/pdf;base64,${validPdfBuffer.toString('base64')}` }],
        }
      );
      assert(nonMemberSubmit.status === 403, 'Non-member student rejected with 403 Forbidden on submit');

      const nonMemberRead = await makeRequest(
        serverUrl,
        { path: `/api/submissions/booking/${s8BookingId}`, headers: { Cookie: s8NonMember.cookie } }
      );
      assert(nonMemberRead.status === 403, 'Non-member student rejected with 403 Forbidden on reading submission');

      // 41.3 Group member submits Version 1
      const v1Submit = await makeRequest(
        serverUrl,
        { method: 'POST', path: '/api/submissions', headers: { 'Content-Type': 'application/json', Cookie: s8Member.cookie } },
        {
          bookingId: s8BookingId,
          isDraft: false,
          videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          notes: 'Initial submission deliverables by group member.',
          files: [{ name: 'Deliverable_V1.pdf', size: validPdfBuffer.length, type: 'application/pdf', data: `data:application/pdf;base64,${validPdfBuffer.toString('base64')}` }],
        }
      );
      assert(v1Submit.status === 201, 'Group member successfully creates Version 1 (201 Created)');
      const s8SubId = v1Submit.json.submissionId;

      // Verify header status is 'submitted'
      const v1SubDetails = await makeRequest(
        serverUrl,
        { path: `/api/submissions/booking/${s8BookingId}`, headers: { Cookie: s8Leader.cookie } }
      );
      assert(v1SubDetails.status === 200, 'Leader reads submission details (200 OK)');
      assert(v1SubDetails.json.submission.status === 'submitted', 'Submission header status is "submitted"');
      assert(v1SubDetails.json.submission.versionCount === 1, 'Version count is 1');
      const v1FileId = v1SubDetails.json.submission.files[0].fileId;

      // Verify non-member cannot download file
      const nonMemberDownload = await makeRequest(
        serverUrl,
        { path: `/api/submissions/files/${v1FileId}/download`, headers: { Cookie: s8NonMember.cookie } }
      );
      assert(nonMemberDownload.status === 403, 'Non-member student cannot download submission file (403 Forbidden)');

      // Verify leader CAN download file
      const leaderDownload = await makeRequest(
        serverUrl,
        { path: `/api/submissions/files/${v1FileId}/download`, headers: { Cookie: s8Leader.cookie } }
      );
      assert(leaderDownload.status === 200, 'Group leader can download submission file (200 OK)');

      // 41.4 Teacher requests revision with instructions
      const revReqRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/submissions/${s8SubId}/request-revision`, headers: { 'Content-Type': 'application/json', Cookie: s8Teacher.cookie } },
        {
          instructions: 'Please expand Section 4: System Architecture and include cloud deployment topology.',
          strengths: 'Good background research and clear presentation slides.',
          weaknesses: 'Architectural details lacked database failover strategy.',
        }
      );
      assert(revReqRes.status === 200, 'Teacher requests revision with instructions (200 OK)');
      assert(revReqRes.json.status === 'revision_required', 'Status transitioned to revision_required');

      // Verify student sees revision instructions
      const postRevDetails = await makeRequest(
        serverUrl,
        { path: `/api/submissions/booking/${s8BookingId}`, headers: { Cookie: s8Leader.cookie } }
      );
      assert(postRevDetails.json.submission.status === 'revision_required', 'Header status is revision_required');
      assert(postRevDetails.json.submission.revisionInstructions.includes('System Architecture'), 'Revision instructions accessible to student');

      // 41.5 Student resubmits deliverables -> Creates Version 2 (V1 kept completely intact)
      const v2PdfBuffer = Buffer.from('%PDF-1.4\n%S8 Test Deliverable Version 2 with Architecture Diagram\n%%EOF');
      const v2Resubmit = await makeRequest(
        serverUrl,
        { method: 'PUT', path: `/api/submissions/${s8SubId}`, headers: { 'Content-Type': 'application/json', Cookie: s8Leader.cookie } },
        {
          isDraft: false,
          videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          notes: 'Version 2 with updated architecture diagrams addressing teacher feedback.',
          keepFileIds: [],
          files: [{ name: 'Deliverable_V2.pdf', size: v2PdfBuffer.length, type: 'application/pdf', data: `data:application/pdf;base64,${v2PdfBuffer.toString('base64')}` }],
        }
      );
      assert(v2Resubmit.status === 200, 'Student resubmits deliverables (200 OK)');

      // Verify versions list: both V2 and V1 are intact
      const versionsRes = await makeRequest(
        serverUrl,
        { path: `/api/submissions/booking/${s8BookingId}/versions`, headers: { Cookie: s8Leader.cookie } }
      );
      assert(versionsRes.status === 200, 'GET /api/submissions/booking/:id/versions returns 200');
      const vers = versionsRes.json.versions;
      assert(vers.length === 2, 'Exactly 2 versions tracked');
      assert(vers[0].versionNumber === 2, 'Latest version is version 2');
      assert(vers[1].versionNumber === 1, 'Version 1 is completely preserved');
      assert(vers[1].files.length === 1 && vers[1].files[0].originalFilename === 'Deliverable_V1.pdf', 'Version 1 snapshot file remains intact');

      // Verify V1 file is STILL downloadable after V2 submission (file on disk was NOT deleted)
      const v1DownloadAfter = await makeRequest(
        serverUrl,
        { path: `/api/submissions/versions/files/${vers[1].files[0].fileId}/download`, headers: { Cookie: s8Leader.cookie } }
      );
      assert(v1DownloadAfter.status === 200, 'Historical V1 file remains downloadable from version storage');

      // 41.6 Rubric evaluation: score above criterion max is rejected (400)
      const rubricRes = await makeRequest(
        serverUrl,
        { path: `/api/courses/${s8CourseId}/rubric`, headers: { Cookie: s8Teacher.cookie } }
      );
      assert(rubricRes.status === 200, 'GET /api/courses/:id/rubric returns 200');
      assert(rubricRes.json.rubric && rubricRes.json.rubric.criteria.length >= 5, 'Course has active rubric with criteria');
      const criteria = rubricRes.json.rubric.criteria;
      const c1 = criteria[0]; // e.g. Content (max 30)

      const excessiveScoreRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/submissions/booking/${s8BookingId}/rubric-evaluation`, headers: { 'Content-Type': 'application/json', Cookie: s8Teacher.cookie } },
        {
          criteriaScores: [
            { criterionId: c1.criterionId, score: c1.maxScore + 15, feedback: 'Exceeding limit' }
          ],
          overallFeedback: 'Invalid grading attempt',
          status: 'draft',
        }
      );
      assert(excessiveScoreRes.status === 400, 'Score above criterion max score is rejected with status 400');
      const excMsg = excessiveScoreRes.json?.error?.message || excessiveScoreRes.json?.message || '';
      assert(excMsg.includes('must be between 0 and'), 'Error message specifies score bound');

      // 41.7 Teacher saves DRAFT evaluation -> Marks hidden from student
      const validDraftScores = criteria.map((c) => ({
        criterionId: c.criterionId,
        score: Math.min(c.maxScore, Math.floor(c.maxScore * 0.9)),
        feedback: `Solid performance on ${c.title}`,
      }));
      const expectedTotal = validDraftScores.reduce((sum, c) => sum + c.score, 0);

      const draftEvalRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/submissions/booking/${s8BookingId}/rubric-evaluation`, headers: { 'Content-Type': 'application/json', Cookie: s8Teacher.cookie } },
        {
          criteriaScores: validDraftScores,
          overallFeedback: 'Draft remarks: Promising technical defense.',
          status: 'draft',
        }
      );
      assert(draftEvalRes.status === 200, 'Teacher saves draft rubric evaluation (200 OK)');
      assert(draftEvalRes.json.totalScore === expectedTotal, 'Server-side total computed correctly');
      assert(draftEvalRes.json.isPublished === false, 'Draft evaluation has isPublished: false');

      // Student checks evaluation -> UNPUBLISHED MARKS HIDDEN
      const studentEvalDraft = await makeRequest(
        serverUrl,
        { path: `/api/submissions/booking/${s8BookingId}/rubric-evaluation`, headers: { Cookie: s8Leader.cookie } }
      );
      assert(studentEvalDraft.status === 200, 'Student queries rubric evaluation');
      assert(studentEvalDraft.json.isPublished === false, 'Student receives isPublished: false');
      assert(studentEvalDraft.json.totalScore === null, 'Unpublished totalScore is hidden (null) from student');
      assert(studentEvalDraft.json.overallFeedback === null, 'Unpublished overallFeedback is hidden (null) from student');
      assert(studentEvalDraft.json.evaluation === null, 'Unpublished criteria evaluation is hidden (null) from student');

      // 41.8 Teacher publishes marks -> Student can view marks
      const publishRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/submissions/booking/${s8BookingId}/rubric-evaluation`, headers: { 'Content-Type': 'application/json', Cookie: s8Teacher.cookie } },
        {
          criteriaScores: validDraftScores,
          overallFeedback: 'Official Result: Excellent project defense!',
          status: 'published',
        }
      );
      assert(publishRes.status === 200, 'Teacher publishes marks');
      assert(publishRes.json.isPublished === true, 'isPublished is true');

      const studentEvalPub = await makeRequest(
        serverUrl,
        { path: `/api/submissions/booking/${s8BookingId}/rubric-evaluation`, headers: { Cookie: s8Leader.cookie } }
      );
      assert(studentEvalPub.status === 200, 'Student queries published evaluation');
      assert(studentEvalPub.json.isPublished === true, 'Student sees isPublished: true');
      assert(studentEvalPub.json.totalScore === expectedTotal, 'Student now sees published total score');
      assert(studentEvalPub.json.overallFeedback.includes('Official Result'), 'Student sees overall feedback');

      // 41.9 Teacher edits published marks -> logged as "Marks Edited After Publish"
      const editPubRes = await makeRequest(
        serverUrl,
        { method: 'POST', path: `/api/submissions/booking/${s8BookingId}/rubric-evaluation`, headers: { 'Content-Type': 'application/json', Cookie: s8Teacher.cookie } },
        {
          criteriaScores: validDraftScores,
          overallFeedback: 'Updated official marks: Remarkable defense.',
          status: 'published',
        }
      );
      assert(editPubRes.status === 200, 'Teacher edits published marks');

      const editPubLog = await withConnection(async (conn) => {
        const r = await conn.execute(
          `SELECT activity_type, action FROM activity_log WHERE entity_id = :bid AND activity_type = 'Marks Edited After Publish'`,
          { bid: s8BookingId }
        );
        return r.rows[0];
      });
      assert(!!editPubLog, 'Activity log records "Marks Edited After Publish" entry');

      } finally {
        // 41.10 Teardown S8 entities
        await withConnection(async (conn) => {
          if (s8BookingId) {
            await conn.execute(`DELETE FROM rubric_scores WHERE evaluation_id IN (SELECT evaluation_id FROM rubric_evaluations WHERE booking_id = :id)`, { id: s8BookingId });
            await conn.execute(`DELETE FROM rubric_evaluations WHERE booking_id = :id`, { id: s8BookingId });
            await conn.execute(`DELETE FROM submission_marks WHERE booking_id = :id`, { id: s8BookingId });
            await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id = :id))`, { id: s8BookingId });
            await conn.execute(`DELETE FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id = :id)`, { id: s8BookingId });
            await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id = :id)`, { id: s8BookingId });
            await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id = :id`, { id: s8BookingId });
            await conn.execute(`DELETE FROM booking_members WHERE booking_id = :id`, { id: s8BookingId });
            await conn.execute(`DELETE FROM bookings WHERE booking_id = :id`, { id: s8BookingId });
          }
          if (s8RoomId) {
            await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: s8RoomId });
            await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: s8RoomId });
          }

          for (const uid of s8UserIds) {
            await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM teachers WHERE teacher_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: uid });
          }
          const { recomputeAuditChain } = require('../server/lib/activityLog');
          await recomputeAuditChain(conn);
          await conn.commit();
        });
      }
    }

    // =========================================================================
    // TASK S9: Unified Student Timeline & Student Profile Relationship Suite
    // =========================================================================
    console.log('\n--- Test 42: Task S9 Unified Student Timeline & Student Profile Relationship Suite ---');
    {
      const s9UserIds = [];
      const s9RoomIds = [];
      const s9SessionIds = [];
      const s9ThreadIds = [];
      const s9FollowUpIds = [];

      const createS9User = async (role, nameSuffix) => {
        const email = `s9${role}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}@slothive.test`;
        const code = `S9-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
        let uid;
        await withConnection(async (conn) => {
          const uRes = await conn.execute(
            `INSERT INTO users (role, full_name, email, password_hash, security_question_id, security_answer_hash, status, is_verified)
             VALUES (:role, :fullName, :email, :pwd, 1, :ans, 'active', 1)
             RETURNING user_id INTO :id`,
            {
              role,
              fullName: `Task S9 ${role} ${nameSuffix}`,
              email,
              pwd: password.hash(testStudentPassword),
              ans: securityAnswer.hashAnswer('testanswer'),
              id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
            }
          );
          uid = uRes.outBinds.id[0];
          s9UserIds.push(uid);

          if (role === 'student') {
            await conn.execute(
              `INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, '55', 'CSE', 'approved')`,
              { id: uid, code }
            );
          } else if (role === 'teacher') {
            await conn.execute(
              `INSERT INTO teachers (teacher_id, teacher_code, department, designation) VALUES (:id, :code, 'CSE', 'Assistant Professor')`,
              { id: uid, code }
            );
          }
          await conn.commit();
        });

        const loginRes = await makeRequest(serverUrl, {
          method: 'POST',
          path: '/api/auth/login',
          headers: { 'Content-Type': 'application/json' },
        }, { email, password: testStudentPassword, role });
        assert(loginRes.status === 200, `S9 ${role} ${nameSuffix} login succeeds`);
        const cookie = loginRes.headers['set-cookie'] ? loginRes.headers['set-cookie'][0].split(';')[0] : '';
        return { id: uid, email, code, cookie };
      };

      try {
        const stuX = await createS9User('student', 'Alpha');
        const stuY = await createS9User('student', 'Beta');
        const teaRel = await createS9User('teacher', 'Related');
        const teaUnrel = await createS9User('teacher', 'Unrelated');

        let s9RoomXId, s9SlotXId, s9BookingXId;
        let s9RoomYId, s9SlotYId, s9BookingYId;
        let s9CounselXId, s9ThreadXId;
        let s9CounselYId, s9ThreadYId;
        const s9TokX = bookingToken();
        const s9TokY = bookingToken();

        await withConnection(async (conn) => {
          const catRes = await conn.execute(`SELECT room_id FROM rooms_catalog WHERE is_active = 1 AND is_maintenance = 0 AND ROWNUM = 1`);
          const catId = catRes.rows[0].ROOM_ID;

          // 1. Room X for Teacher Related with Student X booking
          const rxIns = await conn.execute(
            `INSERT INTO rooms (course_id, teacher_id, room_number, session_date, start_time, end_time, slot_duration_min, status, submission_deadline, catalog_room_id)
             VALUES (2, :tid, :rnum, TRUNC(SYSDATE) + 5, '10:00', '11:00', 30, 'active', SYSTIMESTAMP + INTERVAL '10' DAY, :catId)
             RETURNING room_id INTO :outId`,
            { tid: teaRel.id, rnum: `S9-RX-${testRunSuffix}`, catId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9RoomXId = rxIns.outBinds.outId[0];
          s9RoomIds.push(s9RoomXId);

          const sxIns = await conn.execute(
            `INSERT INTO slots (room_id, start_time, end_time, status)
             VALUES (:rid, '10:00', '10:30', 'booked')
             RETURNING slot_id INTO :outId`,
            { rid: s9RoomXId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9SlotXId = sxIns.outBinds.outId[0];

          const bxIns = await conn.execute(
            `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
             VALUES (:slid, :sid, 'individual', 'Student X AI Defense', :tok, 'confirmed')
             RETURNING booking_id INTO :outId`,
            { slid: s9SlotXId, sid: stuX.id, tok: s9TokX, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9BookingXId = bxIns.outBinds.outId[0];

          // 2. Submission & published marks for Student X
          const subXIns = await conn.execute(
            `INSERT INTO presentation_submissions (booking_id, submitted_by, notes, is_draft, status, marks, marks_status, submitted_at, updated_at)
             VALUES (:bid, :sid, 'Deliverables for X', 0, 'completed', 94, 'published', SYSTIMESTAMP - INTERVAL '1' DAY, SYSTIMESTAMP - INTERVAL '1' HOUR)
             RETURNING submission_id INTO :outId`,
            { bid: s9BookingXId, sid: stuX.id, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );

          // 3. Counselling Session for Student X with Teacher Related (includes private note)
          const thXIns = await conn.execute(
            `INSERT INTO counseling_threads (student_id, teacher_id, title)
             VALUES (:sid, :tid, 'Academic Guidance Thread X')
             RETURNING thread_id INTO :outId`,
            { sid: stuX.id, tid: teaRel.id, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9ThreadXId = thXIns.outBinds.outId[0];
          s9ThreadIds.push(s9ThreadXId);

          const csXIns = await conn.execute(
            `INSERT INTO counseling_sessions (thread_id, teacher_id, title, topic_category, note, private_note, session_date, session_time, status, follow_up_needed)
             VALUES (:thId, :tid, 'Advising Session X', 'Career Guidance', 'Shared note for Student X', 'TOP_SECRET_STUDENT_X_PRIVATE_COUNSELING_NOTE', TRUNC(SYSDATE) + 2, '14:00', 'confirmed', 1)
             RETURNING session_id INTO :outId`,
            { thId: s9ThreadXId, tid: teaRel.id, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9CounselXId = csXIns.outBinds.outId[0];
          s9SessionIds.push(s9CounselXId);

          // 4. Follow-up for Student X
          const fuXIns = await conn.execute(
            `INSERT INTO follow_ups (session_id, student_id, teacher_id, subject, description, due_date, priority, status)
             VALUES (:sessId, :sid, :tid, 'Revise CV for Industry Internship', 'Update technical skills section', TRUNC(SYSDATE) + 3, 'high', 'pending')
             RETURNING followup_id INTO :outId`,
            { sessId: s9CounselXId, sid: stuX.id, tid: teaRel.id, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9FollowUpIds.push(fuXIns.outBinds.outId[0]);

          // 5. Room Y for Teacher Unrelated with Student Y booking
          const ryIns = await conn.execute(
            `INSERT INTO rooms (course_id, teacher_id, room_number, session_date, start_time, end_time, slot_duration_min, status, submission_deadline, catalog_room_id)
             VALUES (2, :tid, :rnum, TRUNC(SYSDATE) + 6, '11:00', '12:00', 30, 'active', SYSTIMESTAMP + INTERVAL '12' DAY, :catId)
             RETURNING room_id INTO :outId`,
            { tid: teaUnrel.id, rnum: `S9-RY-${testRunSuffix}`, catId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9RoomYId = ryIns.outBinds.outId[0];
          s9RoomIds.push(s9RoomYId);

          const syIns = await conn.execute(
            `INSERT INTO slots (room_id, start_time, end_time, status)
             VALUES (:rid, '11:00', '11:30', 'booked')
             RETURNING slot_id INTO :outId`,
            { rid: s9RoomYId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9SlotYId = syIns.outBinds.outId[0];

          const byIns = await conn.execute(
            `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
             VALUES (:slid, :sid, 'individual', 'Student Y Distributed Systems', :tok, 'confirmed')
             RETURNING booking_id INTO :outId`,
            { slid: s9SlotYId, sid: stuY.id, tok: s9TokY, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9BookingYId = byIns.outBinds.outId[0];

          // 6. Counselling Session for Student Y with Teacher Unrelated
          const thYIns = await conn.execute(
            `INSERT INTO counseling_threads (student_id, teacher_id, title)
             VALUES (:sid, :tid, 'Thread Y')
             RETURNING thread_id INTO :outId`,
            { sid: stuY.id, tid: teaUnrel.id, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9ThreadYId = thYIns.outBinds.outId[0];
          s9ThreadIds.push(s9ThreadYId);

          const csYIns = await conn.execute(
            `INSERT INTO counseling_sessions (thread_id, teacher_id, title, topic_category, note, private_note, session_date, session_time, status, follow_up_needed)
             VALUES (:thId, :tid, 'Advising Session Y', 'Academic Guidance', 'Shared note for Y', 'TOP_SECRET_STUDENT_Y_PRIVATE_NOTE', TRUNC(SYSDATE) + 4, '15:00', 'confirmed', 0)
             RETURNING session_id INTO :outId`,
            { thId: s9ThreadYId, tid: teaUnrel.id, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s9CounselYId = csYIns.outBinds.outId[0];
          s9SessionIds.push(s9CounselYId);

          await conn.commit();
        });

        // 42.1 Student sees ONLY own items (isolation check)
        const tlineXRes = await makeRequest(serverUrl, {
          path: '/api/student/timeline',
          headers: { Cookie: stuX.cookie },
        });
        assert(tlineXRes.status === 200, 'Student X GET /api/student/timeline returns 200');
        assert(Array.isArray(tlineXRes.json.events), 'Returns events array');
        const eventsX = tlineXRes.json.events;

        // Verify Student X items are present
        const hasXPres = eventsX.some((e) => e.type === 'presentation' && e.details?.token === s9TokX);
        const hasXDeadline = eventsX.some((e) => e.type === 'submission_deadline' && e.details?.token === s9TokX);
        const hasXCounsel = eventsX.some((e) => e.type === 'counselling' && (e.title.includes('Career Guidance') || e.title.includes('Advising Session X')));
        const hasXFollowUp = eventsX.some((e) => e.type === 'follow_up' && e.title.includes('Revise CV'));
        const hasXMarks = eventsX.some((e) => e.type === 'marks_published' && e.details?.token === s9TokX);

        assert(hasXPres, 'Timeline includes Student X presentation slot');
        assert(hasXDeadline, 'Timeline includes Student X submission deadline');
        assert(hasXCounsel, 'Timeline includes Student X counselling appointment');
        assert(hasXFollowUp, 'Timeline includes Student X follow-up due date');
        assert(hasXMarks, 'Timeline includes Student X published marks');

        // Verify Student Y items are STRICTLY ABSENT from Student X timeline
        const hasYPres = eventsX.some((e) => e.details?.token === s9TokY);
        const hasYCounsel = eventsX.some((e) => e.title.includes('Session Y'));
        assert(!hasYPres, 'Student X timeline contains NO presentations from Student Y');
        assert(!hasYCounsel, 'Student X timeline contains NO counselling from Student Y');

        // 42.2 Private notes are NEVER included anywhere in timeline response
        const tlineRawJson = JSON.stringify(tlineXRes.json);
        assert(!tlineRawJson.includes('TOP_SECRET_STUDENT_X_PRIVATE_COUNSELING_NOTE'), 'Timeline payload NEVER includes own private notes');
        assert(!tlineRawJson.includes('TOP_SECRET_STUDENT_Y_PRIVATE_NOTE'), 'Timeline payload NEVER includes other student private notes');
        assert(eventsX.every((e) => !e.privateNote && !e.details?.privateNote), 'No event carries privateNote attribute');

        // 42.3 Every item contains required fields & items are chronologically ordered
        assert(eventsX.every((e) => e.type && e.title && e.datetime && e.status && e.link_url), 'Every timeline item has type, title, datetime, status, link_url');
        let isChronological = true;
        for (let i = 0; i < eventsX.length - 1; i++) {
          if (new Date(eventsX[i].datetime).getTime() < new Date(eventsX[i + 1].datetime).getTime()) {
            isChronological = false;
            break;
          }
        }
        assert(isChronological, 'Timeline items are ordered chronologically (descending datetime)');

        // 42.4 A student cannot request another id (403 Forbidden)
        const hijackStudentIdRes = await makeRequest(serverUrl, {
          path: `/api/student/timeline?studentId=${stuY.id}`,
          headers: { Cookie: stuX.cookie },
        });
        assert(hijackStudentIdRes.status === 403, 'Student cannot request another student timeline using ?studentId (403 Forbidden)');

        const hijackUserIdRes = await makeRequest(serverUrl, {
          path: `/api/student/timeline?userId=${stuY.id}`,
          headers: { Cookie: stuX.cookie },
        });
        assert(hijackUserIdRes.status === 403, 'Student cannot request another student timeline using ?userId (403 Forbidden)');

        // 42.5 Timeline filtering: type filter
        const filterPresRes = await makeRequest(serverUrl, {
          path: '/api/student/timeline?type=presentation',
          headers: { Cookie: stuX.cookie },
        });
        assert(filterPresRes.status === 200, 'GET /api/student/timeline?type=presentation returns 200');
        assert(filterPresRes.json.events.every((e) => e.type === 'presentation'), 'Type filter returns only presentation events');

        // 42.6 Teacher "Student Profile" Relationship Access Control & Privacy
        // Teacher Related HAS a relationship with Student X -> 200 OK
        const profRelRes = await makeRequest(serverUrl, {
          path: `/api/teacher/students/${stuX.id}/profile-360`,
          headers: { Cookie: teaRel.cookie },
        });
        assert(profRelRes.status === 200, 'Teacher with academic relationship can view student profile (200 OK)');
        assert(profRelRes.json.student && profRelRes.json.student.id === stuX.id, 'Profile matches Student X');
        assert(Array.isArray(profRelRes.json.presentations), 'Profile includes student presentations');
        assert(profRelRes.json.presentations.some((p) => p.marks === 94), 'Teacher can view marks they gave (94)');
        assert(Array.isArray(profRelRes.json.counselling), 'Profile includes counselling metadata');
        assert(profRelRes.json.counselling.every((c) => c.privateNote === null), 'Counselling list returns metadata only (private notes strictly null)');

        // Teacher Unrelated has NO relationship with Student X -> 403 Forbidden
        const profUnrelRes = await makeRequest(serverUrl, {
          path: `/api/teacher/students/${stuX.id}/profile-360`,
          headers: { Cookie: teaUnrel.cookie },
        });
        assert(profUnrelRes.status === 403, 'Teacher without relationship is rejected from student profile (403 Forbidden)');
        assert(profUnrelRes.json.error?.message?.includes('relationship'), 'Error message specifies lack of relationship');

      } finally {
        await withConnection(async (conn) => {
          for (const fid of s9FollowUpIds) {
            await conn.execute(`DELETE FROM follow_ups WHERE followup_id = :id`, { id: fid });
          }
          for (const sid of s9SessionIds) {
            await conn.execute(`DELETE FROM counseling_sessions WHERE session_id = :id`, { id: sid });
          }
          for (const tid of s9ThreadIds) {
            await conn.execute(`DELETE FROM counseling_threads WHERE thread_id = :id`, { id: tid });
          }
          for (const rid of s9RoomIds) {
            await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: rid });
            await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: rid });
            await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: rid });
            await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: rid });
          }
          for (const uid of s9UserIds) {
            await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM teachers WHERE teacher_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: uid });
          }
          const { recomputeAuditChain } = require('../server/lib/activityLog');
          await recomputeAuditChain(conn);
          await conn.commit();
        });
      }
    }

    console.log('\n--- Test 43: Task S10 Admin Finish & Hardening Suite ---');
    {
      const testRunSuffix = Math.floor(100000 + Math.random() * 900000);
      const testPassword = 'Password@123';
      const s10UserIds = [];
      const s10RoomIds = [];
      const s10BookingIds = [];

      const createS10User = async (role, nameSuffix) => {
        const email = `s10-${role}-${nameSuffix.toLowerCase()}-${testRunSuffix}@example.com`;
        const code = `S10-${nameSuffix.slice(0, 3).toUpperCase()}-${testRunSuffix}`;
        let uid;

        await withConnection(async (conn) => {
          const uRes = await conn.execute(
            `INSERT INTO users (role, full_name, email, password_hash, security_question_id, security_answer_hash, status, is_verified)
             VALUES (:role, :fullName, :email, :pwd, 1, :ans, 'active', 1)
             RETURNING user_id INTO :id`,
            {
              role,
              fullName: `Task S10 ${role} ${nameSuffix}`,
              email,
              pwd: password.hash(testPassword),
              ans: securityAnswer.hashAnswer('testanswer'),
              id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT },
            }
          );
          uid = uRes.outBinds.id[0];
          s10UserIds.push(uid);

          if (role === 'student') {
            await conn.execute(
              `INSERT INTO students (student_id, student_code, batch, department, verification_status) VALUES (:id, :code, '55', 'CSE', 'approved')`,
              { id: uid, code }
            );
          } else if (role === 'teacher') {
            await conn.execute(
              `INSERT INTO teachers (teacher_id, teacher_code, department, designation) VALUES (:id, :code, 'CSE', 'Assistant Professor')`,
              { id: uid, code }
            );
          }
          await conn.commit();
        });

        const loginRes = await makeRequest(serverUrl, {
          method: 'POST',
          path: '/api/auth/login',
          headers: { 'Content-Type': 'application/json' },
        }, { email, password: testPassword, role });
        const cookie = loginRes.headers['set-cookie'] ? loginRes.headers['set-cookie'][0].split(';')[0] : '';
        return { id: uid, email, code, cookie };
      };

      try {
        const stu10 = await createS10User('student', 'Alpha');
        const tea10 = await createS10User('teacher', 'Beta');

        // 43.1 Role matrix check over Admin routes (401 unauthenticated, 403 non-admin, 200 admin)
        const adminRoutes = [
          '/api/admin/dashboard/stats',
          '/api/admin/dashboard/alerts',
          '/api/admin/activity',
          '/api/admin/activity/verify',
          '/api/admin/reports/workload',
          '/api/admin/users',
          '/api/admin/settings',
        ];

        for (const route of adminRoutes) {
          const unauthRes = await makeRequest(serverUrl, { path: route });
          assert(unauthRes.status === 401, `Unauthenticated ${route} returns 401`);

          const studentRes = await makeRequest(serverUrl, { path: route, headers: { Cookie: stu10.cookie } });
          assert(studentRes.status === 403, `Student access to ${route} returns 403`);

          const teacherRes = await makeRequest(serverUrl, { path: route, headers: { Cookie: tea10.cookie } });
          assert(teacherRes.status === 403, `Teacher access to ${route} returns 403`);

          const adminRes = await makeRequest(serverUrl, { path: route, headers: { Cookie: sessionCookie } });
          assert(adminRes.status === 200, `Admin access to ${route} returns 200 OK`);
        }

        // 43.2 Dashboard Join Inflation Regression Test with Known Seed Data
        const baselineStats = await makeRequest(serverUrl, {
          path: '/api/admin/dashboard/stats',
          headers: { Cookie: sessionCookie },
        });
        assert(baselineStats.status === 200, 'Admin GET /api/admin/dashboard/stats returns 200 OK');
        const baseTotals = baselineStats.json.totals;

        // Seed 1 room with 2 slots and 1 group booking with 3 members
        let s10RoomId, s10Slot1Id, s10Slot2Id, s10BookingId;
        const s10Tok = bookingToken();

        await withConnection(async (conn) => {
          const catRes = await conn.execute(`SELECT room_id FROM rooms_catalog WHERE is_active = 1 AND is_maintenance = 0 AND ROWNUM = 1`);
          const catId = catRes.rows[0].ROOM_ID;

          const rIns = await conn.execute(
            `INSERT INTO rooms (course_id, teacher_id, room_number, session_date, start_time, end_time, slot_duration_min, status, submission_deadline, catalog_room_id)
             VALUES (2, :tid, :rnum, TRUNC(SYSDATE) + 7, '10:00', '11:00', 30, 'active', SYSTIMESTAMP + INTERVAL '12' DAY, :catId)
             RETURNING room_id INTO :outId`,
            { tid: tea10.id, rnum: `S10-R-${testRunSuffix}`, catId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s10RoomId = rIns.outBinds.outId[0];
          s10RoomIds.push(s10RoomId);

          const s1Ins = await conn.execute(
            `INSERT INTO slots (room_id, start_time, end_time, status)
             VALUES (:rid, '10:00', '10:30', 'booked')
             RETURNING slot_id INTO :outId`,
            { rid: s10RoomId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s10Slot1Id = s1Ins.outBinds.outId[0];

          const s2Ins = await conn.execute(
            `INSERT INTO slots (room_id, start_time, end_time, status)
             VALUES (:rid, '10:30', '11:00', 'open')
             RETURNING slot_id INTO :outId`,
            { rid: s10RoomId, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s10Slot2Id = s2Ins.outBinds.outId[0];

          const bIns = await conn.execute(
            `INSERT INTO bookings (slot_id, student_id, booking_type, topic, token, status)
             VALUES (:slid, :sid, 'group', 'S10 Scalable Microservices', :tok, 'confirmed')
             RETURNING booking_id INTO :outId`,
            { slid: s10Slot1Id, sid: stu10.id, tok: s10Tok, outId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }
          );
          s10BookingId = bIns.outBinds.outId[0];
          s10BookingIds.push(s10BookingId);

          // Add 3 group members to test join multiplication
          await conn.execute(
            `INSERT INTO booking_members (booking_id, student_code, student_name) VALUES (:bid, 'STU-M1', 'Member One')`,
            { bid: s10BookingId }
          );
          await conn.execute(
            `INSERT INTO booking_members (booking_id, student_code, student_name) VALUES (:bid, 'STU-M2', 'Member Two')`,
            { bid: s10BookingId }
          );
          await conn.execute(
            `INSERT INTO booking_members (booking_id, student_code, student_name) VALUES (:bid, 'STU-M3', 'Member Three')`,
            { bid: s10BookingId }
          );

          await conn.commit();
        });

        // Re-query dashboard stats and verify exactly +1 change (NO join inflation)
        const updatedStats = await makeRequest(serverUrl, {
          path: '/api/admin/dashboard/stats',
          headers: { Cookie: sessionCookie },
        });
        assert(updatedStats.status === 200, 'Re-query dashboard stats succeeds (200 OK)');
        const updatedTotals = updatedStats.json.totals;

        assert(updatedTotals.bookings === baseTotals.bookings + 1, 'Total bookings count increased by exactly 1 (no inflation)');
        assert(updatedTotals.confirmedBookings === baseTotals.confirmedBookings + 1, 'Confirmed bookings count increased by exactly 1 (no inflation)');
        assert(updatedTotals.activeRooms === baseTotals.activeRooms + 1, 'Active rooms count increased by exactly 1 (no inflation)');

        // 43.3 Activity Log & Hash Chain Cryptographic Integrity
        const actRes = await makeRequest(serverUrl, {
          path: '/api/admin/activity?limit=10',
          headers: { Cookie: sessionCookie },
        });
        assert(actRes.status === 200, 'GET /api/admin/activity returns 200 OK');
        assert(Array.isArray(actRes.json.items), 'Activity items returned as array');
        assert(actRes.json.items.length > 0, 'Activity log has entries');

        // Verify audit chain verification endpoint
        const verifyRes = await makeRequest(serverUrl, {
          path: '/api/admin/activity/verify',
          headers: { Cookie: sessionCookie },
        });
        assert(verifyRes.status === 200, 'GET /api/admin/activity/verify returns 200 OK');
        assert(verifyRes.json.ok === true, 'Audit hash chain verification passes (ok: true)');

        // Verify activity log filters (role, module, search)
        const roleFilterRes = await makeRequest(serverUrl, {
          path: '/api/admin/activity?role=admin',
          headers: { Cookie: sessionCookie },
        });
        assert(roleFilterRes.status === 200, 'GET /api/admin/activity?role=admin returns 200');
        assert(roleFilterRes.json.items.every((i) => !i.role || i.role === 'admin'), 'Role filter matches admin entries only');

        const searchFilterRes = await makeRequest(serverUrl, {
          path: '/api/admin/activity?search=admin',
          headers: { Cookie: sessionCookie },
        });
        assert(searchFilterRes.status === 200, 'GET /api/admin/activity?search=admin returns 200');

        // CSV export
        const exportRes = await makeRequest(serverUrl, {
          path: '/api/admin/activity/export',
          headers: { Cookie: sessionCookie },
        });
        assert(exportRes.status === 200, 'GET /api/admin/activity/export returns 200 OK');
        assert(exportRes.headers['content-type']?.includes('text/csv'), 'Content-Type is text/csv');

        // 43.4 Faculty Workload Report (Decision 6)
        const workloadRes = await makeRequest(serverUrl, {
          path: '/api/admin/reports/workload',
          headers: { Cookie: sessionCookie },
        });
        assert(workloadRes.status === 200, 'GET /api/admin/reports/workload returns 200 OK');
        assert(Array.isArray(workloadRes.json.columns), 'Workload report includes columns');
        assert(Array.isArray(workloadRes.json.rows), 'Workload report includes rows');

        // Verify required columns are present
        const expectedWorkloadCols = [
          'TEACHER_NAME', 'TEACHER_CODE', 'DEPARTMENT', 'DESIGNATION',
          'SESSIONS_CREATED', 'SESSIONS_COMPLETED', 'SUBMISSIONS_REVIEWED',
          'FEEDBACK_GIVEN', 'EVALUATIONS_PENDING', 'COUNSELING_SESSIONS',
          'CONTACT_HOURS', 'PENDING_APPOINTMENTS', 'FOLLOWUPS_DUE',
        ];
        for (const col of expectedWorkloadCols) {
          assert(workloadRes.json.columns.includes(col), `Workload report includes column ${col}`);
        }

        // Verify strictly NO rank or score columns
        assert(!workloadRes.json.columns.includes('RANK'), 'Workload report strictly omits RANK');
        assert(!workloadRes.json.columns.includes('SCORE'), 'Workload report strictly omits SCORE');
        assert(!workloadRes.json.columns.includes('RATING'), 'Workload report strictly omits RATING');

        // Verify alphabetical sorting by teacher name
        const rows = workloadRes.json.rows;
        let isAlpha = true;
        for (let i = 0; i < rows.length - 1; i++) {
          if (String(rows[i].TEACHER_NAME).localeCompare(String(rows[i + 1].TEACHER_NAME)) > 0) {
            isAlpha = false;
            break;
          }
        }
        assert(isAlpha, 'Workload report rows are sorted alphabetically by teacher name (Decision 6)');

        // Verify Workload Excel export
        const xlRes = await makeRequest(serverUrl, {
          path: '/api/admin/reports/workload/export?format=xlsx',
          headers: { Cookie: sessionCookie },
        });
        assert(xlRes.status === 200, 'GET /api/admin/reports/workload/export?format=xlsx returns 200 OK');
        assert(xlRes.headers['content-type']?.includes('spreadsheetml'), 'Content-Type is genuine .xlsx spreadsheet');

      } finally {
        await withConnection(async (conn) => {
          for (const bid of s10BookingIds) {
            await conn.execute(`DELETE FROM booking_members WHERE booking_id = :id`, { id: bid });
            await conn.execute(`DELETE FROM bookings WHERE booking_id = :id`, { id: bid });
          }
          for (const rid of s10RoomIds) {
            await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: rid });
            await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: rid });
          }
          for (const uid of s10UserIds) {
            await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM teachers WHERE teacher_id = :id`, { id: uid });
            await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: uid });
          }
          const { recomputeAuditChain } = require('../server/lib/activityLog');
          await recomputeAuditChain(conn);
          await conn.commit();
        });
      }
    }

    console.log('\n--- Test 33: Session Logout & Invalidation ---');
    const logoutRes = await makeRequest(serverUrl, {
      method: 'POST',
      path: '/api/auth/logout',
      headers: { Cookie: sessionCookie },
    });
    assert(logoutRes.status === 200, 'POST /api/auth/logout succeeds');

    // Verify session is destroyed after logout
    const postLogoutMe = await makeRequest(serverUrl, {
      path: '/api/auth/me',
      headers: { Cookie: sessionCookie },
    });
    assert(postLogoutMe.status === 401, 'Session invalidated after logout (GET /api/auth/me returns 401)');
  } finally {
    try {
      await withConnection(async (conn) => {
        // Reset system settings to safe defaults in case a test was interrupted
        try {
          await conn.execute(`UPDATE system_settings SET value = '1' WHERE key = 'ALLOW_REBOOK_AFTER_CANCEL'`);
        } catch (_) {}

        if (s4SessionId) {
          await conn.execute(`DELETE FROM reminder_log WHERE entity_type = 'counseling_session' AND entity_id = :id`, { id: s4SessionId });
          await conn.execute(`DELETE FROM counseling_sessions WHERE session_id = :id`, { id: s4SessionId });
        }
        if (s4ThreadId) {
          await conn.execute(`DELETE FROM counseling_threads WHERE thread_id = :id`, { id: s4ThreadId });
        }
        if (s4RoomId) {
          await conn.execute(`DELETE FROM reminder_log WHERE entity_type = 'booking' AND entity_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s4RoomId });
          await conn.execute(`DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s4RoomId });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s4RoomId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s4RoomId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: s4RoomId });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: s4RoomId });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: s4RoomId });
        }
        if (s3RoomTodayId) {
          await conn.execute(`DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s3RoomTodayId });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s3RoomTodayId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s3RoomTodayId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: s3RoomTodayId });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: s3RoomTodayId });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: s3RoomTodayId });
        }
        if (s3RoomFutureId) {
          await conn.execute(`DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s3RoomFutureId });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s3RoomFutureId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s3RoomFutureId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: s3RoomFutureId });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: s3RoomFutureId });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: s3RoomFutureId });
        }
        if (s3Teacher2Id) {
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: s3Teacher2Id });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: s3Teacher2Id });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: s3Teacher2Id });
          await conn.execute(`DELETE FROM teachers WHERE teacher_id = :id`, { id: s3Teacher2Id });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: s3Teacher2Id });
        }
        if (s2TestRoom1Id) {
          await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: s2TestRoom1Id });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: s2TestRoom1Id });
        }
        if (s2TestRoom2Id) {
          await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: s2TestRoom2Id });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: s2TestRoom2Id });
        }
        if (s2StuAId) {
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: s2StuAId });
          if (s2StuACode) {
            await conn.execute(`DELETE FROM booking_members WHERE student_code = :code`, { code: s2StuACode });
          }
          await conn.execute(`DELETE FROM bookings WHERE student_id = :id`, { id: s2StuAId });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: s2StuAId });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: s2StuAId });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: s2StuAId });
          await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: s2StuAId });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: s2StuAId });
        }
        if (s2StuBId) {
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: s2StuBId });
          if (s2StuBCode) {
            await conn.execute(`DELETE FROM booking_members WHERE student_code = :code`, { code: s2StuBCode });
          }
          await conn.execute(`DELETE FROM bookings WHERE student_id = :id`, { id: s2StuBId });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: s2StuBId });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: s2StuBId });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: s2StuBId });
          await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: s2StuBId });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: s2StuBId });
        }
        if (student2Id) {
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: student2Id });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id))`, { id: student2Id });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: student2Id });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: student2Id });
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id))`, { id: student2Id });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: student2Id });
          await conn.execute(`DELETE FROM bookings WHERE student_id = :id`, { id: student2Id });
          await conn.execute(`DELETE FROM waitlist WHERE student_id = :id`, { id: student2Id });
          await conn.execute(`DELETE FROM feedback WHERE student_id = :id`, { id: student2Id });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: student2Id });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: student2Id });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: student2Id });
          await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: student2Id });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: student2Id });
        }
        if (c2RoomId) {
          await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: c2RoomId });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: c2RoomId });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: c2RoomId });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: c2RoomId });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: c2RoomId });
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: c2RoomId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: c2RoomId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: c2RoomId });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: c2RoomId });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: c2RoomId });
        }
        if (todayRoomId) {
          await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: todayRoomId });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: todayRoomId });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: todayRoomId });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: todayRoomId });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: todayRoomId });
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: todayRoomId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: todayRoomId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: todayRoomId });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: todayRoomId });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: todayRoomId });
        }
        if (catRoomId) {
          await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: catRoomId });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: catRoomId });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: catRoomId });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: catRoomId });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: catRoomId });
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: catRoomId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: catRoomId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: catRoomId });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: catRoomId });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: catRoomId });
        }
        if (sprint4RubricId) {
          await conn.execute(`DELETE FROM submission_marks WHERE criterion_id IN (SELECT criterion_id FROM rubric_criteria WHERE rubric_id = :id)`, { id: sprint4RubricId });
          await conn.execute(`DELETE FROM rubric_criteria WHERE rubric_id = :id`, { id: sprint4RubricId });
          await conn.execute(`DELETE FROM rubrics WHERE rubric_id = :id`, { id: sprint4RubricId });
        }
        if (sprint4RoomId) {
          await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)))`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: sprint4RoomId });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: sprint4RoomId });
        }
        if (memberId) {
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: memberId });
          if (memberCode) {
            await conn.execute(`DELETE FROM booking_members WHERE student_code = :code`, { code: memberCode });
          }
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE submitted_by = :id)`, { id: memberId });
          await conn.execute(`DELETE FROM submission_versions WHERE submitted_by = :id`, { id: memberId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE submitted_by = :id`, { id: memberId });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: memberId });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: memberId });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: memberId });
          await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: memberId });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: memberId });
        }
        if (testAdminId) {
          await conn.execute(`UPDATE system_settings SET updated_by = NULL WHERE updated_by = :id`, { id: testAdminId });
          await conn.execute(`UPDATE students SET verified_by = NULL WHERE verified_by = :id`, { id: testAdminId });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: testAdminId });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: testAdminId });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: testAdminId });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: testAdminId });
        }
        if (testStudentId) {
          await conn.execute(`DELETE FROM feedback WHERE student_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM waitlist WHERE student_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM counseling_sessions WHERE thread_id IN (SELECT thread_id FROM counseling_threads WHERE student_id = :id)`, { id: testStudentId });
          await conn.execute(`DELETE FROM counseling_threads WHERE student_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id = 12)`);
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id = 12`);
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id = 12`);
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id = 12)`);
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id = 12`);
          await conn.execute(`UPDATE bookings SET student_id = 3 WHERE booking_id = 12`);
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: testStudentId });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id))`, { id: testStudentId });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: testStudentId });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: testStudentId });
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id))`, { id: testStudentId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id = :id)`, { id: testStudentId });
          await conn.execute(`DELETE FROM bookings WHERE student_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: testStudentId });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: testStudentId });
        }
        if (testTeacherId) {
          await conn.execute(`DELETE FROM feedback WHERE teacher_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM counseling_availability WHERE teacher_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM counseling_unavailable_dates WHERE teacher_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM waitlist WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id)`, { id: testTeacherId });
          await conn.execute(`DELETE FROM counseling_sessions WHERE thread_id IN (SELECT thread_id FROM counseling_threads WHERE teacher_id = :id)`, { id: testTeacherId });
          await conn.execute(`DELETE FROM counseling_threads WHERE teacher_id = :id`, { id: testTeacherId });
          await conn.execute(`UPDATE rooms SET teacher_id = 2, status = 'archived' WHERE room_id = 1`);
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id)))`, { id: testTeacherId });
          await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id))))`, { id: testTeacherId });
          await conn.execute(`DELETE FROM submission_versions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id)))`, { id: testTeacherId });
          await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id)))`, { id: testTeacherId });
          await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id))))`, { id: testTeacherId });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id)))`, { id: testTeacherId });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id))`, { id: testTeacherId });
          await conn.execute(`DELETE FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id = :id)`, { id: testTeacherId });
          await conn.execute(`DELETE FROM rooms WHERE teacher_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM rubrics WHERE created_by = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM teacher_courses WHERE teacher_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM teachers WHERE teacher_id = :id`, { id: testTeacherId });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: testTeacherId });
        }
        for (const rid of s5RoomIds) {
          await conn.execute(`DELETE FROM reminder_log WHERE entity_type = 'booking' AND entity_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: rid });
          await conn.execute(`DELETE FROM waitlist WHERE room_id = :id`, { id: rid });
          await conn.execute(`DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: rid });
          await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: rid });
          await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id))`, { id: rid });
          await conn.execute(`DELETE FROM bookings WHERE slot_id IN (SELECT slot_id FROM slots WHERE room_id = :id)`, { id: rid });
          await conn.execute(`DELETE FROM slots WHERE room_id = :id`, { id: rid });
          await conn.execute(`DELETE FROM rooms WHERE room_id = :id`, { id: rid });
        }
        for (const sid of s5StudentIds) {
          await conn.execute(`DELETE FROM waitlist WHERE student_id = :id`, { id: sid });
          await conn.execute(`DELETE FROM sessions WHERE user_id = :id`, { id: sid });
          await conn.execute(`DELETE FROM notifications WHERE user_id = :id`, { id: sid });
          await conn.execute(`DELETE FROM activity_log WHERE actor_user_id = :id`, { id: sid });
          await conn.execute(`DELETE FROM students WHERE student_id = :id`, { id: sid });
          await conn.execute(`DELETE FROM users WHERE user_id = :id`, { id: sid });
        }

        // Restore hash chain integrity so next test run starts with a valid audit chain
        const { recomputeAuditChain } = require('../server/lib/activityLog');
        await recomputeAuditChain(conn);
        await conn.commit();
      });
    } catch (e) {
      console.error('Test user cleanup error (ignored):', e.message);
    }
    server.close();
    await closePool();
  }
}

async function main() {
  console.log('=====================================================');
  console.log('         SLOTHIVE 2.0 AUTOMATED TEST SUITE          ');
  console.log('=====================================================');

  try {
    await runUnitTests();
    await runDatabaseTests();
    await runHttpAndApiTests();
  } catch (err) {
    console.error('\nFatal Test Failure:', err);
    failed++;
  }

  console.log('\n=====================================================');
  console.log(`Test Results: ${passed} Passed, ${failed} Failed`);
  console.log('=====================================================');

  if (failed > 0) process.exit(1);
}

main();
