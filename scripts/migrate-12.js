const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      // 1. Ensure is_verified column in USERS
      const checkUsersCol = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_tab_cols WHERE table_name = 'USERS' AND column_name = 'IS_VERIFIED'`
      );
      if (Number(checkUsersCol.rows[0].CNT) === 0) {
        console.log('Adding is_verified to USERS...');
        await conn.execute(`ALTER TABLE users ADD (is_verified NUMBER(1) DEFAULT 0 NOT NULL)`);
        await conn.execute(`UPDATE users SET is_verified = 1 WHERE role IN ('teacher', 'admin')`);
        await conn.commit();
        console.log('Added is_verified to USERS.');
      } else {
        console.log('is_verified already exists on USERS.');
      }

      // 2. Ensure verification columns in STUDENTS
      const checkStudentsCol = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_tab_cols WHERE table_name = 'STUDENTS' AND column_name = 'VERIFICATION_STATUS'`
      );
      if (Number(checkStudentsCol.rows[0].CNT) === 0) {
        console.log('Adding verification columns to STUDENTS...');
        await conn.execute(`
          ALTER TABLE students ADD (
            verification_status VARCHAR2(10) DEFAULT 'pending' NOT NULL,
            verification_note   VARCHAR2(255),
            verified_by         NUMBER(10),
            verified_at         TIMESTAMP,
            CONSTRAINT chk_students_verif_status CHECK (verification_status IN ('pending', 'approved', 'rejected')),
            CONSTRAINT fk_students_verified_by FOREIGN KEY (verified_by) REFERENCES users(user_id)
          )
        `);
        await conn.commit();
        console.log('Added verification columns to STUDENTS.');
      } else {
        console.log('verification_status already exists on STUDENTS.');
      }
    });
    console.log('Migration 12 completed successfully.');
  } finally {
    await closePool();
  }
}

runMigration()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Migration 12 failed:', err);
    process.exit(1);
  });
