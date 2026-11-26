const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Adding marks, feedback, marks_status to presentation_submissions ---');
      for (const col of [
        { name: 'marks', def: 'NUMBER(5, 2)' },
        { name: 'feedback', def: 'CLOB' },
        { name: 'marks_status', def: 'VARCHAR2(20) DEFAULT \'draft\'' },
      ]) {
        try {
          await conn.execute(`ALTER TABLE presentation_submissions ADD (${col.name} ${col.def})`);
          console.log(`✓ Added column ${col.name} to presentation_submissions.`);
        } catch (e) {
          if (e.errorNum === 1430) {
            console.log(`Column ${col.name} already exists.`);
          } else {
            throw e;
          }
        }
      }

      await conn.commit();
      console.log('Migration 19 completed successfully.');
    });
  } finally {
    await closePool();
  }
}

runMigration().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
