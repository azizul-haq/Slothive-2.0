// In-memory cache and loader for global system settings
const DEFAULTS = {
  MAX_GROUP_SIZE: {
    value: 5,
    type: 'int',
    min: 1,
    max: 20,
    category: 'Booking',
    desc: 'Maximum number of students permitted in a group presentation booking (including the group leader).',
  },
  MIN_SLOT_MINUTES: {
    value: 10,
    type: 'int',
    min: 5,
    max: 120,
    category: 'Rooms',
    desc: 'Minimum allowed duration for an individual presentation slot (in minutes).',
  },
  CANCEL_DEADLINE_HOURS: {
    value: 2,
    type: 'int',
    min: 0,
    max: 72,
    category: 'Booking',
    desc: 'Hours before presentation start time by which a student must cancel their booking.',
  },
  CHECKIN_WINDOW_MINUTES: {
    value: 30,
    type: 'int',
    min: 5,
    max: 240,
    category: 'Booking',
    desc: 'Minutes around slot start time during which presentation check-in is allowed.',
  },
  CHECKIN_LATE_MINUTES: {
    value: 5,
    type: 'int',
    min: 1,
    max: 60,
    category: 'Booking',
    desc: 'Minutes after slot start time after which a presentation check-in is marked late.',
  },
  DEFAULT_DEADLINE_DAYS: {
    value: 3,
    type: 'int',
    min: 1,
    max: 30,
    category: 'Submissions',
    desc: 'Default submission deadline offset (in days) after the presentation session date.',
  },
  MAX_UPLOAD_MB: {
    value: 20,
    type: 'int',
    min: 1,
    max: 100,
    category: 'Submissions',
    desc: 'Maximum allowed file size (in megabytes) for individual presentation file uploads.',
  },
  MAX_REVISIONS: {
    value: 3,
    type: 'int',
    min: 1,
    max: 20,
    category: 'Submissions',
    desc: 'Maximum number of submission revisions allowed per presentation booking.',
  },
  WAITLIST_OFFER_HOURS: {
    value: 2,
    type: 'int',
    min: 1,
    max: 24,
    category: 'Booking',
    desc: 'Offer window (hours) for promoted waitlisted students before expiring and passing to the next student.',
  },
  ALLOW_REBOOK_AFTER_CANCEL: {
    value: 1,
    type: 'int',
    min: 0,
    max: 1,
    category: 'Booking',
    desc: 'Allow students to rebook a slot or course presentation after previously cancelling (1 = yes, 0 = no).',
  },
  MAX_APPOINTMENTS_PER_WEEK: {
    value: 3,
    type: 'int',
    min: 1,
    max: 20,
    category: 'Counselling',
    desc: 'Maximum number of active counselling appointments a student can request per week.',
  },
  COUNSELLING_DEFAULT_MINUTES: {
    value: 30,
    type: 'int',
    min: 10,
    max: 120,
    category: 'Counselling',
    desc: 'Default session duration (in minutes) for teacher counselling appointments.',
  },
  FOLLOWUP_OVERDUE_DAYS: {
    value: 7,
    type: 'int',
    min: 1,
    max: 60,
    category: 'Counselling',
    desc: 'Days after counselling session follow-up due date before it is flagged as overdue.',
  },
  LOGIN_MAX_ATTEMPTS: {
    value: 15,
    type: 'int',
    min: 3,
    max: 100,
    category: 'Security',
    desc: 'Maximum failed login attempts allowed within the rate-limiting window before temporary lockout.',
  },
  LOGIN_WINDOW_MINUTES: {
    value: 15,
    type: 'int',
    min: 1,
    max: 120,
    category: 'Security',
    desc: 'Duration of the rate-limiting monitoring window (in minutes) for failed login tracking.',
  },
  ALLOW_LATE_SUBMISSIONS: {
    value: 0,
    type: 'int',
    min: 0,
    max: 1,
    category: 'Submissions',
    desc: 'Allow presentation submissions after deadline marked as late (1 = allow, 0 = block).',
  },
  GROUP_MARKS_POLICY: {
    value: 'shared',
    type: 'string',
    min: null,
    max: null,
    category: 'Submissions',
    desc: 'Grading policy for group presentations: shared or per_member.',
  },
};

// Initial cache with hardcoded fallbacks
let cache = new Map();
for (const [k, d] of Object.entries(DEFAULTS)) {
  cache.set(k, {
    key: k,
    raw: String(d.value),
    type: d.type,
    min: d.min,
    max: d.max,
    category: d.category,
    description: d.desc,
    updatedAt: null,
    updatedBy: null,
  });
}

function parseTypedValue(rawVal, type, fallbackVal) {
  if (type === 'int') {
    const parsed = parseInt(rawVal, 10);
    return isNaN(parsed) ? fallbackVal : parsed;
  }
  if (type === 'bool') {
    return rawVal === 'true' || rawVal === '1' || rawVal === 1 || rawVal === true;
  }
  return String(rawVal != null ? rawVal : (fallbackVal != null ? fallbackVal : ''));
}

/**
 * Synchronous typed getter for a system setting.
 * Returns typed value (number for 'int', boolean for 'bool', string for 'string').
 * Falls back to default if uninitialized or missing.
 */
function getSetting(key) {
  const item = cache.get(key);
  const def = DEFAULTS[key];
  if (!item) {
    return def ? def.value : undefined;
  }
  const type = item.type || (def && def.type) || 'string';
  const fallback = def ? def.value : (type === 'int' ? 0 : (type === 'bool' ? false : ''));
  return parseTypedValue(item.raw, type, fallback);
}

/**
 * Reloads all settings from Oracle Database into the in-memory cache.
 * Falls back gracefully to default values on connection or query failure.
 */
async function reloadSettings() {
  try {
    const { withConnection } = require('../db/pool');
    await withConnection(async (conn) => {
      const result = await conn.execute(
        `SELECT setting_key, setting_value, value_type, min_value, max_value, description, updated_by, updated_at
           FROM system_settings`
      );
      const newCache = new Map();

      // Populate defaults first
      for (const [k, d] of Object.entries(DEFAULTS)) {
        newCache.set(k, {
          key: k,
          raw: String(d.value),
          type: d.type,
          min: d.min,
          max: d.max,
          category: d.category,
          description: d.desc,
          updatedAt: null,
          updatedBy: null,
        });
      }

      // Overlay database rows
      for (const row of result.rows) {
        const k = row.SETTING_KEY;
        const def = DEFAULTS[k] || {};
        newCache.set(k, {
          key: k,
          raw: row.SETTING_VALUE,
          type: (row.VALUE_TYPE || def.type || 'string').toLowerCase(),
          min: row.MIN_VALUE != null ? Number(row.MIN_VALUE) : (def.min != null ? def.min : null),
          max: row.MAX_VALUE != null ? Number(row.MAX_VALUE) : (def.max != null ? def.max : null),
          category: def.category || 'General',
          description: row.DESCRIPTION || def.desc || '',
          updatedBy: row.UPDATED_BY,
          updatedAt: row.UPDATED_AT,
        });
      }

      cache = newCache;
    });
  } catch (err) {
    console.warn('[settings] Could not reload system_settings from database, retaining defaults:', err.message);
  }
}

/**
 * Returns all settings with metadata for Admin management UI.
 */
function getAllSettings() {
  const list = [];
  const keys = new Set([...Object.keys(DEFAULTS), ...cache.keys()]);
  for (const k of keys) {
    const item = cache.get(k) || {};
    const def = DEFAULTS[k] || {};
    const type = item.type || def.type || 'string';
    const value = getSetting(k);
    list.push({
      key: k,
      value,
      rawValue: item.raw != null ? item.raw : String(def.value != null ? def.value : ''),
      type,
      min: item.min != null ? item.min : (def.min != null ? def.min : null),
      max: item.max != null ? item.max : (def.max != null ? def.max : null),
      category: item.category || def.category || 'General',
      description: item.description || def.desc || '',
      updatedAt: item.updatedAt ? new Date(item.updatedAt).toISOString() : null,
      updatedBy: item.updatedBy || null,
    });
  }
  return list;
}

module.exports = {
  getSetting,
  reloadSettings,
  getAllSettings,
  DEFAULTS,
};
