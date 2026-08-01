const router = require('../router');
const { withConnection } = require('../db/pool');
const { sendJson, handle } = require('../lib/http');
const { requireAuth } = require('../middleware/requireRole');

// Oracle 11g has no FETCH FIRST clause, so limit with ROWNUM over a subquery.
router.get('/api/notifications', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const rows = await withConnection((conn) =>
    conn.execute(
      `SELECT * FROM (
         SELECT notification_id, type, message, is_read, created_at FROM notifications
          WHERE user_id = :id ORDER BY created_at DESC
       ) WHERE ROWNUM <= 30`,
      { id: req.user.id }
    )
  );
  sendJson(res, 200, { notifications: rows.rows.map((r) => ({
    id: r.NOTIFICATION_ID, type: r.TYPE, message: r.MESSAGE, isRead: !!r.IS_READ, createdAt: r.CREATED_AT,
  })) });
}, 'Failed to load notifications.'));

router.patch('/api/notifications/read-all', handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  await withConnection(async (conn) => {
    await conn.execute(`UPDATE notifications SET is_read = 1 WHERE user_id = :id`, { id: req.user.id });
    await conn.commit();
  });
  sendJson(res, 200, { message: 'All notifications marked read.' });
}, 'Failed to update notifications.'));
