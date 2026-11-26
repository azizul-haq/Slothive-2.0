// One-time backfill script for SlotHive activity log audit hash chain
// Assigns chain_seq and cryptographic SHA-256 hashes to existing rows in chronological order.
// Refuses to run if chain data already exists unless --force is passed.

const { loadEnv } = require('../server/lib/env');
loadEnv();

const { createPool, closePool, withConnection } = require('../server/db/pool');
const {
  GENESIS_HASH,
  formatTarget,
  computeRowHash,
  verifyAuditChain,
} = require('../server/lib/activityLog');

async function main() {
  const isForce = process.argv.includes('--force');
  console.log('=====================================================');
  console.log('       SLOTHIVE AUDIT CHAIN BACKFILL SCRIPT         ');
  console.log('=====================================================');
  if (isForce) console.log('Notice: Running in --force mode.');

  await createPool();

  try {
    let shouldProceed = false;

    await withConnection(async (conn) => {
      const headCheck = await conn.execute(
        `SELECT last_hash, last_seq FROM audit_chain_head WHERE id = 1`
      );
      if (headCheck.rows.length === 0) {
        throw new Error('Table audit_chain_head has no row with id=1. Please run migration 10 first.');
      }

      const existingHeadSeq = Number(headCheck.rows[0].LAST_SEQ);
      const chainedCheck = await conn.execute(
        `SELECT COUNT(*) AS c FROM activity_log WHERE chain_seq IS NOT NULL`
      );
      const existingChainedCount = Number(chainedCheck.rows[0].C);

      if ((existingHeadSeq > 0 || existingChainedCount > 0) && !isForce) {
        console.log(`\nAudit chain already contains records (head last_seq = ${existingHeadSeq}, chained rows = ${existingChainedCount}).`);
        console.log('Safe guard active: Refusing to re-backfill existing chain.');
        console.log('To force recalculation from genesis, pass the --force flag:\n  node scripts/backfill-audit-chain.js --force\n');
        return;
      }

      shouldProceed = true;

      console.log('\nSerializing chain head and fetching historical activity records...');
      // Lock head row
      await conn.execute(`SELECT id FROM audit_chain_head WHERE id = 1 FOR UPDATE`);

      const rowsResult = await conn.execute(
        `SELECT log_id, actor_user_id, activity_type, action, entity_type, entity_id, created_at
           FROM activity_log
          ORDER BY created_at ASC, log_id ASC`
      );

      const rows = rowsResult.rows;
      console.log(`Found ${rows.length} total activity log entries to process.`);

      let prevHash = GENESIS_HASH;
      let seq = 0;

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        seq++;

        const createdAtIso = new Date(row.CREATED_AT).toISOString();
        const targetStr = formatTarget(row.ENTITY_TYPE, row.ENTITY_ID);

        const rowHash = computeRowHash({
          prevHash,
          chainSeq: seq,
          actorId: row.ACTOR_USER_ID,
          action: row.ACTION,
          target: targetStr,
          createdAtIso,
        });

        await conn.execute(
          `UPDATE activity_log
              SET prev_hash = :prevHash,
                  row_hash = :rowHash,
                  chain_seq = :seq
            WHERE log_id = :logId`,
          { prevHash, rowHash, seq, logId: row.LOG_ID }
        );

        prevHash = rowHash;

        if ((i + 1) % 100 === 0 || i === rows.length - 1) {
          process.stdout.write(`  Processed ${i + 1}/${rows.length} records...\r`);
        }
      }

      console.log(`\nUpdating audit chain head to sequence #${seq}...`);
      await conn.execute(
        `UPDATE audit_chain_head
            SET last_hash = :prevHash, last_seq = :seq, updated_at = SYSTIMESTAMP
          WHERE id = 1`,
        { prevHash, seq }
      );

      await conn.commit();
      console.log('Transaction committed successfully.');

      console.log('\nRunning cryptographic verification on backfilled chain...');
      const verifyResult = await verifyAuditChain(conn);
      if (verifyResult.ok) {
        console.log(`✓ Verification PASSED: All ${verifyResult.checked} records are cryptographically intact.`);
      } else {
        console.error(`✗ Verification FAILED at record #${verifyResult.brokenAtSeq}: ${verifyResult.reason}`);
        process.exit(1);
      }
    });
  } finally {
    await closePool();
  }

  console.log('\nBackfill completed successfully.');
}

main().catch((err) => {
  console.error('\nFatal backfill error:', err);
  process.exit(1);
});
