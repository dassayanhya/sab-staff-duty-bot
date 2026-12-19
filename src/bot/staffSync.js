'use strict';

const logger = require('../logger');
const {
  getPool,
  getSettings,
  upsertStaffProfile,
  toUtcMysqlDateTime,
} = require('../db');

function extractMemberIdentity(member) {
  const user = member.user;
  return {
    user_id: member.id,
    username: user?.username || user?.tag || member.id,
    display_name: member.displayName || user?.globalName || user?.username || member.id,
    avatar_url: user?.displayAvatarURL({ extension: 'png', size: 128 }) || null,
  };
}

async function syncStaffProfiles(client) {
  const settings = getSettings();
  const guildId = settings.guild_id || process.env.DISCORD_GUILD_ID;
  const monitoredRoles = new Set(settings.staff_role_ids);

  if (!guildId) {
    logger.warn('BOT', 'DISCORD_GUILD_ID not set; skipping startup staff profile sync.');
    return;
  }

  if (monitoredRoles.size === 0) {
    logger.debug('BOT', 'No staff_role_ids configured; skipping startup staff profile sync.');
    return;
  }

  let guild = client.guilds.cache.get(guildId);
  if (!guild) {
    try {
      guild = await client.guilds.fetch(guildId);
    } catch (err) {
      logger.error('BOT', `Failed to fetch guild ${guildId} for staff profile sync.`, err);
      return;
    }
  }

  let members;
  try {
    members = await guild.members.fetch();
  } catch (err) {
    logger.error('BOT', 'Failed to fetch guild members for staff profile sync. Ensure GuildMembers intent is enabled.', err);
    return;
  }

  const activeIds = new Set();
  for (const member of members.values()) {
    if (member.user?.bot) continue;

    const matchingRoles = member.roles.cache
      .filter((role) => monitoredRoles.has(role.id))
      .map((role) => role.id);

    if (matchingRoles.length === 0) continue;

    activeIds.add(member.id);
    const identity = extractMemberIdentity(member);
    await upsertStaffProfile({
      ...identity,
      is_currently_staff: true,
      current_roles: matchingRoles,
    });
  }

  // Mark profiles that no longer hold any monitored role as former staff
  const pool = getPool();
  const [existingRows] = await pool.execute(
    'SELECT user_id FROM staff_profiles WHERE is_currently_staff = TRUE'
  );
  const nowStr = toUtcMysqlDateTime(new Date());

  for (const row of existingRows) {
    if (!activeIds.has(row.user_id)) {
      await pool.execute(
        `UPDATE staff_profiles
         SET is_currently_staff = FALSE, current_roles = ?, last_role_removed_at = ?
         WHERE user_id = ?`,
        [JSON.stringify([]), nowStr, row.user_id]
      );
      logger.debug('BOT', `Marked former staff profile ${row.user_id} (no monitored roles found on sync).`);
    }
  }

  logger.info('BOT', `Synced ${activeIds.size} active staff profiles.`);
}

module.exports = {
  syncStaffProfiles,
  extractMemberIdentity,
};
