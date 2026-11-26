// One-time cleanup script to wipe all demo, seed, and test data
// and establish a completely clean database slate for live defense.

const fs = require('fs');
const path = require('path');
const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');
const password = require('../server/lib/password');
const securityAnswer = require('../server/lib/securityAnswer');
const { verifyAuditChain } = require('../server/lib/activityLog');

async function cleanUploads() {
  const dirs = [
    path.join(__dirname, '..', 'public', 'uploads', 'avatars'),
    path.join(__dirname, '..', 'public', 'uploads', 'idcards'),
    path.join(__dirname, '..', 'server', 'uploads', 'submissions'),
  ];

  let deletedCount = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir);
    for (const f of files) {
      if (f === '.gitkeep') continue;
      const fullPath = path.join(dir, f);
      try {
        fs.unlinkSync(fullPath);
        deletedCount++;
      } catch (err) {
        console.warn(`Could not delete upload file ${fullPath}:`, err.message);
      }
    }
  }
  console.log(`Cleaned upload files (${deletedCount} dummy files removed).`);
}

async function resetDatabase() {
  console.log('Connecting to Oracle Database...');
  await createPool();

  try {
    await withConnection(async (conn) => {
      console.log('Clearing transactional data in strict foreign-key order...');

      const tablesToClear = [
        'SUBMISSION_MARKS',
        'RUBRIC_SCORES',
        'RUBRIC_EVALUATIONS',
        'RUBRIC_CRITERIA',
        'RUBRICS',
        'SUBMISSION_VERSION_FILES',
        'SUBMISSION_VERSIONS',
        'SUBMISSION_FILES',
        'PRESENTATION_SUBMISSIONS',
        'BOOKING_MEMBERS',
        'ATTENDANCE',
        'WAITLIST',
        'BOOKINGS',
        'SLOTS',
        'BLACKOUT_DATES',
        'ROOMS',
        'FOLLOW_UPS',
        'SESSION_NOTES',
        'COUNSELING_SESSIONS',
        'COUNSELING_THREADS',
        'COUNSELING_UNAVAILABLE_DATES',
        'COUNSELING_AVAILABILITY',
        'FEEDBACK',
        'NOTIFICATIONS',
        'REMINDER_LOG',
        'ANNOUNCEMENTS',
        'TEACHER_COURSES',
        'COURSES',
        'STUDENTS',
        'TEACHERS',
        'SESSIONS',
        'PASSWORD_RESET_TOKENS',
        'ACTIVITY_LOG',
      ];

      for (const table of tablesToClear) {
        try {
          const res = await conn.execute(`DELETE FROM ${table}`);
          console.log(`  ✓ Cleared ${table} (${res.rowsAffected || 0} rows)`);
        } catch (err) {
          console.warn(`  ! Note on clearing ${table}:`, err.message);
        }
      }

      // Point system settings updated_by to admin (1) so non-admin user deletion does not violate FK_SETTINGS_USER
      await conn.execute(`UPDATE SYSTEM_SETTINGS SET UPDATED_BY = 1`);

      // Reset Audit Chain Head to Genesis state
      console.log('Resetting audit chain head to genesis state...');
      await conn.execute(
        `UPDATE AUDIT_CHAIN_HEAD
            SET LAST_HASH = '0000000000000000000000000000000000000000000000000000000000000000',
                LAST_SEQ = 0,
                UPDATED_AT = SYSDATE
          WHERE ID = 1`
      );

      // Clean test rooms from ROOMS_CATALOG and insert 4 clean realistic university rooms
      console.log('Resetting ROOMS_CATALOG to standard campus rooms...');
      await conn.execute(`DELETE FROM ROOMS_CATALOG`);

      const standardRooms = [
        { name: '902', building: 'Academic Building', floor: '9th Floor', cap: 40, type: 'Presentation Room' },
        { name: '1402', building: 'CSE Building', floor: '4th Floor', cap: 35, type: 'Project Defense Lab' },
        { name: '2002', building: 'Main Campus', floor: '2nd Floor', cap: 50, type: 'Seminar Hall' },
        { name: '2004', building: 'Main Campus', floor: '2nd Floor', cap: 45, type: 'Faculty Presentation Room' },
      ];

      for (const r of standardRooms) {
        await conn.execute(
          `INSERT INTO ROOMS_CATALOG (ROOM_NAME, BUILDING, FLOOR, CAPACITY, ROOM_TYPE, IS_ACTIVE, IS_MAINTENANCE)
           VALUES (:name, :building, :floor, :cap, :type, 1, 0)`,
          { name: r.name, building: r.building, floor: r.floor, cap: r.cap, type: r.type }
        );
      }

      // Clean USERS table: delete all except Admin (user_id = 1)
      console.log('Purging non-admin users from USERS table...');
      await conn.execute(`DELETE FROM USERS WHERE USER_ID <> 1`);

      // Ensure clean Admin account state with known password
      console.log('Configuring clean master Admin account...');
      const adminPassHash = password.hash('Admin@123');
      const adminSecAnswerHash = securityAnswer.hashAnswer('1990-01-01');

      const adminUpdate = await conn.execute(
        `UPDATE USERS
            SET FULL_NAME = 'System Administrator',
                EMAIL = 'admin@slothive.edu',
                PASSWORD_HASH = :pwd,
                STATUS = 'active',
                MUST_CHANGE_PASSWORD = 0,
                IS_VERIFIED = 1,
                AVATAR_PATH = NULL,
                AVATAR_INITIALS = 'SA',
                PHONE = '+8801700000000',
                SECURITY_QUESTION_ID = 1,
                CUSTOM_SECURITY_QUESTION = NULL,
                SECURITY_ANSWER_HASH = :secAns,
                RESET_ATTEMPT_COUNT = 0,
                RESET_LOCKED_UNTIL = NULL,
                UPDATED_AT = SYSDATE
          WHERE USER_ID = 1`,
        { pwd: adminPassHash, secAns: adminSecAnswerHash }
      );

      if ((adminUpdate.rowsAffected || 0) === 0) {
        await conn.execute(
          `INSERT INTO USERS (
             USER_ID, ROLE, EMAIL, PASSWORD_HASH, FULL_NAME, STATUS,
             MUST_CHANGE_PASSWORD, IS_VERIFIED, SECURITY_QUESTION_ID, SECURITY_ANSWER_HASH
           ) VALUES (
             1, 'admin', 'admin@slothive.edu', :pwd, 'System Administrator', 'active',
             0, 1, 1, :secAns
           )`,
          { pwd: adminPassHash, secAns: adminSecAnswerHash }
        );
      }

      await conn.commit();
      console.log('Database changes committed successfully.');

      // Verify audit chain
      const auditResult = await verifyAuditChain(conn);
      console.log('Audit chain verification check:', auditResult);
    });

    await cleanUploads();

    console.log('\n======================================================');
    console.log('   SLOTHIVE 2.0 CLEAN SLATE DATABASE RESET COMPLETE   ');
    console.log('======================================================');
    console.log('Active Master Admin Credentials:');
    console.log('  Role:     Admin');
    console.log('  Email:    admin@slothive.edu');
    console.log('  Password: Admin@123');
    console.log('======================================================\n');
  } finally {
    await closePool();
  }
}

resetDatabase().catch((err) => {
  console.error('Fatal error during reset:', err);
  process.exit(1);
});
