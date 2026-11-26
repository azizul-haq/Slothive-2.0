// One-time seed script to populate SlotHive 2.0 Oracle database with
// real-world courses, faculty teachers, and verified students for live defense testing.

const path = require('path');
const { loadEnv } = require('../server/lib/env');
loadEnv();

const oracledb = require('oracledb');
const { createPool, closePool, withConnection } = require('../server/db/pool');
const password = require('../server/lib/password');
const securityAnswer = require('../server/lib/securityAnswer');
const { verifyAuditChain } = require('../server/lib/activityLog');

async function seed() {
  console.log('Connecting to Oracle Database...');
  await createPool();

  try {
    await withConnection(async (conn) => {
      console.log('1. Fetching active security question...');
      const sqResult = await conn.execute(
        `SELECT question_id FROM security_questions WHERE is_active = 1 ORDER BY question_id ASC`
      );
      const securityQuestionId = sqResult.rows[0]?.QUESTION_ID || 1;
      console.log(`Using Security Question ID: ${securityQuestionId}`);

      const COMMON_PASSWORD = 'azizul123';
      const passwordHash = password.hash(COMMON_PASSWORD);
      const answerHash = securityAnswer.hashAnswer('dhaka');

      // ------------------------------------------------------------------
      // 1. COURSES
      // ------------------------------------------------------------------
      console.log('\n2. Seeding Courses...');
      const coursesToSeed = [
        { code: 'CSE 4201-0612', name: 'Data Mining and Machine Learning', dept: 'CSE' },
        { code: 'CSE 4229-0613', name: 'Artificial Intelligence', dept: 'CSE' },
        { code: 'CSE 4125-0613', name: 'Software Engineering', dept: 'CSE' },
      ];

      const courseIdMap = {};

      for (const c of coursesToSeed) {
        const existing = await conn.execute(
          `SELECT course_id FROM courses WHERE UPPER(TRIM(course_code)) = UPPER(TRIM(:code))`,
          { code: c.code }
        );

        if (existing.rows.length > 0) {
          const cid = existing.rows[0].COURSE_ID;
          await conn.execute(
            `UPDATE courses
                SET course_name = :name,
                    department = :dept,
                    is_deleted = 0
              WHERE course_id = :cid`,
            { name: c.name, dept: c.dept, cid }
          );
          courseIdMap[c.code] = cid;
          console.log(`   Updated course: [${c.code}] ${c.name} (ID: ${cid})`);
        } else {
          const insertRes = await conn.execute(
            `INSERT INTO courses (course_code, course_name, department, is_deleted)
             VALUES (:code, :name, :dept, 0)
             RETURNING course_id INTO :outId`,
            {
              code: c.code,
              name: c.name,
              dept: c.dept,
              outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
            }
          );
          const cid = insertRes.outBinds.outId[0];
          courseIdMap[c.code] = cid;
          console.log(`   Inserted course: [${c.code}] ${c.name} (ID: ${cid})`);
        }
      }

      // ------------------------------------------------------------------
      // 2. TEACHERS
      // ------------------------------------------------------------------
      console.log('\n3. Seeding Teachers & Course Mappings...');
      const teachersToSeed = [
        {
          fullName: 'Shovon Ahmed',
          email: 'shovon@slothive.edu',
          teacherCode: 'TCH-CSE-01',
          designation: 'Assistant Professor',
          department: 'CSE',
          courses: ['CSE 4201-0612', 'CSE 4229-0613'],
        },
        {
          fullName: 'Nusrat Jahan',
          email: 'nusrat@slothive.edu',
          teacherCode: 'TCH-CSE-02',
          designation: 'Lecturer',
          department: 'CSE',
          courses: ['CSE 4125-0613'],
        },
      ];

      for (const t of teachersToSeed) {
        const existingUser = await conn.execute(
          `SELECT user_id FROM users WHERE LOWER(email) = LOWER(:email)`,
          { email: t.email }
        );

        let teacherUserId;
        if (existingUser.rows.length > 0) {
          teacherUserId = existingUser.rows[0].USER_ID;
          await conn.execute(
            `UPDATE users
                SET full_name = :fullName,
                    password_hash = :passwordHash,
                    role = 'teacher',
                    status = 'active',
                    is_verified = 1,
                    must_change_password = 0,
                    security_question_id = :sqId,
                    security_answer_hash = :answerHash
              WHERE user_id = :userId`,
            {
              fullName: t.fullName,
              passwordHash,
              sqId: securityQuestionId,
              answerHash,
              userId: teacherUserId,
            }
          );

          const existingT = await conn.execute(
            `SELECT teacher_id FROM teachers WHERE teacher_id = :userId`,
            { userId: teacherUserId }
          );
          if (existingT.rows.length > 0) {
            await conn.execute(
              `UPDATE teachers
                  SET teacher_code = :tCode,
                      department = :tDept,
                      designation = :tDesig
                WHERE teacher_id = :userId`,
              { tCode: t.teacherCode, tDept: t.department, tDesig: t.designation, userId: teacherUserId }
            );
          } else {
            await conn.execute(
              `INSERT INTO teachers (teacher_id, teacher_code, department, designation)
               VALUES (:userId, :tCode, :tDept, :tDesig)`,
              { userId: teacherUserId, tCode: t.teacherCode, tDept: t.department, tDesig: t.designation }
            );
          }
          console.log(`   Updated teacher: ${t.fullName} (${t.email}, ID: ${teacherUserId})`);
        } else {
          // Clear any conflicting teacher_code
          await conn.execute(`DELETE FROM teachers WHERE teacher_code = :tCode`, { tCode: t.teacherCode });

          const insertUser = await conn.execute(
            `INSERT INTO users (
               role, email, password_hash, full_name, status, is_verified, must_change_password,
               security_question_id, security_answer_hash
             ) VALUES (
               'teacher', :email, :passwordHash, :fullName, 'active', 1, 0,
               :sqId, :answerHash
             ) RETURNING user_id INTO :outId`,
            {
              email: t.email,
              passwordHash,
              fullName: t.fullName,
              sqId: securityQuestionId,
              answerHash,
              outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
            }
          );
          teacherUserId = insertUser.outBinds.outId[0];

          await conn.execute(
            `INSERT INTO teachers (teacher_id, teacher_code, department, designation)
             VALUES (:userId, :tCode, :tDept, :tDesig)`,
            { userId: teacherUserId, tCode: t.teacherCode, tDept: t.department, tDesig: t.designation }
          );
          console.log(`   Inserted teacher: ${t.fullName} (${t.email}, ID: ${teacherUserId})`);
        }

        // Map teacher courses in TEACHER_COURSES
        await conn.execute(`DELETE FROM teacher_courses WHERE teacher_id = :userId`, { userId: teacherUserId });
        for (const code of t.courses) {
          const cid = courseIdMap[code];
          if (cid) {
            await conn.execute(
              `INSERT INTO teacher_courses (teacher_id, course_id) VALUES (:userId, :courseId)`,
              { userId: teacherUserId, courseId: cid }
            );
            console.log(`     Mapped to course [${code}] (ID: ${cid})`);
          }
        }
      }

      // ------------------------------------------------------------------
      // 3. STUDENTS
      // ------------------------------------------------------------------
      console.log('\n4. Seeding Students...');
      const studentsToSeed = [
        {
          studentCode: '212010030',
          fullName: 'Azizul Haque',
          email: 'azizul@gmail.com',
          batch: '212',
          department: 'CSE',
        },
        {
          studentCode: '212010031',
          fullName: 'Tanvir Hasan',
          email: 'tanvir@gmail.com',
          batch: '212',
          department: 'CSE',
        },
        {
          studentCode: '212010032',
          fullName: 'Sadia Islam',
          email: 'sadia@gmail.com',
          batch: '212',
          department: 'CSE',
        },
      ];

      for (const s of studentsToSeed) {
        const existingUser = await conn.execute(
          `SELECT user_id FROM users WHERE LOWER(email) = LOWER(:email)`,
          { email: s.email }
        );

        let studentUserId;
        if (existingUser.rows.length > 0) {
          studentUserId = existingUser.rows[0].USER_ID;
          await conn.execute(
            `UPDATE users
                SET full_name = :fullName,
                    password_hash = :passwordHash,
                    role = 'student',
                    status = 'active',
                    is_verified = 1,
                    must_change_password = 0,
                    security_question_id = :sqId,
                    security_answer_hash = :answerHash
              WHERE user_id = :userId`,
            {
              fullName: s.fullName,
              passwordHash,
              sqId: securityQuestionId,
              answerHash,
              userId: studentUserId,
            }
          );

          const existingS = await conn.execute(
            `SELECT student_id FROM students WHERE student_id = :userId`,
            { userId: studentUserId }
          );
          if (existingS.rows.length > 0) {
            await conn.execute(
              `UPDATE students
                  SET student_code = :sCode,
                      batch = :sBatch,
                      department = :sDept,
                      verification_status = 'approved',
                      verified_at = SYSTIMESTAMP,
                      verified_by = 1
                WHERE student_id = :userId`,
              { sCode: s.studentCode, sBatch: s.batch, sDept: s.department, userId: studentUserId }
            );
          } else {
            await conn.execute(
              `INSERT INTO students (student_id, student_code, batch, department, verification_status, verified_at, verified_by)
               VALUES (:userId, :sCode, :sBatch, :sDept, 'approved', SYSTIMESTAMP, 1)`,
              { userId: studentUserId, sCode: s.studentCode, sBatch: s.batch, sDept: s.department }
            );
          }
          console.log(`   Updated student: ${s.fullName} (${s.email}, Code: ${s.studentCode}, ID: ${studentUserId})`);
        } else {
          // Clear any conflicting student_code
          await conn.execute(`DELETE FROM students WHERE student_code = :sCode`, { sCode: s.studentCode });

          const insertUser = await conn.execute(
            `INSERT INTO users (
               role, email, password_hash, full_name, status, is_verified, must_change_password,
               security_question_id, security_answer_hash
             ) VALUES (
               'student', :email, :passwordHash, :fullName, 'active', 1, 0,
               :sqId, :answerHash
             ) RETURNING user_id INTO :outId`,
            {
              email: s.email,
              passwordHash,
              fullName: s.fullName,
              sqId: securityQuestionId,
              answerHash,
              outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
            }
          );
          studentUserId = insertUser.outBinds.outId[0];

          await conn.execute(
            `INSERT INTO students (student_id, student_code, batch, department, verification_status, verified_at, verified_by)
             VALUES (:userId, :sCode, :sBatch, :sDept, 'approved', SYSTIMESTAMP, 1)`,
            { userId: studentUserId, sCode: s.studentCode, sBatch: s.batch, sDept: s.department }
          );
          console.log(`   Inserted student: ${s.fullName} (${s.email}, Code: ${s.studentCode}, ID: ${studentUserId})`);
        }
      }

      await conn.commit();
      console.log('\n--- ALL SEED DATA COMMITTED SUCCESSFULLY ---');

      // ------------------------------------------------------------------
      // 4. VERIFY AUDIT CHAIN INTEGRITY
      // ------------------------------------------------------------------
      console.log('\n5. Verifying Audit Log Hash Chain Integrity...');
      const auditResult = await verifyAuditChain(conn);
      console.log(`   Audit Chain Status: OK=${auditResult.ok}, Entries=${auditResult.totalChecked || 0}`);
      if (!auditResult.ok) {
        throw new Error(`Audit chain verification failed: ${auditResult.reason}`);
      }
    });
  } finally {
    await closePool();
    console.log('Database pool closed.');
  }
}

seed().catch((err) => {
  console.error('Seed script failed:', err);
  process.exit(1);
});
