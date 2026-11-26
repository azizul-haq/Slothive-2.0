const router = require('../router');
const { withConnection } = require('../db/pool');
const { sendJson, sendError, httpError, handle } = require('../lib/http');
const { requireAuth } = require('../middleware/requireRole');

// GET /api/notifications: lists notifications with optional unread filter, link_url, and unreadCount
router.get('/api/notifications', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const filter = String(req.query.filter || 'all').toLowerCase();
  const unreadOnly = filter === 'unread' ? 1 : 0;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);

  const isTeacher = req.user.role === 'teacher' ? 1 : 0;

  const data = await withConnection(async (conn) => {
    // Unread count
    const countRes = await conn.execute(
      `SELECT COUNT(*) AS unread_count
         FROM notifications
        WHERE user_id = :id
          AND is_read = 0
          AND (:isTeacher = 0 OR (type NOT IN ('deadline_warning_24h') AND LOWER(message) NOT LIKE '%submit presentation%'))`,
      { id: req.user.id, isTeacher }
    );
    const unreadCount = Number(countRes.rows[0]?.UNREAD_COUNT || 0);

    // Notification list
    const rows = await conn.execute(
      `SELECT * FROM (
         SELECT notification_id, type, message, link_url, is_read, created_at
           FROM notifications
          WHERE user_id = :id
            AND (:unreadOnly = 0 OR is_read = 0)
            AND (:isTeacher = 0 OR (type NOT IN ('deadline_warning_24h') AND LOWER(message) NOT LIKE '%submit presentation%'))
          ORDER BY created_at DESC
       ) WHERE ROWNUM <= :lim`,
      { id: req.user.id, unreadOnly, isTeacher, lim: limit }
    );

    return {
      unreadCount,
      notifications: rows.rows.map((r) => ({
        id: r.NOTIFICATION_ID,
        type: r.TYPE,
        message: r.MESSAGE,
        linkUrl: r.LINK_URL || null,
        isRead: Number(r.IS_READ) === 1,
        createdAt: r.CREATED_AT,
      })),
    };
  });

  sendJson(res, 200, data);
}, 'Failed to load notifications.'));

// PATCH /api/notifications/:id/read: mark single notification as read (own only)
router.patch('/api/notifications/:id/read', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const notifId = Number(req.params.id);
  if (!notifId) return sendError(res, 400, 'Notification ID is required.');

  const affected = await withConnection(async (conn) => {
    const result = await conn.execute(
      `UPDATE notifications SET is_read = 1 WHERE notification_id = :id AND user_id = :userId`,
      { id: notifId, userId: req.user.id }
    );
    await conn.commit();
    return result.rowsAffected;
  });

  if (affected === 0) {
    throw httpError(404, 'Notification not found.');
  }

  sendJson(res, 200, { message: 'Notification marked read.', id: notifId });
}, 'Failed to update notification.'));

// PATCH /api/notifications/read-all: mark all notifications as read for current user
router.patch('/api/notifications/read-all', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  await withConnection(async (conn) => {
    await conn.execute(`UPDATE notifications SET is_read = 1 WHERE user_id = :id`, { id: req.user.id });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'All notifications marked read.' });
}, 'Failed to update notifications.'));

// DELETE /api/notifications/:id: delete own notification
router.delete('/api/notifications/:id', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const notifId = Number(req.params.id);
  if (!notifId) return sendError(res, 400, 'Notification ID is required.');

  const affected = await withConnection(async (conn) => {
    const result = await conn.execute(
      `DELETE FROM notifications WHERE notification_id = :id AND user_id = :userId`,
      { id: notifId, userId: req.user.id }
    );
    await conn.commit();
    return result.rowsAffected;
  });

  if (affected === 0) {
    throw httpError(404, 'Notification not found.');
  }

  sendJson(res, 200, { message: 'Notification deleted.', id: notifId });
}, 'Failed to delete notification.'));

// DELETE /api/notifications: delete all read notifications for current user
router.delete('/api/notifications', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  await withConnection(async (conn) => {
    await conn.execute(
      `DELETE FROM notifications WHERE user_id = :id AND is_read = 1`,
      { id: req.user.id }
    );
    await conn.commit();
  });
  sendJson(res, 200, { message: 'Read notifications cleared.' });
}, 'Failed to clear notifications.'));
