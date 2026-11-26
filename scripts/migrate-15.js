const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
      // 1. Create sequence if missing
      const checkSeq = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_sequences WHERE sequence_name = 'SEQ_ANNOUNCEMENTS'`
      );
      if (Number(checkSeq.rows[0].CNT) === 0) {
        console.log('Creating SEQ_ANNOUNCEMENTS sequence...');
        await conn.execute(`CREATE SEQUENCE seq_announcements START WITH 1 INCREMENT BY 1 NOCACHE`);
        console.log('Created SEQ_ANNOUNCEMENTS sequence.');
      } else {
        console.log('SEQ_ANNOUNCEMENTS already exists.');
      }

      // 2. Create table if missing
      const checkTbl = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM user_tables WHERE table_name = 'ANNOUNCEMENTS'`
      );
      if (Number(checkTbl.rows[0].CNT) === 0) {
        console.log('Creating ANNOUNCEMENTS table...');
        await conn.execute(`
          CREATE TABLE announcements (
            announcement_id NUMBER(10) PRIMARY KEY,
            title           VARCHAR2(150) NOT NULL,
            body            VARCHAR2(2000) NOT NULL,
            audience        VARCHAR2(20) NOT NULL CHECK (audience IN ('all', 'students', 'teachers')),
            department      VARCHAR2(100) NULL,
            priority        VARCHAR2(10) DEFAULT 'normal' NOT NULL CHECK (priority IN ('normal', 'urgent')),
            starts_at       TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            expires_at      TIMESTAMP NULL,
            created_by      NUMBER(10) NOT NULL REFERENCES users(user_id),
            created_at      TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
            is_active       NUMBER(1) DEFAULT 1 NOT NULL CHECK (is_active IN (0, 1))
          )
        `);
        console.log('Created ANNOUNCEMENTS table.');
      } else {
        console.log('ANNOUNCEMENTS table already exists.');
      }

      // 3. Create indexes
      async function createIndexIfMissing(indexName, sql) {
        const check = await conn.execute(
          `SELECT COUNT(*) AS cnt FROM user_indexes WHERE index_name = UPPER(:idx)`,
          { idx: indexName }
        );
        if (Number(check.rows[0].CNT) === 0) {
          console.log(`Creating index ${indexName}...`);
          await conn.execute(sql);
          console.log(`Created index ${indexName}.`);
        } else {
          console.log(`Index ${indexName} already exists.`);
        }
      }

      await createIndexIfMissing(
        'IDX_ANNOUNCEMENTS_ACTIVE',
        `CREATE INDEX idx_announcements_active ON announcements(is_active, audience, priority, starts_at, expires_at)`
      );

      await createIndexIfMissing(
        'IDX_ANNOUNCEMENTS_CREATED',
        `CREATE INDEX idx_announcements_created ON announcements(created_at)`
      );

      await conn.commit();
    });
    console.log('Migration 15 completed successfully.');
  } finally {
    await closePool();
  }
}

if (require.main === module) {
  runMigration().catch((err) => {
    console.error('Migration 15 failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
