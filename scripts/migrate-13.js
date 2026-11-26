const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      // 1. Add maintenance columns to ROOMS if needed
      const checkMaint = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_tab_cols WHERE table_name = 'ROOMS' AND column_name = 'IS_MAINTENANCE'`
      );
      if (Number(checkMaint.rows[0].CNT) === 0) {
        console.log('Adding is_maintenance and maintenance_note to ROOMS...');
        await conn.execute(`
          ALTER TABLE rooms ADD (
            is_maintenance   NUMBER(1)     DEFAULT 0 NOT NULL,
            maintenance_note VARCHAR2(255)
          )
        `);
        await conn.commit();
        console.log('Added maintenance columns to ROOMS.');
      } else {
        console.log('Maintenance columns already exist on ROOMS.');
      }

      // 2. Create sequence for BLACKOUT_DATES
      const checkSeq = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_sequences WHERE sequence_name = 'SEQ_BLACKOUT_DATES'`
      );
      if (Number(checkSeq.rows[0].CNT) === 0) {
        console.log('Creating SEQ_BLACKOUT_DATES sequence...');
        await conn.execute(`CREATE SEQUENCE seq_blackout_dates START WITH 1 INCREMENT BY 1 NOCACHE`);
        console.log('Created SEQ_BLACKOUT_DATES sequence.');
      } else {
        console.log('SEQ_BLACKOUT_DATES already exists.');
      }

      // 3. Create BLACKOUT_DATES table
      const checkTbl = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_tables WHERE table_name = 'BLACKOUT_DATES'`
      );
      if (Number(checkTbl.rows[0].CNT) === 0) {
        console.log('Creating BLACKOUT_DATES table...');
        await conn.execute(`
          CREATE TABLE blackout_dates (
            blackout_id NUMBER(10) PRIMARY KEY,
            start_date  DATE NOT NULL,
            end_date    DATE NOT NULL,
            reason      VARCHAR2(255) NOT NULL,
            room_id     NUMBER(10) NULL,
            created_by  NUMBER(10) NOT NULL REFERENCES users(user_id),
            created_at  TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            CONSTRAINT chk_blackout_dates CHECK (end_date >= start_date),
            CONSTRAINT fk_blackout_room FOREIGN KEY (room_id) REFERENCES rooms(room_id)
          )
        `);
        await conn.commit();
        console.log('Created BLACKOUT_DATES table.');
      } else {
        console.log('BLACKOUT_DATES table already exists.');
      }
    });
    console.log('Migration 13 completed successfully.');
  } finally {
    await closePool();
  }
}

runMigration()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Migration 13 failed:', err);
    process.exit(1);
  });
