const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      console.log('--- Step 1: Extending NOTIFICATIONS table ---');
      try {
        await conn.execute(`ALTER TABLE notifications ADD (link_url VARCHAR2(255))`);
        console.log('✓ Added link_url column to notifications.');
      } catch (e) {
        if (e.errorNum === 1430) {
          console.log('link_url column already exists in notifications.');
        } else {
          console.error('Note on link_url:', e.message);
        }
      }

      try {
        await conn.execute(`ALTER TABLE notifications MODIFY (type VARCHAR2(50))`);
        console.log('✓ Widened type column to VARCHAR2(50).');
      } catch (e) {
        console.log('Note on type modify:', e.message);
      }

      console.log('--- Step 2: Creating REMINDER_LOG table ---');
      try {
        await conn.execute(`
          CREATE TABLE reminder_log (
            reminder_id   NUMBER(10) PRIMARY KEY,
            entity_type   VARCHAR2(30) NOT NULL,
            entity_id     NUMBER(10) NOT NULL,
            kind          VARCHAR2(50) NOT NULL,
            sent_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            CONSTRAINT uq_reminder_log UNIQUE (entity_type, entity_id, kind)
          )
        `);
        console.log('✓ Created REMINDER_LOG table with UNIQUE(entity_type, entity_id, kind).');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('REMINDER_LOG table already exists.');
        } else {
          throw e;
        }
      }

      console.log('--- Step 3: Creating SEQ_REMINDER_LOG sequence ---');
      try {
        await conn.execute(`CREATE SEQUENCE seq_reminder_log START WITH 1 INCREMENT BY 1 NOCACHE`);
        console.log('✓ Created SEQ_REMINDER_LOG sequence.');
      } catch (e) {
        if (e.errorNum === 955) {
          console.log('SEQ_REMINDER_LOG sequence already exists.');
        } else {
          throw e;
        }
      }

      console.log('--- Step 4: Creating TRG_REMINDER_LOG_BI trigger ---');
      try {
        await conn.execute(`
          CREATE OR REPLACE TRIGGER trg_reminder_log_bi
          BEFORE INSERT ON reminder_log
          FOR EACH ROW
          WHEN (NEW.reminder_id IS NULL)
          BEGIN
            SELECT seq_reminder_log.NEXTVAL INTO :NEW.reminder_id FROM dual;
          END;
        `);
        console.log('✓ Created TRG_REMINDER_LOG_BI trigger.');
      } catch (e) {
        throw e;
      }

      await conn.commit();
      console.log('✓ Migration 22 completed successfully!');
    });
  } catch (err) {
    console.error('Migration 22 failed:', err);
    process.exit(1);
  } finally {
    await closePool();
  }
}

runMigration();
