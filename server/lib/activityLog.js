// `activityType` is the short category label shown on the admin Activity page
// (e.g. "Room Created"); `action` is the free-text description of the event.
async function logActivity(conn, { actorUserId = null, activityType = null, action, entityType = null, entityId = null }) {
  await conn.execute(
    `INSERT INTO activity_log (actor_user_id, activity_type, action, entity_type, entity_id)
     VALUES (:actorUserId, :activityType, :action, :entityType, :entityId)`,
    { actorUserId, activityType, action, entityType, entityId }
  );
}

module.exports = { logActivity };
