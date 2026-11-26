// Server-side Activity Logging & Tamper-Evident Cryptographic Hash Chain
//
// NOTE: This mechanism is tamper-EVIDENT, not tamper-proof. A privileged DBA with direct SQL
// access could theoretically recompute the chain. Periodically anchoring or storing the head hash
// in an external, immutable location (e.g. remote ledger, secure object storage) is future work.

const crypto = require('crypto');

const GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

/**
 * Derives a canonical target identifier from entityType and entityId.
 * e.g., ('room', 12) -> 'room:12', ('settings', null) -> 'settings', (null, null) -> ''
 */
function formatTarget(entityType, entityId) {
  if (!entityType && entityId == null) return '';
  if (entityType && entityId != null) return `${entityType}:${entityId}`;
  return String(entityType || entityId || '');
}

/**
 * Builds the canonical string representation for an activity log row:
 * prev_hash | chain_seq | actor_id | action | target | created_at (ISO)
 */
function buildCanonicalString({ prevHash, chainSeq, actorId, action, target, createdAtIso }) {
  return [
    prevHash,
    String(chainSeq),
    actorId != null ? String(actorId) : '',
    action || '',
    target || '',
    createdAtIso,
  ].join('|');
}

/**
 * Computes SHA-256 row hash for an activity log entry using the canonical format.
 */
function computeRowHash({ prevHash, chainSeq, actorId, action, target, createdAtIso }) {
  const canonical = buildCanonicalString({ prevHash, chainSeq, actorId, action, target, createdAtIso });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Inserts an activity log entry into the tamper-evident hash chain within an existing transaction.
 *
 * Sequence of operations:
 * 1. SELECT last_hash, last_seq FROM audit_chain_head WHERE id = 1 FOR UPDATE
 *    Serializes concurrent writers via a single row lock so the chain cannot fork.
 * 2. Compute row_hash = SHA-256 of:
 *    prev_hash | chain_seq | actor_id | action | target | created_at (ISO)
 * 3. Insert row into activity_log with prev_hash, row_hash, chain_seq.
 * 4. Update audit_chain_head with new last_hash and last_seq.
 */
async function logActivity(conn, {
  actorUserId = null,
  activityType = null,
  action,
  entityType = null,
  entityId = null,
  target = null,
  createdAt = null,
}) {
  const targetStr = target != null ? String(target) : formatTarget(entityType, entityId);
  const now = createdAt instanceof Date ? createdAt : (createdAt ? new Date(createdAt) : new Date());
  const createdAtIso = now.toISOString();

  // 1. Lock the audit chain head row
  const headResult = await conn.execute(
    `SELECT last_hash, last_seq FROM audit_chain_head WHERE id = 1 FOR UPDATE`
  );

  if (headResult.rows.length === 0) {
    throw new Error('Audit chain head row missing (id = 1). Please verify database migrations.');
  }

  const prevHash = headResult.rows[0].LAST_HASH || GENESIS_HASH;
  const chainSeq = Number(headResult.rows[0].LAST_SEQ) + 1;

  // 2. Compute cryptographic SHA-256 row hash
  const rowHash = computeRowHash({
    prevHash,
    chainSeq,
    actorId: actorUserId,
    action,
    target: targetStr,
    createdAtIso,
  });

  // 3. Insert activity_log row with chain attributes
  await conn.execute(
    `INSERT INTO activity_log (
       actor_user_id, activity_type, action, entity_type, entity_id, created_at,
       prev_hash, row_hash, chain_seq
     ) VALUES (
       :actorUserId, :activityType, :action, :entityType, :entityId, :createdAt,
       :prevHash, :rowHash, :chainSeq
     )`,
    {
      actorUserId,
      activityType,
      action,
      entityType,
      entityId,
      createdAt: now,
      prevHash,
      rowHash,
      chainSeq,
    }
  );

  // 4. Update audit chain head
  await conn.execute(
    `UPDATE audit_chain_head
        SET last_hash = :rowHash, last_seq = :chainSeq, updated_at = SYSTIMESTAMP
      WHERE id = 1`,
    { rowHash, chainSeq }
  );

  return { chainSeq, rowHash, prevHash, createdAt: now };
}

/**
 * Iterates through the activity log chain ordered by chain_seq ASC in batches,
 * validates sequence numbers, previous hash links, and row hash integrity,
 * and confirms final alignment with audit_chain_head.last_hash.
 */
async function verifyAuditChain(conn, { batchSize = 500 } = {}) {
  const headRes = await conn.execute(
    `SELECT last_hash, last_seq FROM audit_chain_head WHERE id = 1`
  );
  if (headRes.rows.length === 0) {
    return { ok: false, brokenAtSeq: 0, reason: 'Missing audit chain head record.' };
  }

  const headHash = headRes.rows[0].LAST_HASH;
  const headSeq = Number(headRes.rows[0].LAST_SEQ);

  const countRes = await conn.execute(
    `SELECT COUNT(*) AS c FROM activity_log WHERE chain_seq IS NOT NULL`
  );
  const chainedCount = Number(countRes.rows[0].C);

  if (chainedCount === 0 && headSeq === 0) {
    if (headHash === GENESIS_HASH) {
      return { ok: true, checked: 0 };
    }
    return { ok: false, brokenAtSeq: 0, reason: 'Empty chain but genesis head hash mismatch.' };
  }

  if (chainedCount !== headSeq) {
    return {
      ok: false,
      brokenAtSeq: Math.min(chainedCount, headSeq) + 1,
      reason: chainedCount < headSeq
        ? 'missing sequence number'
        : 'Chain sequence count exceeds head sequence.',
    };
  }

  let expectedSeq = 1;
  let expectedPrevHash = GENESIS_HASH;
  let checkedCount = 0;
  let lastCheckedHash = expectedPrevHash;

  let offset = 0;
  while (true) {
    const minSeq = offset + 1;
    const maxSeq = offset + batchSize;

    const batch = await conn.execute(
      `SELECT log_id, actor_user_id, activity_type, action, entity_type, entity_id,
              created_at, prev_hash, row_hash, chain_seq
         FROM activity_log
        WHERE chain_seq >= :minSeq AND chain_seq <= :maxSeq
        ORDER BY chain_seq ASC`,
      { minSeq, maxSeq }
    );

    if (batch.rows.length === 0) {
      break;
    }

    for (const row of batch.rows) {
      const seq = Number(row.CHAIN_SEQ);

      // Sequence continuity check
      if (seq !== expectedSeq) {
        return {
          ok: false,
          brokenAtSeq: expectedSeq,
          reason: 'missing sequence number',
        };
      }

      // Previous hash pointer check
      if (row.PREV_HASH !== expectedPrevHash) {
        return {
          ok: false,
          brokenAtSeq: seq,
          reason: 'prev_hash mismatch',
        };
      }

      // Recompute row hash from canonical representation
      const createdAtIso = new Date(row.CREATED_AT).toISOString();
      const targetStr = formatTarget(row.ENTITY_TYPE, row.ENTITY_ID);
      const computed = computeRowHash({
        prevHash: row.PREV_HASH,
        chainSeq: seq,
        actorId: row.ACTOR_USER_ID,
        action: row.ACTION,
        target: targetStr,
        createdAtIso,
      });

      if (row.ROW_HASH !== computed) {
        return {
          ok: false,
          brokenAtSeq: seq,
          reason: 'hash mismatch',
        };
      }

      expectedPrevHash = row.ROW_HASH;
      lastCheckedHash = row.ROW_HASH;
      expectedSeq++;
      checkedCount++;
    }

    offset += batchSize;
    if (checkedCount >= headSeq) {
      break;
    }
  }

  // Head integrity check (detects deletion or replacement of newest entries)
  if (checkedCount !== headSeq || lastCheckedHash !== headHash) {
    return {
      ok: false,
      brokenAtSeq: checkedCount + 1,
      reason: checkedCount < headSeq
        ? 'missing sequence number'
        : 'Head hash mismatch or newest rows were altered.',
    };
  }

  return { ok: true, checked: checkedCount };
}

/**
 * Recomputes and re-chains all activity_log rows sequentially from genesis.
 * Used for administrative maintenance and test suite teardown restoration.
 */
async function recomputeAuditChain(conn) {
  await conn.execute(`SELECT id FROM audit_chain_head WHERE id = 1 FOR UPDATE`);
  const rowsResult = await conn.execute(
    `SELECT log_id, actor_user_id, activity_type, action, entity_type, entity_id, created_at
       FROM activity_log
      ORDER BY created_at ASC, log_id ASC`
  );
  let prevHash = GENESIS_HASH;
  let seq = 0;
  for (const row of rowsResult.rows) {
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
          SET chain_seq = :seq, prev_hash = :prevHash, row_hash = :rowHash
        WHERE log_id = :logId`,
      { seq, prevHash, rowHash, logId: row.LOG_ID }
    );
    prevHash = rowHash;
  }
  await conn.execute(
    `UPDATE audit_chain_head
        SET last_hash = :lastHash, last_seq = :lastSeq, updated_at = SYSTIMESTAMP
      WHERE id = 1`,
    { lastHash: prevHash, lastSeq: seq }
  );
  return { count: seq, headHash: prevHash };
}

module.exports = {
  GENESIS_HASH,
  formatTarget,
  buildCanonicalString,
  computeRowHash,
  logActivity,
  verifyAuditChain,
  recomputeAuditChain,
};
