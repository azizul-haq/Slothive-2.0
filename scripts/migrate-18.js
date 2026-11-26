const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Adding decline_reason, cancellation_reason, private_note to counseling_sessions ---');
      for (const col of [
        { name: 'decline_reason', def: 'VARCHAR2(500)' },
        { name: 'cancellation_reason', def: 'VARCHAR2(500)' },
        { name: 'private_note', def: 'CLOB' },
      ]) {
        try {
          await conn.execute(`ALTER TABLE counseling_sessions ADD (${col.name} ${col.def})`);
          console.log(`✓ Added column ${col.name} to counseling_sessions.`);
        } catch (e) {
          if (e.errorNum === 1430) {
            console.log(`Column ${col.name} already exists.`);
          } else {
            throw e;
          }
        }
      }

      console.log('--- Step 2: Adding break_start, break_end to counseling_availability ---');
      for (const col of [
        { name: 'break_start', def: 'VARCHAR2(5)' },
        { name: 'break_end', def: 'VARCHAR2(5)' },
      ]) {
        try {
          await conn.execute(`ALTER TABLE counseling_availability ADD (${col.name} ${col.def})`);
          console.log(`✓ Added column ${col.name} to counseling_availability.`);
        } catch (e) {
          if (e.errorNum === 1430) {
            console.log(`Column ${col.name} already exists.`);
          } else {
            throw e;
          }
        }
      }

      console.log('--- Step 3: Creating counseling_unavailable_dates table & sequence ---');
      try {
        await conn.execute(`
          CREATE TABLE counseling_unavailable_dates (
            unavailable_id    NUMBER(10) PRIMARY KEY,
            teacher_id        NUMBER(10) NOT NULL REFERENCES teachers(teacher_id) ON DELETE CASCADE,
            unavailable_date  DATE NOT NULL,
            reason            VARCHAR2(255),
            created_at        TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            CONSTRAINT uq_counsel_unavail UNIQUE (teacher_id, unavailable_date)
          )
        `);
        console.log('✓ Created counseling_unavailable_dates table.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('counseling_unavailable_dates table already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`CREATE SEQUENCE seq_counsel_unavail START WITH 1 INCREMENT BY 1 NOCACHE`);
        console.log('✓ Created seq_counsel_unavail.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('seq_counsel_unavail already exists.');
        } else {
          throw e;
        }
      }

      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_counsel_unavail_bi
          BEFORE INSERT ON counseling_unavailable_dates FOR EACH ROW
          WHEN (NEW.unavailable_id IS NULL)
          BEGIN
            :NEW.unavailable_id := seq_counsel_unavail.NEXTVAL;
          END;
        `);
        console.log('✓ Created trigger trg_counsel_unavail_bi.');
      } catch (e) {
        console.error('Trigger creation warning:', e.message);
      }

      console.log('--- Step 4: Adding session_id FK to feedback table ---');
      try {
        await conn.execute(`
          ALTER TABLE feedback ADD (
            session_id NUMBER(10) REFERENCES counseling_sessions(session_id) ON DELETE CASCADE
          )
        `);
        console.log('✓ Added session_id to feedback table.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('Column session_id already exists in feedback.');
        } else {
          throw e;
        }
      }

      await conn.commit();
      console.log('Migration 18 completed successfully.');
    });
  } finally {
    await closePool();
  }
}

runMigration().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
