const { loadEnv } = require('../server/lib/env');
loadEnv();
const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  console.log('Running Migration 11: Add must_change_password to USERS...');
  await createPool();
  await withConnection(async (conn) => {
    try {
      await conn.execute(`ALTER TABLE users ADD (must_change_password NUMBER(1) DEFAULT 0 NOT NULL)`);
      console.log('  ✓ Added must_change_password column to USERS');
    } catch (err) {
      if (err.message.includes('ORA-01430')) {
        console.log('  ! Column must_change_password already exists in USERS');
      } else {
        throw err;
      }
    }
  });
  await closePool();
  console.log('Migration 11 complete.');
}

runMigration().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
