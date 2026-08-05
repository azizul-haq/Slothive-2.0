async function notifyUser(conn, userId, type, message) {
  await conn.execute(
    `INSERT INTO notifications (user_id, type, message) VALUES (:userId, :type, :message)`,
    { userId, type, message }
  );
}

async function notifyAdmins(conn, type, message) {
  await conn.execute(
    `INSERT INTO notifications (user_id, type, message)
     SELECT user_id, :type, :message FROM users WHERE role = 'admin'`,
    { type, message }
  );
}

module.exports = { notifyUser, notifyAdmins };
