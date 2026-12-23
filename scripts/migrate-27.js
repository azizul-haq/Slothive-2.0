// scripts/migrate-27.js
const { loadEnv } = require('../server/lib/env');
loadEnv();
const { createPool, closePool, withConnection, oracledb } = require('../server/db/pool');

function safeAlter(conn, sql, msg) {
  return conn.execute(sql).then(() => console.log('✓ ' + msg)).catch((e) => {
    if (e.errorNum === 1430 || e.errorNum === 955 || e.errorNum === 2264 || e.errorNum === 2261) {
      console.log('• Already exists: ' + msg);
    } else { throw e; }
  });
}

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      // Rooms
      await safeAlter(conn, `ALTER TABLE rooms ADD (semester VARCHAR2(30) DEFAULT 'Fall 2026')`, 'rooms.semester');
      await safeAlter(conn, `ALTER TABLE rooms ADD (exam_type VARCHAR2(10) DEFAULT 'FINAL')`, 'rooms.exam_type');
      await safeAlter(conn, `ALTER TABLE rooms ADD (presentation_mode VARCHAR2(20) DEFAULT 'IN_PERSON')`, 'rooms.presentation_mode');
      await safeAlter(conn, `ALTER TABLE rooms ADD (submission_deadline TIMESTAMP)`, 'rooms.submission_deadline');
      await safeAlter(conn, `ALTER TABLE rooms MODIFY (start_time NULL, end_time NULL)`, 'rooms nullable time');
      // submissions
      await safeAlter(conn, `ALTER TABLE presentation_submissions ADD (video_url VARCHAR2(500))`, 'submissions.video_url');
      await safeAlter(conn, `ALTER TABLE presentation_submissions ADD (video_platform VARCHAR2(20))`, 'submissions.video_platform');
      // backfill deadline
      await conn.execute(`UPDATE rooms SET submission_deadline = SYSTIMESTAMP + INTERVAL '7' DAY WHERE submission_deadline IS NULL`);
      await conn.commit();
      console.log('\nMigration 27 completed.');
    });
  } catch (err) { console.error(err); process.exit(1); }
  finally { await closePool(); }
}
runMigration();
