const router = require('../router');
const { withConnection } = require('../db/pool');
const { readJsonBody, sendJson, sendError, httpError, handle } = require('../lib/http');
const { requireRole } = require('../middleware/requireRole');
const { logActivity } = require('../lib/activityLog');
const { getSetting, reloadSettings, getAllSettings, DEFAULTS } = require('../lib/settings');

// GET /api/admin/settings
// Returns list of all system settings with metadata and validation rules
router.get('/api/admin/settings', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;
  sendJson(res, 200, { settings: getAllSettings() });
}, 'Failed to load system settings.'));

// PATCH /api/admin/settings
// Body: { [settingKey]: newValue, ... } or { settings: { [key]: value } }
router.patch('/api/admin/settings', handle(async (req, res) => {
  if (!requireRole(req, res, ['admin'])) return;

  const body = await readJsonBody(req);
  const updates = (body && typeof body.settings === 'object' && body.settings !== null) ? body.settings : body;

  if (!updates || typeof updates !== 'object' || Array.isArray(updates) || Object.keys(updates).length === 0) {
    return sendError(res, 400, 'Please provide settings to update as a key-value object.');
  }

  const allSettings = getAllSettings();
  const settingsByKey = new Map(allSettings.map((s) => [s.key, s]));

  const validatedEntries = [];
  const logChanges = [];

  for (const [key, rawVal] of Object.entries(updates)) {
    const meta = settingsByKey.get(key) || DEFAULTS[key];
    if (!meta) {
      return sendError(res, 400, `Unknown setting key: "${key}".`);
    }

    const type = (meta.type || (DEFAULTS[key] && DEFAULTS[key].type) || 'string').toLowerCase();
    const min = meta.min != null ? Number(meta.min) : (DEFAULTS[key] && DEFAULTS[key].min != null ? DEFAULTS[key].min : null);
    const max = meta.max != null ? Number(meta.max) : (DEFAULTS[key] && DEFAULTS[key].max != null ? DEFAULTS[key].max : null);

    let parsedVal;
    let storedString;

    if (type === 'int') {
      const num = Number(rawVal);
      if (rawVal === '' || rawVal === null || isNaN(num) || !Number.isInteger(num)) {
        return sendError(res, 400, `Setting "${key}" must be a valid integer.`);
      }
      if (min != null && num < min) {
        return sendError(res, 400, `Setting "${key}" must be at least ${min} (received ${num}).`);
      }
      if (max != null && num > max) {
        return sendError(res, 400, `Setting "${key}" cannot exceed ${max} (received ${num}).`);
      }
      parsedVal = num;
      storedString = String(num);
    } else if (type === 'bool') {
      if (typeof rawVal === 'boolean') {
        parsedVal = rawVal;
      } else if (rawVal === 'true' || rawVal === '1' || rawVal === 1) {
        parsedVal = true;
      } else if (rawVal === 'false' || rawVal === '0' || rawVal === 0) {
        parsedVal = false;
      } else {
        return sendError(res, 400, `Setting "${key}" must be a boolean (true/false).`);
      }
      storedString = parsedVal ? '1' : '0';
    } else {
      // String
      if (rawVal == null) {
        return sendError(res, 400, `Setting "${key}" cannot be null.`);
      }
      storedString = String(rawVal).trim();
      if (storedString.length > 255) {
        return sendError(res, 400, `Setting "${key}" exceeds the maximum length of 255 characters.`);
      }
      parsedVal = storedString;
    }

    const currentVal = getSetting(key);
    if (String(currentVal) !== String(parsedVal)) {
      logChanges.push(`${key}: ${currentVal} -> ${parsedVal}`);
    }
    validatedEntries.push({ key, storedString, type, parsedVal });
  }

  await withConnection(async (conn) => {
    for (const item of validatedEntries) {
      // Upsert into system_settings
      const updateRes = await conn.execute(
        `UPDATE system_settings
            SET setting_value = :val, updated_by = :userId, updated_at = SYSTIMESTAMP
          WHERE setting_key = :k`,
        { val: item.storedString, userId: req.user.id, k: item.key }
      );

      if (updateRes.rowsAffected === 0) {
        const def = DEFAULTS[item.key] || {};
        await conn.execute(
          `INSERT INTO system_settings (setting_key, setting_value, value_type, min_value, max_value, description, updated_by)
           VALUES (:k, :val, :vtype, :minVal, :maxVal, :desc, :userId)`,
          {
            k: item.key,
            val: item.storedString,
            vtype: item.type,
            minVal: def.min != null ? def.min : null,
            maxVal: def.max != null ? def.max : null,
            desc: def.desc || '',
            userId: req.user.id,
          }
        );
      }
    }

    const rawAction = logChanges.length > 0
      ? `Updated settings: ${logChanges.join(', ')}`
      : 'Saved system settings (no value changes)';
    const safeAction = rawAction.length > 295 ? `${rawAction.slice(0, 292)}...` : rawAction;

    await logActivity(conn, {
      actorUserId: req.user.id,
      activityType: 'Settings Updated',
      action: safeAction,
      entityType: 'system_settings',
    });

    await conn.commit();
  });

  // Refresh in-memory cache
  await reloadSettings();

  sendJson(res, 200, {
    message: 'Settings updated successfully.',
    settings: getAllSettings(),
  });
}, 'Failed to update system settings.'));
