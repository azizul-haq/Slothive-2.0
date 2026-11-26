const fs = require('fs');
const path = require('path');
const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');

async function runMigration() {
  console.log('Running Migration 10: Activity Log Hash Chain...');
  await createPool();

  await withConnection(async (conn) => {
    // 1. Alter activity_log
    try {
      await conn.execute(`
        ALTER TABLE activity_log ADD (
          prev_hash   VARCHAR2(64),
          row_hash    VARCHAR2(64),
          chain_seq   NUMBER(10)
        )
      `);
      console.log('  ✓ Added prev_hash, row_hash, chain_seq to activity_log');
    } catch (err) {
      if (err.message.includes('ORA-01430')) {
        console.log('  ! Columns already exist in activity_log');
      } else {
        throw err;
      }
    }

    // 2. Create index
    try {
      await conn.execute(`CREATE INDEX idx_activity_chain_seq ON activity_log(chain_seq)`);
      console.log('  ✓ Created index idx_activity_chain_seq');
    } catch (err) {
      if (err.message.includes('ORA-00955') || err.message.includes('ORA-01408')) {
        console.log('  ! Index already exists');
      } else {
        throw err;
      }
    }

    // 3. Create audit_chain_head table
    try {
      await conn.execute(`
        CREATE TABLE audit_chain_head (
          id          NUMBER(1)     NOT NULL,
          last_hash   VARCHAR2(64)  NOT NULL,
          last_seq    NUMBER(10)    DEFAULT 0 NOT NULL,
          updated_at  TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
          CONSTRAINT pk_audit_chain_head PRIMARY KEY (id),
          CONSTRAINT chk_audit_chain_head_id CHECK (id = 1)
        )
      `);
      console.log('  ✓ Created table audit_chain_head');
    } catch (err) {
      if (err.message.includes('ORA-00955')) {
        console.log('  ! Table audit_chain_head already exists');
      } else {
        throw err;
      }
    }

    // 4. Seed genesis row if missing
    const headCheck = await conn.execute(`SELECT COUNT(*) AS c FROM audit_chain_head WHERE id = 1`);
    if (headCheck.rows[0].C === 0) {
      await conn.execute(`
        INSERT INTO audit_chain_head (id, last_hash, last_seq)
        VALUES (1, '0000000000000000000000000000000000000000000000000000000000000000', 0)
      `);
      await conn.commit();
      console.log('  ✓ Seeded audit_chain_head genesis row');
    } else {
      console.log('  ! audit_chain_head genesis row already exists');
    }
  });

  await closePool();
  console.log('Migration 10 complete.');
}

runMigration().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
