'use strict';

const mysql = require('mysql2/promise');
const logger = require('./logger');

let pool = null;
let cachedSettings = null;

const TABLE_DEFINITIONS = [
  {
    name: 'bot_settings',
    sql: `
      CREATE TABLE IF NOT EXISTS bot_settings (
        id INT PRIMARY KEY DEFAULT 1,
        guild_id VARCHAR(32) NOT NULL,
        panel_channel_id VARCHAR(32) NULL,
        panel_message_id VARCHAR(32) NULL,
        afk_panel_message_id VARCHAR(32) NULL,
        status_channel_id VARCHAR(32) NULL,
        status_message_id VARCHAR(32) NULL,
        show_vc_name_in_public_status BOOLEAN DEFAULT TRUE,
        log_channel_id VARCHAR(32) NULL,
        review_channel_id VARCHAR(32) NULL,
        monitored_vc_ids JSON NULL,
        staff_role_ids JSON NULL,
        afk_excluded_user_ids JSON NULL,
        vc_warn_1_mins INT DEFAULT 2,
        vc_warn_2_mins INT DEFAULT 5,
        vc_force_out_mins INT DEFAULT 8,
        mute_deaf_limit_mins INT DEFAULT 12,
        afk_min_mins INT DEFAULT 30,
        afk_max_mins INT DEFAULT 55,
        afk_response_window_mins INT DEFAULT 5
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `,
  },
  {
    name: 'shifts',
    sql: `
      CREATE TABLE IF NOT EXISTS shifts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id VARCHAR(32) NOT NULL,
        username VARCHAR(100) NOT NULL,
        status ENUM('active', 'on_break', 'completed', 'auto_ended') DEFAULT 'active',
        clock_in_at DATETIME NOT NULL,
        clock_out_at DATETIME NULL,
        break_started_at DATETIME NULL,
        total_break_seconds INT DEFAULT 0,
        total_active_seconds INT DEFAULT 0,
        timer_state ENUM('counting', 'pending_vc', 'paused_vc', 'paused_muted', 'on_break') DEFAULT 'pending_vc',
        last_state_changed_at DATETIME NOT NULL,
        accumulated_active_seconds INT DEFAULT 0,
        control_dm_channel_id VARCHAR(32) NULL,
        control_dm_message_id VARCHAR(32) NULL,
        current_vc_id VARCHAR(32) NULL,
        vc_missing_since DATETIME NULL,
        vc_warnings INT DEFAULT 0,
        mute_deaf_since DATETIME NULL,
        mute_deaf_warned BOOLEAN DEFAULT FALSE,
        mute_deaf_warnings INT DEFAULT 0,
        vc_hops INT DEFAULT 0,
        flagged_for_review BOOLEAN DEFAULT FALSE,
        review_status ENUM('none', 'pending', 'approved', 'penalized') DEFAULT 'none',
        end_reason VARCHAR(255) NULL,
        next_afk_check_at DATETIME NULL,
        pending_afk_since DATETIME NULL,
        afk_misses INT DEFAULT 0,
        INDEX idx_shifts_user_status (user_id, status),
        INDEX idx_shifts_status (status),
        INDEX idx_shifts_review (flagged_for_review, review_status),
        INDEX idx_shifts_clock_in (clock_in_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `,
  },
  {
    name: 'shift_events',
    sql: `
      CREATE TABLE IF NOT EXISTS shift_events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        shift_id INT NOT NULL,
        user_id VARCHAR(32) NOT NULL,
        event_type VARCHAR(50) NOT NULL,
        details TEXT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_events_shift (shift_id),
        INDEX idx_events_user (user_id),
        FOREIGN KEY (shift_id) REFERENCES shifts(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `,
  },
  {
    name: 'staff_profiles',
    sql: `
      CREATE TABLE IF NOT EXISTS staff_profiles (
        user_id VARCHAR(32) PRIMARY KEY,
        username VARCHAR(100) NOT NULL,
        display_name VARCHAR(100) NOT NULL,
        avatar_url VARCHAR(255) NULL,
        is_currently_staff BOOLEAN DEFAULT TRUE,
        current_roles JSON NULL,
        first_detected_at DATETIME NOT NULL,
        last_role_added_at DATETIME NULL,
        last_role_removed_at DATETIME NULL,
        last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        notes TEXT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `,
  },
  {
    name: 'staff_role_history',
    sql: `
      CREATE TABLE IF NOT EXISTS staff_role_history (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id VARCHAR(32) NOT NULL,
        role_id VARCHAR(32) NOT NULL,
        role_name VARCHAR(100) NOT NULL,
        action ENUM('added', 'removed') NOT NULL,
        changed_by VARCHAR(32) NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_role_history_user (user_id, created_at),
        FOREIGN KEY (user_id) REFERENCES staff_profiles(user_id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `,
  },
];

const BOT_SETTINGS_MIGRATIONS = [
  {
    column: 'afk_panel_message_id',
    definition: 'VARCHAR(32) NULL AFTER panel_message_id',
  },
  {
    column: 'status_channel_id',
    definition: 'VARCHAR(32) NULL AFTER panel_message_id',
  },
  {
    column: 'status_message_id',
    definition: 'VARCHAR(32) NULL AFTER status_channel_id',
  },
  {
    column: 'show_vc_name_in_public_status',
    definition: 'BOOLEAN DEFAULT TRUE AFTER status_message_id',
  },
  {
    column: 'afk_excluded_user_ids',
    definition: 'JSON NULL AFTER staff_role_ids',
  },
];

const SHIFTS_MIGRATIONS = [
  {
    column: 'timer_state',
    definition: "ENUM('counting', 'pending_vc', 'paused_vc', 'paused_muted', 'on_break') DEFAULT 'pending_vc' AFTER total_active_seconds",
  },
  {
    column: 'last_state_changed_at',
    definition: 'DATETIME NULL AFTER timer_state',
  },
  {
    column: 'accumulated_active_seconds',
    definition: 'INT DEFAULT 0 AFTER last_state_changed_at',
  },
  {
    column: 'control_dm_channel_id',
    definition: 'VARCHAR(32) NULL AFTER accumulated_active_seconds',
  },
  {
    column: 'control_dm_message_id',
    definition: 'VARCHAR(32) NULL AFTER control_dm_channel_id',
  },
  {
    column: 'afk_misses',
    definition: 'INT DEFAULT 0 AFTER pending_afk_since',
  },
];

function parseJsonArray(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed)
        ? parsed.map((item) => String(item).trim()).filter(Boolean)
        : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeSettings(row) {
  return {
    id: row.id,
    guild_id: row.guild_id || process.env.DISCORD_GUILD_ID || '',
    panel_channel_id: row.panel_channel_id || null,
    panel_message_id: row.panel_message_id || null,
    afk_panel_message_id: row.afk_panel_message_id || null,
    status_channel_id: row.status_channel_id || null,
    status_message_id: row.status_message_id || null,
    show_vc_name_in_public_status:
      row.show_vc_name_in_public_status === undefined || row.show_vc_name_in_public_status === null
        ? true
        : Boolean(row.show_vc_name_in_public_status),
    log_channel_id: row.log_channel_id || null,
    review_channel_id: row.review_channel_id || null,
    monitored_vc_ids: parseJsonArray(row.monitored_vc_ids),
    staff_role_ids: parseJsonArray(row.staff_role_ids),
    afk_excluded_user_ids: parseJsonArray(row.afk_excluded_user_ids),
    vc_warn_1_mins: Number(row.vc_warn_1_mins ?? 2),
    vc_warn_2_mins: Number(row.vc_warn_2_mins ?? 5),
    vc_force_out_mins: Number(row.vc_force_out_mins ?? 8),
    mute_deaf_limit_mins: Number(row.mute_deaf_limit_mins ?? 12),
    afk_min_mins: Number(row.afk_min_mins ?? 30),
    afk_max_mins: Number(row.afk_max_mins ?? 55),
    afk_response_window_mins: Number(row.afk_response_window_mins ?? 5),
  };
}

/**
 * Compute a UTC Date offset by randomized minutes between minMins and maxMins.
 */
function getNextAfkCheckDate(minMins, maxMins) {
  const min = Math.max(1, Number(minMins) || 30);
  const max = Math.max(min, Number(maxMins) || 55);
  const randomSeconds = Math.floor(
    (min * 60) + Math.random() * ((max - min) * 60 + 1)
  );
  return new Date(Date.now() + randomSeconds * 1000);
}

/**
 * Format a Date as MySQL UTC DATETIME string ("YYYY-MM-DD HH:mm:ss").
 */
function toUtcMysqlDateTime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Parse a MySQL UTC DATETIME value (returned as Date or string) into a JS Date in UTC.
 */
function parseUtcDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const str = String(value).trim();
  if (str.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(str)) {
    return new Date(str);
  }
  return new Date(`${str.replace(' ', 'T')}Z`);
}

/**
 * Format seconds into HH:MM:SS.
 */
function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

/**
 * Compute live active seconds for a shift record at `now` using the state machine.
 */
function computeActiveSeconds(shift, now = new Date()) {
  if (shift.status === 'completed' || shift.status === 'auto_ended') {
    return Math.max(0, Number(shift.total_active_seconds ?? shift.accumulated_active_seconds) || 0);
  }

  const accumulated = Math.max(0, Number(shift.accumulated_active_seconds) || 0);
  if (shift.timer_state === 'counting') {
    const lastChanged = parseUtcDate(shift.last_state_changed_at || shift.clock_in_at);
    if (lastChanged) {
      const delta = Math.max(0, Math.floor((now.getTime() - lastChanged.getTime()) / 1000));
      return accumulated + delta;
    }
  }

  return accumulated;
}

async function initDatabase() {
  const dbName = process.env.DB_NAME || 'sab_staff_bot';
  const dbHost = process.env.DB_HOST || '127.0.0.1';
  const dbPort = Number(process.env.DB_PORT) || 3306;
  const dbUser = process.env.DB_USER || 'root';
  const dbPassword = process.env.DB_PASSWORD || '';

  // Ensure target database exists before opening the main pool
  const bootstrapConn = await mysql.createConnection({
    host: dbHost,
    port: dbPort,
    user: dbUser,
    password: dbPassword,
  });
  try {
    const [dbRows] = await bootstrapConn.execute(
      `SELECT COUNT(*) AS count
       FROM information_schema.schemata
       WHERE schema_name = ?`,
      [dbName]
    );
    const dbExisted = Number(dbRows[0]?.count || 0) > 0;
    await bootstrapConn.query(
      `CREATE DATABASE IF NOT EXISTS ${mysql.escapeId(dbName)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    if (dbExisted) {
      logger.debug('DB', `Database "${dbName}" verified.`);
    } else {
      logger.info('DB', `Database "${dbName}" created.`);
    }
  } finally {
    await bootstrapConn.end();
  }

  pool = mysql.createPool({
    host: dbHost,
    port: dbPort,
    user: dbUser,
    password: dbPassword,
    database: dbName,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    timezone: 'Z',
    dateStrings: true,
  });

  const conn = await pool.getConnection();
  try {
    await conn.ping();
    logger.info('DB', 'MySQL connection established.');

    // Ensure session uses UTC for CURRENT_TIMESTAMP and DATETIME functions
    await conn.query("SET time_zone = '+00:00'");

    for (const table of TABLE_DEFINITIONS) {
      const [rows] = await conn.execute(
        `SELECT COUNT(*) AS count
         FROM information_schema.tables
         WHERE table_schema = ? AND table_name = ?`,
        [dbName, table.name]
      );
      const existed = Number(rows[0]?.count || 0) > 0;

      await conn.query(table.sql);

      if (existed) {
        logger.debug('DB', `Table "${table.name}" verified.`);
      } else {
        logger.info('DB', `Table "${table.name}" created.`);
      }
    }

    // Safe column migrations for existing bot_settings tables
    for (const migration of BOT_SETTINGS_MIGRATIONS) {
      const [colRows] = await conn.execute(
        `SELECT COUNT(*) AS count
         FROM information_schema.columns
         WHERE table_schema = ? AND table_name = 'bot_settings' AND column_name = ?`,
        [dbName, migration.column]
      );
      const colExists = Number(colRows[0]?.count || 0) > 0;
      if (!colExists) {
        await conn.query(
          `ALTER TABLE bot_settings ADD COLUMN ${mysql.escapeId(migration.column)} ${migration.definition}`
        );
        logger.info('DB', `Column "bot_settings.${migration.column}" added via migration.`);
      } else {
        logger.debug('DB', `Column "bot_settings.${migration.column}" verified.`);
      }
    }

    // Safe column migrations for existing shifts tables
    for (const migration of SHIFTS_MIGRATIONS) {
      const [colRows] = await conn.execute(
        `SELECT COUNT(*) AS count
         FROM information_schema.columns
         WHERE table_schema = ? AND table_name = 'shifts' AND column_name = ?`,
        [dbName, migration.column]
      );
      const colExists = Number(colRows[0]?.count || 0) > 0;
      if (!colExists) {
        await conn.query(
          `ALTER TABLE shifts ADD COLUMN ${mysql.escapeId(migration.column)} ${migration.definition}`
        );
        logger.info('DB', `Column "shifts.${migration.column}" added via migration.`);
      } else {
        logger.debug('DB', `Column "shifts.${migration.column}" verified.`);
      }
    }

    // Backfill last_state_changed_at for any pre-migration rows
    await conn.query(
      'UPDATE shifts SET last_state_changed_at = clock_in_at WHERE last_state_changed_at IS NULL'
    );

    const defaultGuildId = process.env.DISCORD_GUILD_ID || '';
    await conn.execute(
      `INSERT IGNORE INTO bot_settings (
        id, guild_id, monitored_vc_ids, staff_role_ids, afk_excluded_user_ids,
        vc_warn_1_mins, vc_warn_2_mins, vc_force_out_mins,
        mute_deaf_limit_mins, afk_min_mins, afk_max_mins, afk_response_window_mins
      ) VALUES (1, ?, ?, ?, ?, 2, 5, 8, 12, 30, 55, 5)`,
      [defaultGuildId, JSON.stringify([]), JSON.stringify([]), JSON.stringify([])]
    );

    await refreshSettings(conn);
    logger.debug('DB', 'Settings row id=1 loaded into memory cache.');
  } finally {
    conn.release();
  }

  return pool;
}

function getPool() {
  if (!pool) {
    throw new Error('Database pool is not initialized. Call initDatabase() first.');
  }
  return pool;
}

async function refreshSettings(connection = null) {
  const executor = connection || getPool();
  const [rows] = await executor.execute('SELECT * FROM bot_settings WHERE id = 1 LIMIT 1');
  if (rows.length > 0) {
    cachedSettings = normalizeSettings(rows[0]);
  }
  return cachedSettings;
}

function getSettings() {
  if (!cachedSettings) {
    return normalizeSettings({
      id: 1,
      guild_id: process.env.DISCORD_GUILD_ID || '',
      monitored_vc_ids: [],
      staff_role_ids: [],
      afk_excluded_user_ids: [],
    });
  }
  return cachedSettings;
}

async function updateSettings(patch) {
  const current = await refreshSettings();
  const merged = {
    guild_id: patch.guild_id !== undefined ? String(patch.guild_id).trim() : current.guild_id,
    panel_channel_id:
      patch.panel_channel_id !== undefined
        ? (patch.panel_channel_id ? String(patch.panel_channel_id).trim() : null)
        : current.panel_channel_id,
    panel_message_id:
      patch.panel_message_id !== undefined
        ? (patch.panel_message_id ? String(patch.panel_message_id).trim() : null)
        : current.panel_message_id,
    afk_panel_message_id:
      patch.afk_panel_message_id !== undefined
        ? (patch.afk_panel_message_id ? String(patch.afk_panel_message_id).trim() : null)
        : current.afk_panel_message_id,
    status_channel_id:
      patch.status_channel_id !== undefined
        ? (patch.status_channel_id ? String(patch.status_channel_id).trim() : null)
        : current.status_channel_id,
    status_message_id:
      patch.status_message_id !== undefined
        ? (patch.status_message_id ? String(patch.status_message_id).trim() : null)
        : current.status_message_id,
    show_vc_name_in_public_status:
      patch.show_vc_name_in_public_status !== undefined
        ? Boolean(patch.show_vc_name_in_public_status)
        : current.show_vc_name_in_public_status,
    log_channel_id:
      patch.log_channel_id !== undefined
        ? (patch.log_channel_id ? String(patch.log_channel_id).trim() : null)
        : current.log_channel_id,
    review_channel_id:
      patch.review_channel_id !== undefined
        ? (patch.review_channel_id ? String(patch.review_channel_id).trim() : null)
        : current.review_channel_id,
    monitored_vc_ids:
      patch.monitored_vc_ids !== undefined
        ? parseJsonArray(patch.monitored_vc_ids)
        : current.monitored_vc_ids,
    staff_role_ids:
      patch.staff_role_ids !== undefined
        ? parseJsonArray(patch.staff_role_ids)
        : current.staff_role_ids,
    afk_excluded_user_ids:
      patch.afk_excluded_user_ids !== undefined
        ? parseJsonArray(patch.afk_excluded_user_ids)
        : current.afk_excluded_user_ids,
    vc_warn_1_mins:
      patch.vc_warn_1_mins !== undefined ? Math.max(1, Number(patch.vc_warn_1_mins)) : current.vc_warn_1_mins,
    vc_warn_2_mins:
      patch.vc_warn_2_mins !== undefined ? Math.max(1, Number(patch.vc_warn_2_mins)) : current.vc_warn_2_mins,
    vc_force_out_mins:
      patch.vc_force_out_mins !== undefined ? Math.max(1, Number(patch.vc_force_out_mins)) : current.vc_force_out_mins,
    mute_deaf_limit_mins:
      patch.mute_deaf_limit_mins !== undefined
        ? Math.max(1, Number(patch.mute_deaf_limit_mins))
        : current.mute_deaf_limit_mins,
    afk_min_mins:
      patch.afk_min_mins !== undefined ? Math.max(1, Number(patch.afk_min_mins)) : current.afk_min_mins,
    afk_max_mins:
      patch.afk_max_mins !== undefined ? Math.max(1, Number(patch.afk_max_mins)) : current.afk_max_mins,
    afk_response_window_mins:
      patch.afk_response_window_mins !== undefined
        ? Math.max(1, Number(patch.afk_response_window_mins))
        : current.afk_response_window_mins,
  };

  if (merged.afk_max_mins < merged.afk_min_mins) {
    merged.afk_max_mins = merged.afk_min_mins;
  }

  await getPool().execute(
    `UPDATE bot_settings SET
      guild_id = ?,
      panel_channel_id = ?,
      panel_message_id = ?,
      afk_panel_message_id = ?,
      status_channel_id = ?,
      status_message_id = ?,
      show_vc_name_in_public_status = ?,
      log_channel_id = ?,
      review_channel_id = ?,
      monitored_vc_ids = ?,
      staff_role_ids = ?,
      afk_excluded_user_ids = ?,
      vc_warn_1_mins = ?,
      vc_warn_2_mins = ?,
      vc_force_out_mins = ?,
      mute_deaf_limit_mins = ?,
      afk_min_mins = ?,
      afk_max_mins = ?,
      afk_response_window_mins = ?
     WHERE id = 1`,
    [
      merged.guild_id,
      merged.panel_channel_id,
      merged.panel_message_id,
      merged.afk_panel_message_id,
      merged.status_channel_id,
      merged.status_message_id,
      merged.show_vc_name_in_public_status ? 1 : 0,
      merged.log_channel_id,
      merged.review_channel_id,
      JSON.stringify(merged.monitored_vc_ids),
      JSON.stringify(merged.staff_role_ids),
      JSON.stringify(merged.afk_excluded_user_ids),
      merged.vc_warn_1_mins,
      merged.vc_warn_2_mins,
      merged.vc_force_out_mins,
      merged.mute_deaf_limit_mins,
      merged.afk_min_mins,
      merged.afk_max_mins,
      merged.afk_response_window_mins,
    ]
  );

  return refreshSettings();
}

async function logShiftEvent(shiftId, userId, eventType, details = '') {
  await getPool().execute(
    `INSERT INTO shift_events (shift_id, user_id, event_type, details, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [shiftId, userId, eventType, details, toUtcMysqlDateTime(new Date())]
  );
}

async function transitionTimerState(shiftId, newState, reason = '') {
  const shift = await getShiftById(shiftId);
  if (!shift) return null;

  const prevState = shift.timer_state || 'pending_vc';
  if (prevState === newState) return shift;

  const now = new Date();
  const nowStr = toUtcMysqlDateTime(now);
  const lastChanged = parseUtcDate(shift.last_state_changed_at || shift.clock_in_at);
  const delta = lastChanged
    ? Math.max(0, Math.floor((now.getTime() - lastChanged.getTime()) / 1000))
    : 0;

  let accumulated = Math.max(0, Number(shift.accumulated_active_seconds) || 0);
  if (prevState === 'counting') {
    accumulated += delta;
  }

  await getPool().execute(
    `UPDATE shifts
     SET timer_state = ?, last_state_changed_at = ?, accumulated_active_seconds = ?
     WHERE id = ?`,
    [newState, nowStr, accumulated, shiftId]
  );

  if (prevState === 'counting' && newState !== 'counting') {
    await logShiftEvent(
      shiftId,
      shift.user_id,
      'timer_paused',
      `Timer paused (${prevState} -> ${newState})${reason ? `: ${reason}` : ''}. Accrued +${delta}s (total ${formatDuration(accumulated)}).`
    );
  } else if (prevState !== 'counting' && newState === 'counting') {
    await logShiftEvent(
      shiftId,
      shift.user_id,
      'timer_resumed',
      `Timer resumed (${prevState} -> counting)${reason ? `: ${reason}` : ''}.`
    );
  }

  logger.debug(
    'VC',
    `Shift #${shiftId} timer state: ${prevState} -> ${newState}` +
      (reason ? ` [${reason}]` : '') +
      (prevState === 'counting' ? ` (+${delta}s, total ${accumulated}s)` : '')
  );

  return {
    ...shift,
    timer_state: newState,
    last_state_changed_at: nowStr,
    accumulated_active_seconds: accumulated,
  };
}

async function getPendingReviewCount() {
  const [rows] = await getPool().execute(
    "SELECT COUNT(*) AS count FROM shifts WHERE flagged_for_review = TRUE AND review_status = 'pending'"
  );
  return Number(rows[0]?.count || 0);
}

async function getHoursLoggedToday() {
  const [completedRows] = await getPool().execute(
    `SELECT COALESCE(SUM(total_active_seconds), 0) AS total
     FROM shifts
     WHERE status IN ('completed', 'auto_ended')
       AND clock_in_at >= UTC_DATE()`
  );
  const completedSeconds = Number(completedRows[0]?.total || 0);
  const openShifts = await getOpenShifts();
  const liveSeconds = openShifts.reduce((sum, s) => sum + computeActiveSeconds(s), 0);
  return (completedSeconds + liveSeconds) / 3600;
}

async function getActiveShiftByUser(userId) {
  const [rows] = await getPool().execute(
    `SELECT * FROM shifts
     WHERE user_id = ? AND status IN ('active', 'on_break')
     ORDER BY id DESC LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

async function getShiftById(shiftId) {
  const [rows] = await getPool().execute('SELECT * FROM shifts WHERE id = ? LIMIT 1', [shiftId]);
  return rows[0] || null;
}

async function getOpenShifts() {
  const [rows] = await getPool().execute(
    `SELECT * FROM shifts
     WHERE status IN ('active', 'on_break')
     ORDER BY clock_in_at ASC`
  );
  return rows;
}

async function getReviewQueue() {
  const [shifts] = await getPool().execute(
    `SELECT * FROM shifts
     WHERE flagged_for_review = TRUE
     ORDER BY
       CASE WHEN review_status = 'pending' THEN 0 ELSE 1 END,
       id DESC
     LIMIT 100`
  );

  if (shifts.length === 0) return [];

  const ids = shifts.map((s) => s.id);
  const placeholders = ids.map(() => '?').join(',');
  const [events] = await getPool().execute(
    `SELECT * FROM shift_events
     WHERE shift_id IN (${placeholders})
     ORDER BY created_at ASC, id ASC`,
    ids
  );

  const eventMap = new Map();
  for (const ev of events) {
    if (!eventMap.has(ev.shift_id)) {
      eventMap.set(ev.shift_id, []);
    }
    eventMap.get(ev.shift_id).push(ev);
  }

  return shifts.map((s) => ({
    ...s,
    events: eventMap.get(s.id) || [],
  }));
}

async function getLeaderboard(period = 'all-time') {
  let whereClause = "status IN ('completed', 'auto_ended')";
  const params = [];

  if (period === 'daily') {
    whereClause += ' AND clock_in_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)';
  } else if (period === 'weekly') {
    whereClause += ' AND clock_in_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)';
  } else if (period === 'monthly') {
    whereClause += ' AND clock_in_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)';
  }

  const [rows] = await getPool().execute(
    `SELECT
       user_id,
       MAX(username) AS username,
       COUNT(*) AS total_shifts,
       SUM(total_active_seconds) AS total_active_seconds,
       SUM(total_break_seconds) AS total_break_seconds,
       SUM(vc_hops) AS total_vc_hops,
       SUM(CASE WHEN flagged_for_review = TRUE THEN 1 ELSE 0 END) AS flagged_shifts,
       SUM(CASE WHEN review_status = 'penalized' THEN 1 ELSE 0 END) AS penalized_shifts
     FROM shifts
     WHERE ${whereClause}
     GROUP BY user_id
     ORDER BY total_active_seconds DESC
     LIMIT 50`,
    params
  );

  return rows;
}

async function upsertStaffProfile({
  user_id,
  username,
  display_name,
  avatar_url = null,
  is_currently_staff = true,
  current_roles = [],
  last_role_added_at = null,
  last_role_removed_at = null,
}) {
  const nowStr = toUtcMysqlDateTime(new Date());
  const rolesJson = JSON.stringify(parseJsonArray(current_roles));

  await getPool().execute(
    `INSERT INTO staff_profiles (
      user_id, username, display_name, avatar_url, is_currently_staff,
      current_roles, first_detected_at, last_role_added_at, last_role_removed_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      username = VALUES(username),
      display_name = VALUES(display_name),
      avatar_url = VALUES(avatar_url),
      is_currently_staff = VALUES(is_currently_staff),
      current_roles = VALUES(current_roles),
      last_role_added_at = COALESCE(VALUES(last_role_added_at), last_role_added_at),
      last_role_removed_at = COALESCE(VALUES(last_role_removed_at), last_role_removed_at),
      last_seen_at = VALUES(last_seen_at)`,
    [
      user_id,
      String(username).slice(0, 100),
      String(display_name).slice(0, 100),
      avatar_url ? String(avatar_url).slice(0, 255) : null,
      is_currently_staff ? 1 : 0,
      rolesJson,
      nowStr,
      last_role_added_at,
      last_role_removed_at,
      nowStr,
    ]
  );
}

/**
 * Lightweight identity sync for existing profiles (no role overwrite).
 */
async function syncStaffIdentity(user_id, username, display_name, avatar_url = null) {
  const nowStr = toUtcMysqlDateTime(new Date());
  await getPool().execute(
    `UPDATE staff_profiles
     SET username = ?, display_name = ?, avatar_url = ?, last_seen_at = ?
     WHERE user_id = ?`,
    [
      String(username).slice(0, 100),
      String(display_name).slice(0, 100),
      avatar_url ? String(avatar_url).slice(0, 255) : null,
      nowStr,
      user_id,
    ]
  );
}

async function insertRoleHistory({ user_id, role_id, role_name, action, changed_by = null }) {
  const nowStr = toUtcMysqlDateTime(new Date());
  await getPool().execute(
    `INSERT INTO staff_role_history (user_id, role_id, role_name, action, changed_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      user_id,
      role_id,
      String(role_name || role_id).slice(0, 100),
      action,
      changed_by || null,
      nowStr,
    ]
  );
}

async function getStaffRoster({ filter = 'all', search = '' } = {}) {
  const conditions = [];
  const params = [];

  if (filter === 'active') {
    conditions.push('p.is_currently_staff = TRUE');
  } else if (filter === 'former') {
    conditions.push('p.is_currently_staff = FALSE');
  }

  if (search && search.trim()) {
    const like = `%${search.trim()}%`;
    conditions.push('(p.username LIKE ? OR p.display_name LIKE ? OR p.user_id LIKE ?)');
    params.push(like, like, like);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const [rows] = await getPool().execute(
    `SELECT
       p.*,
       COUNT(s.id) AS total_shifts,
       COALESCE(SUM(CASE WHEN s.status IN ('completed', 'auto_ended') THEN s.total_active_seconds ELSE 0 END), 0) AS total_active_seconds,
       COALESCE(SUM(CASE WHEN s.flagged_for_review = TRUE THEN 1 ELSE 0 END), 0) AS flagged_shifts
     FROM staff_profiles p
     LEFT JOIN shifts s ON s.user_id = p.user_id
     ${whereSql}
     GROUP BY p.user_id
     ORDER BY p.is_currently_staff DESC, p.display_name ASC`,
    params
  );

  return rows.map((row) => ({
    ...row,
    is_currently_staff: Boolean(row.is_currently_staff),
    current_roles: parseJsonArray(row.current_roles),
    total_shifts: Number(row.total_shifts || 0),
    total_active_seconds: Number(row.total_active_seconds || 0),
    flagged_shifts: Number(row.flagged_shifts || 0),
  }));
}

async function getStaffProfileDetail(userId) {
  const [profiles] = await getPool().execute(
    'SELECT * FROM staff_profiles WHERE user_id = ? LIMIT 1',
    [userId]
  );
  if (profiles.length === 0) return null;

  const profile = {
    ...profiles[0],
    is_currently_staff: Boolean(profiles[0].is_currently_staff),
    current_roles: parseJsonArray(profiles[0].current_roles),
  };

  const [roleHistory] = await getPool().execute(
    `SELECT * FROM staff_role_history
     WHERE user_id = ?
     ORDER BY created_at DESC, id DESC`,
    [userId]
  );

  const [shifts] = await getPool().execute(
    `SELECT * FROM shifts
     WHERE user_id = ?
     ORDER BY id DESC
     LIMIT 100`,
    [userId]
  );

  let eventMap = new Map();
  if (shifts.length > 0) {
    const ids = shifts.map((s) => s.id);
    const placeholders = ids.map(() => '?').join(',');
    const [events] = await getPool().execute(
      `SELECT * FROM shift_events
       WHERE shift_id IN (${placeholders})
       ORDER BY created_at ASC, id ASC`,
      ids
    );
    for (const ev of events) {
      if (!eventMap.has(ev.shift_id)) {
        eventMap.set(ev.shift_id, []);
      }
      eventMap.get(ev.shift_id).push(ev);
    }
  }

  const enrichedShifts = shifts.map((s) => ({
    ...s,
    events: eventMap.get(s.id) || [],
  }));

  const completedShifts = shifts.filter((s) => s.status === 'completed' || s.status === 'auto_ended');
  const totalActiveSeconds = completedShifts.reduce((sum, s) => sum + Number(s.total_active_seconds || 0), 0);
  const avgShiftSeconds = completedShifts.length > 0
    ? Math.floor(totalActiveSeconds / completedShifts.length)
    : 0;
  const totalVcHops = shifts.reduce((sum, s) => sum + Number(s.vc_hops || 0), 0);
  const totalWarnings = shifts.reduce(
    (sum, s) => sum + Number(s.vc_warnings || 0) + Number(s.mute_deaf_warnings || 0),
    0
  );
  const flaggedShifts = shifts.filter((s) => Boolean(s.flagged_for_review)).length;

  return {
    profile,
    roleHistory,
    shifts: enrichedShifts,
    stats: {
      totalActiveSeconds,
      completedShifts: completedShifts.length,
      avgShiftSeconds,
      totalVcHops,
      totalWarnings,
      flaggedShifts,
    },
  };
}

async function updateStaffNotes(userId, notes) {
  const [result] = await getPool().execute(
    'UPDATE staff_profiles SET notes = ? WHERE user_id = ?',
    [notes === null || notes === undefined ? null : String(notes), userId]
  );
  return result.affectedRows > 0;
}

async function closeDatabase() {
  if (pool) {
    await pool.end();
    pool = null;
    logger.info('DB', 'MySQL connection pool closed.');
  }
}

module.exports = {
  initDatabase,
  closeDatabase,
  getPool,
  getSettings,
  refreshSettings,
  updateSettings,
  logShiftEvent,
  transitionTimerState,
  getPendingReviewCount,
  getHoursLoggedToday,
  getActiveShiftByUser,
  getShiftById,
  getOpenShifts,
  getReviewQueue,
  getLeaderboard,
  upsertStaffProfile,
  syncStaffIdentity,
  insertRoleHistory,
  getStaffRoster,
  getStaffProfileDetail,
  updateStaffNotes,
  getNextAfkCheckDate,
  toUtcMysqlDateTime,
  parseUtcDate,
  formatDuration,
  computeActiveSeconds,
};
