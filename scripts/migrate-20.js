const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Adding cancellation columns to BOOKINGS table ---');
      const cols = [
        { name: 'cancellation_reason', def: 'VARCHAR2(500)' },
        { name: 'cancelled_by', def: 'NUMBER(10)' },
        { name: 'cancelled_at', def: 'TIMESTAMP' },
      ];

      for (const col of cols) {
        try {
          await conn.execute(`ALTER TABLE bookings ADD (${col.name} ${col.def})`);
          console.log(`✓ Added column ${col.name} to bookings.`);
        } catch (e) {
          if (e.errorNum === 1430) {
            console.log(`Column ${col.name} already exists on bookings.`);
          } else {
            throw e;
          }
        }
      }

      await conn.commit();
      console.log('Migration 20 completed successfully.');
    });
  } finally {
    await closePool();
  }
}

runMigration().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
