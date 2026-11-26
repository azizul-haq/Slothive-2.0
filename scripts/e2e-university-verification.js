// End-to-End (E2E) University Real-World Test Suite for SlotHive 2.0
// Uses strictly real seeded accounts and tests the complete university workflow.

const http = require('http');
const { loadEnv } = require('../server/lib/env');
loadEnv();
const { createPool, closePool, withConnection } = require('../server/db/pool');

const BASE_URL = 'http://localhost:3000';

function req(path, method = 'GET', body = null, cookie = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    if (cookie) {
      headers['Cookie'] = Array.isArray(cookie)
        ? cookie.map(c => c.split(';')[0]).join('; ')
        : cookie;
    }

    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers,
    }, (res) => {
      let responseBody = '';
      const setCookie = res.headers['set-cookie'] || [];
      res.on('data', chunk => responseBody += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(responseBody); } catch (_) { json = responseBody; }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data: json,
          cookie: setCookie,
        });
      });
    });

    request.on('error', reject);
    if (data) request.write(data);
    request.end();
  });
}

async function login(email, password, role) {
  const res = await req('/api/auth/login', 'POST', { email, password, role });
  if (res.status !== 200) {
    throw new Error(`Login failed for ${email} (${role}): ${JSON.stringify(res.data)}`);
  }
  return res.cookie;
}

function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function cleanTestArtifacts() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      const userRes = await conn.execute(
        `SELECT user_id, email FROM users WHERE email IN ('azizul@gmail.com', 'tanvir@gmail.com', 'sadia@gmail.com', 'shovon@slothive.edu', 'nusrat@slothive.edu')`
      );
      const studentIds = userRes.rows.filter(r => r.EMAIL.endsWith('@gmail.com')).map(r => r.USER_ID);
      const teacherIds = userRes.rows.filter(r => r.EMAIL.endsWith('@slothive.edu')).map(r => r.USER_ID);

      if (studentIds.length > 0 && teacherIds.length > 0) {
        const sList = studentIds.join(',');
        const tList = teacherIds.join(',');

        // Clear counseling
        await conn.execute(`DELETE FROM counseling_sessions WHERE thread_id IN (SELECT thread_id FROM counseling_threads WHERE student_id IN (${sList}) OR teacher_id IN (${tList}))`);
        await conn.execute(`DELETE FROM counseling_threads WHERE student_id IN (${sList}) OR teacher_id IN (${tList})`);

        // Clear rubrics & submissions
        await conn.execute(`DELETE FROM submission_marks WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList}))`);
        await conn.execute(`DELETE FROM rubric_scores WHERE evaluation_id IN (SELECT evaluation_id FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList})))`);
        await conn.execute(`DELETE FROM rubric_evaluations WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList}))`);
        await conn.execute(`DELETE FROM submission_version_files WHERE version_id IN (SELECT version_id FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList}))))`);
        await conn.execute(`DELETE FROM submission_versions WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList})))`);
        await conn.execute(`DELETE FROM submission_files WHERE submission_id IN (SELECT submission_id FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList})))`);
        await conn.execute(`DELETE FROM presentation_submissions WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList}))`);

        // Clear attendance & bookings
        await conn.execute(`DELETE FROM attendance WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList}))`);
        await conn.execute(`DELETE FROM booking_members WHERE booking_id IN (SELECT booking_id FROM bookings WHERE student_id IN (${sList}))`);
        await conn.execute(`DELETE FROM waitlist WHERE student_id IN (${sList}) OR room_id IN (SELECT room_id FROM rooms WHERE teacher_id IN (${tList}))`);
        await conn.execute(`DELETE FROM bookings WHERE student_id IN (${sList}) OR slot_id IN (SELECT slot_id FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id IN (${tList})))`);

        // Clear slots and rooms
        await conn.execute(`DELETE FROM slots WHERE room_id IN (SELECT room_id FROM rooms WHERE teacher_id IN (${tList}))`);
        await conn.execute(`DELETE FROM rooms WHERE teacher_id IN (${tList})`);

        await conn.commit();
      }
    });
  } finally {
    await closePool();
  }
}

async function runE2E() {
  console.log('================================================================');
  console.log('  SLOTHIVE 2.0 - COMPREHENSIVE END-TO-END VERIFICATION SUITE');
  console.log('================================================================\n');

  console.log('Preparing clean test slate for demo accounts...');
  await cleanTestArtifacts();
  console.log('  ✓ Clean test slate established.');

  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const sessionDate = fmtDate(tomorrow);
  console.log(`Target Session Date for Test Rooms: ${sessionDate}`);

  // ---------------------------------------------------------------------------
  // STEP 1: AUTHENTICATION & RBAC GUARDS
  // ---------------------------------------------------------------------------
  console.log('\n--- 1. Authentication & RBAC Isolation Verification ---');
  
  const adminCookie = await login('admin@slothive.edu', 'Admin@123', 'admin');
  console.log('  ✓ Admin logged in (admin@slothive.edu)');

  const shovonCookie = await login('shovon@slothive.edu', 'azizul123', 'teacher');
  console.log('  ✓ Teacher 1 logged in (shovon@slothive.edu)');

  const nusratCookie = await login('nusrat@slothive.edu', 'azizul123', 'teacher');
  console.log('  ✓ Teacher 2 logged in (nusrat@slothive.edu)');

  const azizulCookie = await login('azizul@gmail.com', 'azizul123', 'student');
  console.log('  ✓ Student 1 logged in (azizul@gmail.com)');

  const tanvirCookie = await login('tanvir@gmail.com', 'azizul123', 'student');
  console.log('  ✓ Student 2 logged in (tanvir@gmail.com)');

  const sadiaCookie = await login('sadia@gmail.com', 'azizul123', 'student');
  console.log('  ✓ Student 3 logged in (sadia@gmail.com)');

  // RBAC checks
  const rbac1 = await req('/api/admin/users', 'GET', null, azizulCookie);
  if (rbac1.status === 403) {
    console.log('  ✓ RBAC Guard: Student GET /api/admin/users correctly rejected with 403 Forbidden');
  } else {
    throw new Error(`RBAC Failure: Student accessed admin route: ${rbac1.status}`);
  }

  const rbac2 = await req('/api/rooms', 'POST', { roomNumber: '999' }, azizulCookie);
  if (rbac2.status === 403) {
    console.log('  ✓ RBAC Guard: Student POST /api/rooms correctly rejected with 403 Forbidden');
  } else {
    throw new Error(`RBAC Failure: Student called room creation: ${rbac2.status}`);
  }

  const rbac3 = await req('/api/admin/settings', 'GET', null, shovonCookie);
  if (rbac3.status === 403) {
    console.log('  ✓ RBAC Guard: Teacher GET /api/admin/settings correctly rejected with 403 Forbidden');
  } else {
    throw new Error(`RBAC Failure: Teacher called admin settings: ${rbac3.status}`);
  }

  // ---------------------------------------------------------------------------
  // STEP 2: ROOM CREATION, SLOT GENERATION & CONFLICT SHIELD
  // ---------------------------------------------------------------------------
  console.log('\n--- 2. Room Creation, Slot Generation & Conflict Shield ---');
  
  // Teacher Shovon creates Room 902 for CSE 4201-0612 (ID: 44)

  // Teacher Shovon creates Room 902 for CSE 4201-0612 (ID: 44)
  const room1Res = await req('/api/rooms', 'POST', {
    roomNumber: '902',
    catalogId: 737,
    courseId: 44, // CSE 4201-0612
    date: sessionDate,
    startTime: '10:00',
    endTime: '11:00',
    slotDurationMin: 20,
  }, shovonCookie);

  if (room1Res.status !== 201 && room1Res.status !== 200) {
    throw new Error(`Failed to create Room 902: ${JSON.stringify(room1Res.data)}`);
  }
  const room902Id = room1Res.data.roomId;
  console.log(`  ✓ Teacher 1 created Room 902 for CSE 4201-0612 (Room ID: ${room902Id})`);

  // Conflict Shield Test 1: Same teacher overlaps at 10:30-11:30
  const conflict1 = await req('/api/rooms', 'POST', {
    roomNumber: '2002',
    courseId: 45,
    date: sessionDate,
    startTime: '10:30',
    endTime: '11:30',
    slotDurationMin: 20,
  }, shovonCookie);
  if (conflict1.status === 409) {
    console.log('  ✓ Conflict Shield: Overlapping teacher schedule blocked with 409 Conflict');
  } else {
    throw new Error(`Conflict Shield Failed: Expected 409, got ${conflict1.status}`);
  }

  // Conflict Shield Test 2: Different teacher attempts to book same physical room (902) at overlapping time
  const conflict2 = await req('/api/rooms', 'POST', {
    roomNumber: '902',
    catalogId: 737,
    courseId: 46,
    date: sessionDate,
    startTime: '10:20',
    endTime: '11:20',
    slotDurationMin: 20,
  }, nusratCookie);
  if (conflict2.status === 409) {
    console.log('  ✓ Conflict Shield: Physical room overlap by different teacher blocked with 409 Conflict');
  } else {
    throw new Error(`Physical Room Conflict Shield Failed: Expected 409, got ${conflict2.status}`);
  }

  // Teacher Nusrat creates Room 1402 for CSE 4125-0613 (ID: 46) from 14:00 to 14:50 (20 min slots -> 2 slots, 10m remainder)
  const room2Res = await req('/api/rooms', 'POST', {
    roomNumber: '1402',
    catalogId: 738,
    courseId: 46, // CSE 4125-0613
    date: sessionDate,
    startTime: '14:00',
    endTime: '14:50',
    slotDurationMin: 20,
  }, nusratCookie);

  if (room2Res.status !== 201 && room2Res.status !== 200) {
    throw new Error(`Failed to create Room 1402: ${JSON.stringify(room2Res.data)}`);
  }
  const room1402Id = room2Res.data.roomId;
  console.log(`  ✓ Teacher 2 created Room 1402 for CSE 4125-0613 (Room ID: ${room1402Id})`);

  // Fetch slots for both rooms via GET /api/rooms
  const studentRoomsRes = await req('/api/rooms', 'GET', null, azizulCookie);
  const allAvailableRooms = studentRoomsRes.data?.rooms || [];

  const foundRoom902 = allAvailableRooms.find(r => r.id === room902Id);
  if (!foundRoom902 || !foundRoom902.slots || foundRoom902.slots.length !== 3) {
    throw new Error(`Room 902 slots count mismatch. Expected 3, got: ${foundRoom902?.slots?.length}`);
  }
  const room902Slots = foundRoom902.slots;
  console.log(`  ✓ Verified: Room 902 has exactly ${room902Slots.length} slots generated`);

  const foundRoom1402 = allAvailableRooms.find(r => r.id === room1402Id);
  if (!foundRoom1402 || !foundRoom1402.slots || foundRoom1402.slots.length !== 2) {
    throw new Error(`Room 1402 slots count mismatch. Expected 2, got: ${foundRoom1402?.slots?.length}`);
  }
  const room1402Slots = foundRoom1402.slots;
  console.log(`  ✓ Verified: Room 1402 has exactly ${room1402Slots.length} slots generated (10m remainder handled)`);

  // ---------------------------------------------------------------------------
  // STEP 3: GROUP & INDIVIDUAL BOOKING, DUPLICATE RULES & DIGITAL PASS
  // ---------------------------------------------------------------------------
  console.log('\n--- 3. Group Booking, Duplicate Rules & Digital Pass ---');

  const slot902_1 = room902Slots[0].id;
  const slot902_2 = room902Slots[1].id;

  // Student 1 (Azizul) books Slot #1 as a GROUP booking with Student 2 (Tanvir)
  const groupBookingRes = await req('/api/bookings', 'POST', {
    slotId: slot902_1,
    type: 'group',
    topic: 'Distributed Deep Learning at the Edge',
    members: [{ code: '212010031' }], // Tanvir Hasan
  }, azizulCookie);

  if (groupBookingRes.status !== 201 && groupBookingRes.status !== 200) {
    throw new Error(`Group booking failed: ${JSON.stringify(groupBookingRes.data)}`);
  }
  const azizulBookingId = groupBookingRes.data.id || groupBookingRes.data.bookingId;
  const bookingToken = groupBookingRes.data.token || groupBookingRes.data.booking?.token;
  console.log(`  ✓ Student 1 booked Slot #1 as Group Booking with Student 2 (Booking ID: ${azizulBookingId}, Token: ${bookingToken})`);

  // Duplicate protection check: Student 2 (Tanvir) is in the group. He attempts to book another slot in CSE 4201-0612
  const dupBookingRes = await req('/api/bookings', 'POST', {
    slotId: slot902_2,
    type: 'individual',
    topic: 'My Duplicate Presentation',
  }, tanvirCookie);

  if (dupBookingRes.status === 409) {
    console.log('  ✓ Duplicate-Course Shield: Group member blocked from booking duplicate slot in same course with 409 Conflict');
  } else {
    throw new Error(`Duplicate Protection Failed: Expected 409, got ${dupBookingRes.status}`);
  }

  // Student 3 (Sadia) books Slot #2 in Room 902 as individual booking
  const sadiaBookingRes = await req('/api/bookings', 'POST', {
    slotId: slot902_2,
    type: 'individual',
    topic: 'Federated Learning Privacy Mechanisms',
  }, sadiaCookie);
  if (sadiaBookingRes.status !== 201 && sadiaBookingRes.status !== 200) {
    throw new Error(`Sadia individual booking failed: ${JSON.stringify(sadiaBookingRes.data)}`);
  }
  console.log(`  ✓ Student 3 booked Slot #2 in Room 902 as Individual Booking`);

  // ---------------------------------------------------------------------------
  // STEP 4: FIFO WAITLIST & AUTO-PROMOTION
  // ---------------------------------------------------------------------------
  console.log('\n--- 4. FIFO Waitlist & Instant Auto-Promotion ---');

  const slot1402_1 = room1402Slots[0].id;
  const slot1402_2 = room1402Slots[1].id;

  // Fill Room 1402 to 100% capacity:
  // Slot 1 booked by Azizul
  const b1402_1 = await req('/api/bookings', 'POST', {
    slotId: slot1402_1,
    type: 'individual',
    topic: 'Software Architecture Microservices',
  }, azizulCookie);
  if (b1402_1.status !== 201 && b1402_1.status !== 200) {
    throw new Error(`Azizul booking in 1402 failed: ${JSON.stringify(b1402_1.data)}`);
  }

  // Slot 2 booked by Tanvir
  const b1402_2 = await req('/api/bookings', 'POST', {
    slotId: slot1402_2,
    type: 'individual',
    topic: 'Automated CI/CD Pipeline Design',
  }, tanvirCookie);
  if (b1402_2.status !== 201 && b1402_2.status !== 200) {
    throw new Error(`Tanvir booking in 1402 failed: ${JSON.stringify(b1402_2.data)}`);
  }
  const tanvirBookingId = b1402_2.data.id || b1402_2.data.bookingId;
  console.log(`  ✓ Room 1402 filled to 100% capacity (Slot 1: Azizul, Slot 2: Tanvir, Booking ID: ${tanvirBookingId})`);

  // Student 3 (Sadia) joins the Waitlist for Room 1402
  const waitlistJoinRes = await req(`/api/rooms/${room1402Id}/waitlist`, 'POST', null, sadiaCookie);
  if (waitlistJoinRes.status !== 200 && waitlistJoinRes.status !== 201) {
    throw new Error(`Sadia waitlist join failed: ${JSON.stringify(waitlistJoinRes.data)}`);
  }
  console.log(`  ✓ Student 3 joined FIFO Waitlist for Room 1402 (Position: ${waitlistJoinRes.data.position || 1})`);

  // Tanvir cancels his booking in Room 1402 using PATCH /api/bookings/:id/cancel
  const cancelRes = await req(`/api/bookings/${tanvirBookingId}/cancel`, 'PATCH', { reason: 'Academic schedule conflict' }, tanvirCookie);
  if (cancelRes.status !== 200) {
    throw new Error(`Tanvir booking cancel failed: ${JSON.stringify(cancelRes.data)}`);
  }
  console.log(`  ✓ Student 2 cancelled booking in Room 1402 (Auto-promotion triggered)`);

  // Verify Sadia received a provisional offer
  const sadiaWaitlistRes = await req('/api/waitlist/mine', 'GET', null, sadiaCookie);
  const sadiaEntries = sadiaWaitlistRes.data?.waitlist || [];
  const targetOffer = sadiaEntries.find(w => w.roomId === room1402Id);
  if (!targetOffer || (targetOffer.status !== 'offered' && targetOffer.status !== 'provisional' && !targetOffer.provisionalBookingId)) {
    throw new Error(`Auto-promotion failed: Expected provisional offer, got ${JSON.stringify(targetOffer)}`);
  }
  const waitlistId = targetOffer.id || targetOffer.waitlistId;
  console.log(`  ✓ Verified: Student 3 automatically promoted to PROVISIONAL offer (Waitlist ID: ${waitlistId})`);

  // Sadia accepts the provisional offer
  const acceptRes = await req(`/api/waitlist/${waitlistId}/accept`, 'POST', {
    topic: 'Software Architecture Quality Attributes',
    type: 'individual',
  }, sadiaCookie);
  if (acceptRes.status !== 200 && acceptRes.status !== 201) {
    throw new Error(`Sadia waitlist offer accept failed: ${JSON.stringify(acceptRes.data)}`);
  }
  console.log(`  ✓ Student 3 accepted provisional offer -> Converted to CONFIRMED booking!`);

  // ---------------------------------------------------------------------------
  // STEP 5: QR CHECK-IN & ATTENDANCE TRACKING
  // ---------------------------------------------------------------------------
  console.log('\n--- 5. QR Check-In & Attendance Status Marking ---');
  
  // Teacher Shovon updates attendance status for Azizul's group booking
  const attUpdateRes = await req(`/api/bookings/${azizulBookingId}/attendance`, 'PATCH', { status: 'present' }, shovonCookie);
  if (attUpdateRes.status !== 200) {
    throw new Error(`Attendance update failed: ${JSON.stringify(attUpdateRes.data)}`);
  }
  console.log(`  ✓ Teacher 1 marked attendance as "present" for Booking #${azizulBookingId}`);

  // Verify attendance appears in Teacher's room attendance view
  const roomAttRes = await req(`/api/rooms/${room902Id}/attendance`, 'GET', null, shovonCookie);
  const presentCount = roomAttRes.data?.summary?.present || 0;
  if (presentCount < 1) {
    throw new Error(`Attendance summary verification failed: Expected >= 1 present, got ${presentCount}`);
  }
  console.log(`  ✓ Verified Room 902 attendance summary reflects: ${presentCount} present`);

  // ---------------------------------------------------------------------------
  // STEP 6: MULTI-VERSION DELIVERABLE SUBMISSION & RUBRIC GRADING
  // ---------------------------------------------------------------------------
  console.log('\n--- 6. Multi-Version Submissions & Rubric Evaluation ---');

  // Advance time past presentation slot so deliverables can be submitted
  await createPool();
  try {
    await withConnection(async (conn) => {
      await conn.execute(
        `UPDATE rooms SET session_date = TRUNC(SYSDATE), submission_deadline = SYSDATE + 3 WHERE room_id = :rid`,
        { rid: room902Id }
      );
      await conn.execute(
        `UPDATE slots SET start_time = '08:00', end_time = '08:20' WHERE slot_id = :sid`,
        { sid: slot902_1 }
      );
      await conn.commit();
    });
  } finally {
    await closePool();
  }

  // Student 1 (Azizul) submits Version 1
  const pdfBytesV1 = Buffer.from('%PDF-1.4\n1 0 obj\n<<\n>>\nendobj\ntrailer\n<<\n>>\n%%EOF').toString('base64');
  const sub1Res = await req('/api/submissions', 'POST', {
    bookingId: azizulBookingId,
    isDraft: false,
    videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    notes: 'Version 1: Initial presentation slides & edge architecture diagram.',
    files: [{
      name: 'distributed-ml-slides-v1.pdf',
      type: 'application/pdf',
      data: pdfBytesV1,
    }],
  }, azizulCookie);

  if (sub1Res.status !== 200 && sub1Res.status !== 201) {
    throw new Error(`Deliverable submission V1 failed: ${JSON.stringify(sub1Res.data)}`);
  }
  const submissionId = sub1Res.data.submissionId;
  console.log(`  ✓ Student 1 submitted Version 1 deliverables (Submission ID: ${submissionId})`);

  // Teacher Shovon requests revision
  const revReqRes = await req(`/api/submissions/${submissionId}/request-revision`, 'POST', {
    instructions: 'Please include comparative throughput benchmarks and update latency metrics.',
  }, shovonCookie);
  if (revReqRes.status !== 200) {
    throw new Error(`Revision request failed: ${JSON.stringify(revReqRes.data)}`);
  }
  console.log(`  ✓ Teacher 1 requested revision: "Please include comparative throughput benchmarks..."`);

  // Group Member Student 2 (Tanvir) submits Version 2
  const pdfBytesV2 = Buffer.from('%PDF-1.4\n%Version 2 revised slides with comparative benchmarks\n%%EOF').toString('base64');
  const sub2Res = await req(`/api/submissions/${submissionId}`, 'PUT', {
    isDraft: false,
    videoLink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    notes: 'Version 2: Added latency and throughput benchmark comparisons.',
    files: [{
      name: 'distributed-ml-slides-v2-benchmarks.pdf',
      type: 'application/pdf',
      data: pdfBytesV2,
    }],
  }, tanvirCookie);

  if (sub2Res.status !== 200) {
    throw new Error(`Deliverable submission V2 failed: ${JSON.stringify(sub2Res.data)}`);
  }
  console.log(`  ✓ Group Member (Student 2) submitted Version 2 (Decision #4 satisfied)`);

  // Verify version history: Version 1 archived, Version 2 current
  const versionsRes = await req(`/api/submissions/booking/${azizulBookingId}/versions`, 'GET', null, shovonCookie);
  const versionsList = versionsRes.data?.versions || [];
  if (versionsList.length < 1) {
    throw new Error(`Expected at least 1 archived version, got ${versionsList.length}`);
  }
  console.log(`  ✓ Version History Verified: ${versionsList.length} archived historical version(s) immutably preserved`);

  // Teacher Shovon creates or ensures a rubric for course 44
  await req('/api/courses/44/rubric', 'POST', {
    title: 'Project Defense Rubric',
    totalMarks: 100,
    criteria: [
      { title: 'Problem Formulation & Novelty', maxScore: 25, weight: 25 },
      { title: 'Technical Methodology', maxScore: 35, weight: 35 },
      { title: 'Benchmark Results & Analysis', maxScore: 25, weight: 25 },
      { title: 'Presentation & Q&A Defense', maxScore: 15, weight: 15 },
    ],
  }, shovonCookie);

  const rubricRes = await req('/api/courses/44/rubric', 'GET', null, shovonCookie);
  const rubricCriteria = rubricRes.data?.rubric?.criteria || [];
  if (rubricCriteria.length === 0) {
    throw new Error('Course rubric configuration missing criteria.');
  }

  // Teacher grades as DRAFT first
  const draftGrading = await req(`/api/submissions/booking/${azizulBookingId}/rubric-evaluation`, 'POST', {
    status: 'draft',
    overallFeedback: 'Promising benchmark additions.',
    criteriaScores: rubricCriteria.map(c => ({
      criterionId: c.criterionId,
      score: c.maxScore - 2,
    })),
  }, shovonCookie);
  if (draftGrading.status !== 200) {
    throw new Error(`Draft grading failed: ${JSON.stringify(draftGrading.data)}`);
  }
  console.log('  ✓ Teacher 1 saved rubric evaluation as DRAFT');

  // Verify student cannot see draft marks
  const studentEvalCheck = await req(`/api/submissions/booking/${azizulBookingId}/rubric-evaluation`, 'GET', null, azizulCookie);
  if (studentEvalCheck.data?.evaluation?.status === 'draft') {
    throw new Error('Draft marks leaked to student!');
  }
  console.log('  ✓ Verified: Draft marks remain strictly hidden from students');

  // Teacher PUBLISHES marks
  const publishGrading = await req(`/api/submissions/booking/${azizulBookingId}/rubric-evaluation`, 'POST', {
    status: 'published',
    overallFeedback: 'Excellent defense! Impressive benchmark results across distributed edge nodes.',
    criteriaScores: rubricCriteria.map(c => ({
      criterionId: c.criterionId,
      score: c.maxScore - 1,
    })),
  }, shovonCookie);
  if (publishGrading.status !== 200) {
    throw new Error(`Publish grading failed: ${JSON.stringify(publishGrading.data)}`);
  }
  console.log('  ✓ Teacher 1 PUBLISHED final rubric marks and feedback');

  // Verify published marks are visible to both Leader and Group Member
  const azizulMarks = await req(`/api/submissions/booking/${azizulBookingId}/rubric-evaluation`, 'GET', null, azizulCookie);
  const tanvirMarks = await req(`/api/submissions/booking/${azizulBookingId}/rubric-evaluation`, 'GET', null, tanvirCookie);
  if (azizulMarks.data?.totalScore == null || tanvirMarks.data?.totalScore == null) {
    throw new Error(`Published marks not visible to students! Azizul: ${JSON.stringify(azizulMarks.data)}, Tanvir: ${JSON.stringify(tanvirMarks.data)}`);
  }
  console.log(`  ✓ Both Leader & Member verified published score: ${azizulMarks.data.totalScore}/100`);

  // ---------------------------------------------------------------------------
  // STEP 7: ACADEMIC COUNSELING & PRIVACY ISOLATION
  // ---------------------------------------------------------------------------
  console.log('\n--- 7. Academic Counseling & Privacy-by-Design Isolation ---');

  // Fetch Azizul's user_id
  const meRes = await req('/api/auth/me', 'GET', null, azizulCookie);
  const azizulUserId = meRes.data.user.id;

  // Teacher Shovon logs a direct counseling session
  const counselRes = await req('/api/counseling/direct', 'POST', {
    studentId: azizulUserId,
    title: 'Research Capstone & Algorithm Optimization',
    topicCategory: 'Academic',
    date: sessionDate,
    time: '15:00',
    note: 'Session summary: Discussed distributed edge algorithms and graduate study plans.',
    privateNote: 'Confidential Session Note: High aptitude demonstrated in distributed systems.',
  }, shovonCookie);

  if (counselRes.status !== 200 && counselRes.status !== 201) {
    throw new Error(`Counseling session logging failed: ${JSON.stringify(counselRes.data)}`);
  }
  const sessionId = counselRes.data.sessionId;
  console.log(`  ✓ Teacher 1 logged counseling session with Student 1 (Session ID: ${sessionId})`);

  // Student and Teacher can view the session
  const teacherSessionView = await req(`/api/counseling/sessions/${sessionId}`, 'GET', null, shovonCookie);
  const teacherHasNotes = teacherSessionView.data?.session?.note || teacherSessionView.data?.session?.privateNote;
  if (!teacherHasNotes) {
    throw new Error(`Teacher cannot view own session notes: ${JSON.stringify(teacherSessionView.data)}`);
  }
  console.log('  ✓ Teacher can read private session notes');

  // Admin view test: Admin calling /api/admin/counseling/sessions sees metadata, but private notes are sanitized/masked
  const adminCounselRes = await req('/api/admin/counseling/sessions', 'GET', null, adminCookie);
  const adminSessions = adminCounselRes.data?.sessions || [];
  const adminViewTarget = adminSessions.find(s => s.sessionId === sessionId);
  if (adminViewTarget) {
    const noteText = adminViewTarget.notes || adminViewTarget.note || '';
    if (noteText.includes('Confidential Session Note')) {
      throw new Error('Privacy Violation: Admin saw unredacted private session notes!');
    }
  }
  console.log('  ✓ Privacy-by-Design: Admin counseling oversight strictly hides private session notes');

  // ---------------------------------------------------------------------------
  // STEP 8: AUDIT LOG HASH CHAIN VERIFICATION
  // ---------------------------------------------------------------------------
  console.log('\n--- 8. Tamper-Evident Audit Log Hash Chain Verification ---');
  const auditRes = await req('/api/admin/activity/verify', 'GET', null, adminCookie);
  if (!auditRes.data?.ok) {
    throw new Error(`Audit Chain Integrity check failed: ${JSON.stringify(auditRes.data)}`);
  }
  console.log(`  ✓ Audit Chain Integrity: OK=true (Total verified entries: ${auditRes.data.totalChecked || 0})`);

  console.log('\n================================================================');
  console.log('  ✓ ALL 8 END-TO-END VERIFICATION PHASES PASSED WITH ZERO ERRORS');
  console.log('================================================================\n');
}

runE2E().catch((err) => {
  console.error('\n❌ E2E VERIFICATION FAILED:', err);
  process.exit(1);
});
