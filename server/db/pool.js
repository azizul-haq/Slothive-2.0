// Oracle connection pool. Oracle 11g needs node-oracledb "Thick" mode
// (Thin mode only supports 12.1+), so the Instant Client is initialized
// before the pool is created.
const oracledb = require('oracledb');

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.autoCommit = false;
oracledb.fetchAsString = [oracledb.CLOB];

let pool = null;
let thickInitialized = false;

function initThickClient() {
  if (thickInitialized) return;
  const libDir = process.env.ORACLE_CLIENT_LIB_DIR;
  if (!libDir) {
    throw new Error('ORACLE_CLIENT_LIB_DIR is not set in .env — required for Oracle 11g (Thick mode).');
  }
  oracledb.initOracleClient({ libDir });
  thickInitialized = true;
}

async function createPool() {
  initThickClient();
  pool = await oracledb.createPool({
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    connectString: process.env.DB_CONNECT_STRING,
    poolMin: 2,
    poolMax: 10,
    poolIncrement: 1,
  });
  return pool;
}

async function closePool() {
  if (!pool) return;
  await pool.close(10);
  pool = null;
}

// Runs `work(connection)` on a pooled connection and always releases it.
// Mutating callbacks must call connection.commit() themselves.
async function withConnection(work) {
  if (!pool) throw new Error('DB pool not initialized — call createPool() at startup.');
  const conn = await pool.getConnection();
  try {
    return await work(conn);
  } catch (err) {
    try {
      await conn.rollback();
    } catch (rbErr) {
      console.error('Error rolling back DB transaction:', rbErr);
    }
    throw err;
  } finally {
    try {
      await conn.close();
    } catch (err) {
      console.error('Error closing DB connection:', err);
    }
  }
}

module.exports = { createPool, closePool, withConnection, oracledb };
