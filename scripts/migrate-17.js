const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Duplicate active bookings check ---');
      const dupeCheck = await conn.execute(
        `SELECT slot_id, COUNT(*) AS cnt
           FROM bookings
          WHERE status <> 'cancelled'
          GROUP BY slot_id
         HAVING COUNT(*) > 1`
      );
      if (dupeCheck.rows.length > 0) {
        console.error('Offenders found:', dupeCheck.rows);
        throw new Error(`ABORT: Found ${dupeCheck.rows.length} slot(s) with duplicate active bookings.`);
      }
      console.log('✓ Zero duplicate active bookings found.');

      console.log('--- Step 2: Unique function-based index on active bookings ---');
      try {
        await conn.execute(`ALTER TABLE bookings DROP CONSTRAINT uq_bookings_slot`);
        console.log('Dropped constraint uq_bookings_slot.');
      } catch (e) {
        // ignore if not found
      }
      try {
        await conn.execute(`DROP INDEX uq_bookings_slot`);
        console.log('Dropped index uq_bookings_slot.');
      } catch (e) {
        // ignore if not found
      }
      try {
        await conn.execute(`DROP INDEX uq_active_slot_booking`);
        console.log('Dropped index uq_active_slot_booking.');
      } catch (e) {
        // ignore if not found
      }
      try {
        await conn.execute(
          `CREATE UNIQUE INDEX uq_active_booking_slot ON bookings (CASE WHEN status <> 'cancelled' THEN slot_id END)`
        );
        console.log('✓ Created unique index uq_active_booking_slot.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('uq_active_booking_slot already exists.');
        } else {
          throw e;
        }
      }

      console.log('--- Step 3: ROOMS_CATALOG table and columns ---');
      // Check if rooms_catalog exists
      const catTableCheck = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_tables WHERE table_name = 'ROOMS_CATALOG'`
      );
      if (Number(catTableCheck.rows[0].CNT) === 0) {
        await conn.execute(`
          CREATE TABLE rooms_catalog (
            room_id         NUMBER(10) PRIMARY KEY,
            catalog_id      NUMBER(10),
            room_number     VARCHAR2(50) NOT NULL UNIQUE,
            room_name       VARCHAR2(50),
            building        VARCHAR2(100) DEFAULT 'Academic Building' NOT NULL,
            floor           VARCHAR2(20) DEFAULT '1st Floor' NOT NULL,
            capacity        NUMBER(4) DEFAULT 40 NOT NULL,
            department_id   NUMBER(10),
            room_type       VARCHAR2(50) DEFAULT 'Presentation Room' NOT NULL,
            equipment       VARCHAR2(255),
            is_active       NUMBER(1) DEFAULT 1 NOT NULL,
            is_maintenance  NUMBER(1) DEFAULT 0 NOT NULL,
            created_at      TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
          )
        `);
        console.log('Created table rooms_catalog.');
      } else {
        console.log('rooms_catalog already exists, ensuring all columns present...');
        const colsRes = await conn.execute(
          `SELECT column_name FROM user_tab_cols WHERE table_name = 'ROOMS_CATALOG'`
        );
        const existingCols = new Set(colsRes.rows.map((r) => r.COLUMN_NAME));

        const addCol = async (colName, colDef) => {
          if (!existingCols.has(colName)) {
            console.log(`Adding column ${colName} to rooms_catalog...`);
            await conn.execute(`ALTER TABLE rooms_catalog ADD (${colDef})`);
          }
        };

        await addCol('ROOM_ID', 'room_id NUMBER(10)');
        await addCol('ROOM_NUMBER', 'room_number VARCHAR2(50)');
        await addCol('DEPARTMENT_ID', 'department_id NUMBER(10)');
        await addCol('ROOM_TYPE', `room_type VARCHAR2(50) DEFAULT 'Presentation Room'`);
        await addCol('EQUIPMENT', 'equipment VARCHAR2(255)');
        await addCol('IS_MAINTENANCE', 'is_maintenance NUMBER(1) DEFAULT 0');
      }

      // Check sequence
      const seqCheck = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_sequences WHERE sequence_name = 'SEQ_ROOMS_CATALOG'`
      );
      if (Number(seqCheck.rows[0].CNT) === 0) {
        await conn.execute(`CREATE SEQUENCE seq_rooms_catalog START WITH 1 INCREMENT BY 1 NOCACHE`);
      }

      // Sync room_id / catalog_id, room_number / room_name
      await conn.execute(`
        UPDATE rooms_catalog
           SET room_id = catalog_id
         WHERE room_id IS NULL AND catalog_id IS NOT NULL
      `);
      await conn.execute(`
        UPDATE rooms_catalog
           SET catalog_id = room_id
         WHERE catalog_id IS NULL AND room_id IS NOT NULL
      `);
      await conn.execute(`
        UPDATE rooms_catalog
           SET room_number = room_name
         WHERE room_number IS NULL AND room_name IS NOT NULL
      `);
      await conn.execute(`
        UPDATE rooms_catalog
           SET room_name = room_number
         WHERE room_name IS NULL AND room_number IS NOT NULL
      `);
      await conn.execute(`
        UPDATE rooms_catalog
           SET room_type = 'Presentation Room'
         WHERE room_type IS NULL
      `);
      await conn.execute(`
        UPDATE rooms_catalog
           SET is_maintenance = 0
         WHERE is_maintenance IS NULL
      `);
      await conn.commit();

      // Ensure room_number unique constraint
      try {
        await conn.execute(`ALTER TABLE rooms_catalog ADD CONSTRAINT uq_rooms_cat_num UNIQUE (room_number)`);
      } catch (e) {
        // already exists
      }

      // Create or replace trigger
      await conn.execute(`
        CREATE OR REPLACE TRIGGER trg_rooms_catalog_bi
        BEFORE INSERT ON rooms_catalog FOR EACH ROW
        BEGIN
          IF :NEW.room_id IS NULL AND :NEW.catalog_id IS NULL THEN
            :NEW.room_id := seq_rooms_catalog.NEXTVAL;
            :NEW.catalog_id := :NEW.room_id;
          ELSIF :NEW.room_id IS NULL THEN
            :NEW.room_id := :NEW.catalog_id;
          ELSIF :NEW.catalog_id IS NULL THEN
            :NEW.catalog_id := :NEW.room_id;
          END IF;

          IF :NEW.room_number IS NULL AND :NEW.room_name IS NOT NULL THEN
            :NEW.room_number := :NEW.room_name;
          ELSIF :NEW.room_name IS NULL AND :NEW.room_number IS NOT NULL THEN
            :NEW.room_name := :NEW.room_number;
          END IF;

          IF :NEW.room_type IS NULL THEN
            :NEW.room_type := 'Presentation Room';
          END IF;

          IF :NEW.is_maintenance IS NULL THEN
            :NEW.is_maintenance := 0;
          END IF;
        END;
      `);

      // Backfill rooms_catalog from distinct room numbers in rooms
      await conn.execute(`
        INSERT INTO rooms_catalog (room_number, room_name, building, floor, capacity, room_type, is_active, is_maintenance)
        SELECT DISTINCT r.room_number, r.room_number, 'Academic Building', '1st Floor', 40, 'Presentation Room', 1, 0
          FROM rooms r
         WHERE r.room_number IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM rooms_catalog rc
              WHERE LOWER(rc.room_number) = LOWER(r.room_number)
                 OR LOWER(rc.room_name) = LOWER(r.room_number)
           )
      `);
      await conn.commit();

      await conn.execute(`
        UPDATE rooms_catalog
           SET room_id = catalog_id
         WHERE room_id IS NULL
      `);
      await conn.commit();

      // Add catalog_room_id FK to rooms table
      const roomsColsRes = await conn.execute(
        `SELECT column_name FROM user_tab_cols WHERE table_name = 'ROOMS'`
      );
      const existingRoomsCols = new Set(roomsColsRes.rows.map((r) => r.COLUMN_NAME));
      if (!existingRoomsCols.has('CATALOG_ROOM_ID')) {
        await conn.execute(`ALTER TABLE rooms ADD (catalog_room_id NUMBER(10) REFERENCES rooms_catalog(catalog_id))`);
        console.log('Added column catalog_room_id to rooms.');
      }

      // Backfill catalog_room_id and catalog_id
      await conn.execute(`
        UPDATE rooms r
           SET r.catalog_room_id = (
             SELECT rc.catalog_id 
               FROM rooms_catalog rc 
              WHERE LOWER(rc.room_number) = LOWER(r.room_number)
                 OR LOWER(rc.room_name) = LOWER(r.room_number)
                 OR rc.catalog_id = r.catalog_id
                 OR rc.room_id = r.catalog_id
           )
         WHERE r.catalog_room_id IS NULL
      `);

      await conn.execute(`
        UPDATE rooms r
           SET r.catalog_id = r.catalog_room_id
         WHERE r.catalog_id IS NULL
      `);
      await conn.commit();

      // Verify zero nulls
      const nullsRes = await conn.execute(`SELECT COUNT(*) AS cnt FROM rooms WHERE catalog_room_id IS NULL`);
      const nullCount = Number(nullsRes.rows[0].CNT);
      if (nullCount > 0) {
        throw new Error(`ABORT: Cannot make catalog_room_id NOT NULL; ${nullCount} NULLs remain.`);
      }
      console.log('✓ Zero nulls in rooms.catalog_room_id. Setting NOT NULL constraint...');
      try {
        await conn.execute(`ALTER TABLE rooms MODIFY (catalog_room_id NOT NULL)`);
        console.log('✓ catalog_room_id set to NOT NULL.');
      } catch (e) {
        if (e.errorNum === 1442) {
          console.log('catalog_room_id is already NOT NULL.');
        } else {
          throw e;
        }
      }

      console.log('--- Step 4: Seed System Settings ---');
      const settingsToSeed = [
        ['MAX_GROUP_SIZE', '5', 'int', 1, 20, 'Maximum number of students permitted in a group presentation booking (including the group leader).'],
        ['MIN_SLOT_MINUTES', '10', 'int', 5, 120, 'Minimum allowed duration for an individual presentation slot (in minutes).'],
        ['CANCEL_DEADLINE_HOURS', '2', 'int', 0, 72, 'Hours before presentation start time by which a student must cancel their booking.'],
        ['CHECKIN_WINDOW_MINUTES', '30', 'int', 5, 240, 'Minutes around slot start time during which presentation check-in is allowed.'],
        ['MAX_UPLOAD_MB', '20', 'int', 1, 100, 'Maximum allowed file size (in megabytes) for individual presentation file uploads.'],
        ['DEFAULT_DEADLINE_DAYS', '3', 'int', 1, 30, 'Default submission deadline offset (in days) after the presentation session date.'],
        ['MAX_REVISIONS', '3', 'int', 1, 20, 'Maximum number of submission revisions allowed per presentation booking.'],
        ['WAITLIST_OFFER_HOURS', '2', 'int', 1, 24, 'Offer window (hours) for promoted waitlisted students before expiring and passing to the next student.'],
        ['MAX_APPOINTMENTS_PER_WEEK', '3', 'int', 1, 20, 'Maximum number of active counselling appointments a student can request per week.'],
        ['COUNSELLING_DEFAULT_MINUTES', '30', 'int', 10, 120, 'Default session duration (in minutes) for teacher counselling appointments.'],
        ['FOLLOWUP_OVERDUE_DAYS', '7', 'int', 1, 60, 'Days after counselling session follow-up due date before it is flagged as overdue.'],
        ['LOGIN_MAX_ATTEMPTS', '15', 'int', 3, 100, 'Maximum failed login attempts allowed within the rate-limiting window before temporary lockout.'],
        ['LOGIN_WINDOW_MINUTES', '15', 'int', 1, 120, 'Duration of the rate-limiting monitoring window (in minutes) for failed login tracking.'],
        ['ALLOW_REBOOK_AFTER_CANCEL', '1', 'int', 0, 1, 'Allow students to rebook a slot or course presentation after previously cancelling (1 = yes, 0 = no).'],
      ];

      for (const [k, v, t, minV, maxV, desc] of settingsToSeed) {
        const check = await conn.execute(
          `SELECT COUNT(*) AS cnt FROM system_settings WHERE setting_key = :k`,
          { k }
        );
        if (Number(check.rows[0].CNT) === 0) {
          await conn.execute(
            `INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
             VALUES (:k, :v, :t, :minV, :maxV, :descr)`,
            { k, v, t, minV, maxV, descr: desc }
          );
          console.log(`Inserted setting: ${k} = ${v}`);
        } else {
          await conn.execute(
            `UPDATE system_settings
                SET value_type = :t, min_value = :minV, max_value = :maxV, description = :descr
              WHERE setting_key = :k`,
            { k, t, minV, maxV, descr: desc }
          );
        }
      }

      // Enforce MAX_UPLOAD_MB = 20
      await conn.execute(`UPDATE system_settings SET setting_value = '20' WHERE setting_key = 'MAX_UPLOAD_MB'`);
      await conn.commit();
      console.log('✓ System settings seeded.');

      console.log('--- Step 5: Status CHECK constraints ---');
      // Bookings status check
      const bConstraints = await conn.execute(
        `SELECT constraint_name, search_condition 
           FROM user_constraints 
          WHERE table_name = 'BOOKINGS' AND constraint_type = 'C'`
      );
      for (const c of bConstraints.rows) {
        const cond = String(c.SEARCH_CONDITION || '');
        if (cond.toLowerCase().includes('status in')) {
          await conn.execute(`ALTER TABLE bookings DROP CONSTRAINT ${c.CONSTRAINT_NAME}`);
          console.log(`Dropped bookings check constraint: ${c.CONSTRAINT_NAME}`);
        }
      }
      await conn.execute(`
        ALTER TABLE bookings ADD CONSTRAINT chk_booking_status 
        CHECK (status IN ('confirmed', 'completed', 'cancelled', 'expired', 'attended', 'no_show', 'provisional'))
      `);
      console.log('✓ Added chk_booking_status with provisional status.');

      // Counseling status check
      const csConstraints = await conn.execute(
        `SELECT constraint_name, search_condition 
           FROM user_constraints 
          WHERE table_name = 'COUNSELING_SESSIONS' AND constraint_type = 'C'`
      );
      for (const c of csConstraints.rows) {
        const cond = String(c.SEARCH_CONDITION || '');
        if (cond.toLowerCase().includes('status in')) {
          await conn.execute(`ALTER TABLE counseling_sessions DROP CONSTRAINT ${c.CONSTRAINT_NAME}`);
          console.log(`Dropped counseling check constraint: ${c.CONSTRAINT_NAME}`);
        }
      }
      await conn.execute(`
        ALTER TABLE counseling_sessions ADD CONSTRAINT chk_cs_status 
        CHECK (status IN ('requested', 'confirmed', 'scheduled', 'declined', 'in_progress', 'completed', 'cancelled', 'no_show'))
      `);
      console.log('✓ Added chk_cs_status with all target lifecycle states.');

      await conn.commit();
    });
    console.log('\nMigration 17 completed successfully!');
  } finally {
    await closePool();
  }
}

if (require.main === module) {
  runMigration().catch((err) => {
    console.error('Migration 17 failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
