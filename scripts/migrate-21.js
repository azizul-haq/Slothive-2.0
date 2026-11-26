const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Creating ATTENDANCE table ---');
      try {
        await conn.execute(`
          CREATE TABLE attendance (
            attendance_id NUMBER PRIMARY KEY,
            booking_id    NUMBER(10) NOT NULL UNIQUE CONSTRAINT fk_attendance_booking REFERENCES bookings(booking_id) ON DELETE CASCADE,
            status        VARCHAR2(20) NOT NULL CONSTRAINT chk_attendance_status CHECK (status IN ('present', 'late', 'absent', 'excused')),
            marked_by     NUMBER(10) NOT NULL CONSTRAINT fk_attendance_marked_by REFERENCES users(user_id),
            marked_at     TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL
          )
        `);
        console.log('✓ Created ATTENDANCE table.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('ATTENDANCE table already exists.');
        } else {
          throw e;
        }
      }

      console.log('--- Step 2: Creating ATTENDANCE_SEQ sequence ---');
      try {
        await conn.execute(`CREATE SEQUENCE attendance_seq START WITH 1 INCREMENT BY 1 NOCACHE`);
        console.log('✓ Created ATTENDANCE_SEQ sequence.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('ATTENDANCE_SEQ sequence already exists.');
        } else {
          throw e;
        }
      }

      console.log('--- Step 3: Creating TRG_ATTENDANCE_PK trigger ---');
      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_attendance_pk
          BEFORE INSERT ON attendance
          FOR EACH ROW
          WHEN (new.attendance_id IS NULL)
          BEGIN
            SELECT attendance_seq.NEXTVAL INTO :new.attendance_id FROM dual;
          END;
        `);
        console.log('✓ Created/Replaced TRG_ATTENDANCE_PK trigger.');
      } catch (e) {
        console.error('Trigger creation warning:', e.message);
      }

      console.log('--- Step 4: Seeding CHECKIN_LATE_MINUTES in system_settings ---');
      const checkSetting = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM system_settings WHERE setting_key = 'CHECKIN_LATE_MINUTES'`
      );
      if (Number(checkSetting.rows[0].CNT) === 0) {
        await conn.execute(
          `INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description)
           VALUES ('CHECKIN_LATE_MINUTES', '5', 'int', 1, 60, 'Minutes after slot start time after which a presentation check-in is marked late.')`
        );
        console.log('✓ Seeded CHECKIN_LATE_MINUTES setting.');
      } else {
        console.log('CHECKIN_LATE_MINUTES setting already seeded.');
      }

      await conn.commit();
      console.log('Migration 21 completed successfully.');
    });
  } finally {
    await closePool();
  }
}

runMigration().catch((err) => {
  console.error('Migration 21 failed:', err);
  process.exit(1);
});
