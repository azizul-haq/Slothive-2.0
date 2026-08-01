// Creates the demo accounts referenced in db/04_seed_data.sql, with correctly
// hashed passwords + security answers.
//
// Usage:  node scripts/seed-users.js
const oracledb = require('oracledb');

const { loadEnv } = require('../server/lib/env');
const { createPool, closePool, withConnection } = require('../server/db/pool');
const password = require('../server/lib/password');
const securityAnswer = require('../server/lib/securityAnswer');

loadEnv();

const DEMO_USERS = [
  {
    role: 'admin', email: 'admin@slothive.edu', fullName: 'System Admin',
    plainPassword: 'Admin@123', securityQuestionText: 'What is your favorite place?', plainAnswer: 'Dhaka',
  },
  {
    role: 'teacher', email: 'shobon.ahmed@slothive.edu', fullName: 'Prof. Shobon Ahmed',
    teacherCode: 'TCH-2024-001', department: 'CSE',
    plainPassword: 'Teacher@123', securityQuestionText: 'What was the name of your first school?', plainAnswer: 'Dhaka Residential Model College',
  },
  {
    role: 'student', email: 'azizul.haque@slothive.edu', fullName: 'Azizul Haque',
    studentCode: '221-15-4501', batch: '28', department: 'CSE',
    plainPassword: 'Student@123', securityQuestionText: 'What is your favorite food?', plainAnswer: 'Biryani',
  },
  {
    role: 'student', email: 'rahim.uddin@slothive.edu', fullName: 'Rahim Uddin',
    studentCode: '221-15-4502', batch: '28', department: 'CSE',
    plainPassword: 'Student@123', securityQuestionText: 'What is your favorite teacher\'s name?', plainAnswer: 'Prof. Shobon Ahmed',
  },
];

async function run() {
  await createPool();
  await withConnection(async (conn) => {
    for (const u of DEMO_USERS) {
      const existing = await conn.execute(`SELECT user_id FROM users WHERE LOWER(email) = LOWER(:e)`, { e: u.email });
      if (existing.rows.length > 0) { console.log(`Skipping ${u.email} (already exists)`); continue; }

      const q = await conn.execute(`SELECT question_id FROM security_questions WHERE question_text = :t`, { t: u.securityQuestionText });
      const questionId = q.rows[0].QUESTION_ID;

      const insert = await conn.execute(
        `INSERT INTO users (role, email, password_hash, full_name, status, security_question_id, security_answer_hash)
         VALUES (:role, :email, :hash, :fullName, 'active', :qid, :ahash)
         RETURNING user_id INTO :outId`,
        {
          role: u.role, email: u.email, hash: password.hash(u.plainPassword), fullName: u.fullName,
          qid: questionId, ahash: securityAnswer.hashAnswer(u.plainAnswer),
          outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        }
      );
      const userId = insert.outBinds.outId[0];

      if (u.role === 'student') {
        await conn.execute(
          `INSERT INTO students (student_id, student_code, batch, department) VALUES (:id, :code, :batch, :dept)`,
          { id: userId, code: u.studentCode, batch: u.batch, dept: u.department }
        );
      } else if (u.role === 'teacher') {
        await conn.execute(
          `INSERT INTO teachers (teacher_id, teacher_code, department) VALUES (:id, :code, :dept)`,
          { id: userId, code: u.teacherCode, dept: u.department }
        );
      }
      console.log(`Created ${u.role} ${u.email} (id ${userId})`);
    }
    await conn.commit();
  });
  await closePool();
}

run().catch((err) => { console.error(err); process.exit(1); });
