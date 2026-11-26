const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Extending BOOKINGS table for provisional offers ---');
      try {
        await conn.execute(`ALTER TABLE bookings ADD (offer_expires_at TIMESTAMP)`);
        console.log('✓ Added offer_expires_at column to bookings.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('offer_expires_at column already exists in bookings.');
        } else {
          console.error('Note on offer_expires_at:', e.message);
        }
      }

      try {
        await conn.execute(`ALTER TABLE bookings MODIFY (token NULL)`);
        console.log('✓ Modified bookings.token to be nullable for provisional bookings.');
      } catch (e) {
        console.log('Note on bookings.token modify:', e.message);
      }

      console.log('--- Step 2: Dropping plain unique constraint on WAITLIST ---');
      try {
        await conn.execute(`ALTER TABLE waitlist DROP CONSTRAINT uq_waitlist_room_student`);
        console.log('✓ Dropped constraint uq_waitlist_room_student.');
      } catch (e) {
        if (e.errorNum === 2443) {
          console.log('Constraint uq_waitlist_room_student does not exist.');
        } else {
          console.log('Note on dropping constraint:', e.message);
        }
      }

      try {
        await conn.execute(`DROP INDEX uq_waitlist_room_student`);
        console.log('✓ Dropped index uq_waitlist_room_student.');
      } catch (e) {
        if (e.errorNum === 1418) {
          console.log('Index uq_waitlist_room_student does not exist.');
        } else {
          console.log('Note on dropping index:', e.message);
        }
      }

      console.log('--- Step 3: Creating unique function-based index uq_active_waitlist ---');
      try {
        await conn.execute(`DROP INDEX uq_active_waitlist`);
      } catch (e) {
        // ignore if didn't exist
      }

      try {
        await conn.execute(`
          CREATE UNIQUE INDEX uq_active_waitlist ON waitlist (
            CASE WHEN status IN ('waiting', 'offered') THEN room_id END,
            CASE WHEN status IN ('waiting', 'offered') THEN student_id END
          )
        `);
        console.log('✓ Created unique index uq_active_waitlist for active waitlist entries.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('uq_active_waitlist already exists.');
        } else {
          throw e;
        }
      }

      console.log('--- Step 4: Widening WAITLIST status check constraint ---');
      try {
        await conn.execute(`ALTER TABLE waitlist DROP CONSTRAINT chk_waitlist_status`);
        console.log('✓ Dropped old chk_waitlist_status constraint.');
      } catch (e) {
        console.log('Note dropping chk_waitlist_status:', e.message);
      }

      try {
        await conn.execute(`
          ALTER TABLE waitlist ADD CONSTRAINT chk_waitlist_status 
          CHECK (status IN ('waiting', 'offered', 'accepted', 'expired', 'cancelled', 'left'))
        `);
        console.log('✓ Added expanded chk_waitlist_status constraint including left.');
      } catch (e) {
        throw e;
      }

      await conn.commit();
      console.log('✓ Migration 23 completed successfully!');
    });
  } catch (err) {
    console.error('Migration 23 failed:', err);
    process.exit(1);
  } finally {
    await closePool();
  }
}

runMigration();
