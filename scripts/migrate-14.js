const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  await createPool();
  try {
    await withConnection(async (conn) => {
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
        'IDX_STUDENTS_VERIF',
        `CREATE INDEX idx_students_verif ON students(verification_status, id_card_path)`
      );

      await createIndexIfMissing(
        'IDX_ROOMS_MAINT',
        `CREATE INDEX idx_rooms_maint ON rooms(is_maintenance)`
      );

      await createIndexIfMissing(
        'IDX_ROOMS_DEADLINE',
        `CREATE INDEX idx_rooms_deadline ON rooms(submission_deadline)`
      );

      await createIndexIfMissing(
        'IDX_COUNSELING_FOLLOWUP',
        `CREATE INDEX idx_counseling_followup ON counseling_sessions(follow_up_needed, status, session_date)`
      );

      await createIndexIfMissing(
        'IDX_USERS_LOCKED',
        `CREATE INDEX idx_users_locked ON users(status, reset_attempt_count, reset_locked_until)`
      );

      await createIndexIfMissing(
        'IDX_BLACKOUT_DATES',
        `CREATE INDEX idx_blackout_dates ON blackout_dates(start_date, end_date)`
      );

      await conn.commit();
    });
    console.log('Migration 14 completed successfully.');
  } finally {
    await closePool();
  }
}

if (require.main === module) {
  runMigration().catch((err) => {
    console.error('Migration 14 failed:', err);
    process.exit(1);
  });
}

module.exports = { runMigration };
