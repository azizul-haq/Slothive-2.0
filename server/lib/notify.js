async function notifyUser(conn, userId, type, message, linkUrl = null) {
  await conn.execute(
    `INSERT INTO notifications (user_id, type, message, link_url) VALUES (:userId, :type, :message, :linkUrl)`,
    { userId, type, message, linkUrl }
  );
}

async function notifyAdmins(conn, type, message, linkUrl = null) {
  await conn.execute(
    `INSERT INTO notifications (user_id, type, message, link_url)
     SELECT user_id, :type, :message, :linkUrl FROM users WHERE role = 'admin'`,
    { type, message, linkUrl }
  );
}

module.exports = { notifyUser, notifyAdmins };
