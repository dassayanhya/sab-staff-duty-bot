'use strict';

const {
  Client,
  Collection,
  GatewayIntentBits,
  Partials,
} = require('discord.js');
const logger = require('../logger');
const {
  getOpenShifts,
  getSettings,
  getPool,
  toUtcMysqlDateTime,
} = require('../db');
const sabCommand = require('./commands/sab');

function createDiscordClient() {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
  });

  client.commands = new Collection();
  client.commands.set(sabCommand.data.name, sabCommand);

  client.on('error', (err) => {
    logger.error('BOT', 'Discord client error.', err);
  });

  client.on('warn', (msg) => {
    logger.warn('BOT', msg);
  });

  client.on('shardError', (err, shardId) => {
    logger.error('BOT', `Shard ${shardId} encountered an error.`, err);
  });

  return client;
}

/**
 * Reload open shifts from MySQL and reconcile their voice state with the live guild cache.
 */
async function syncActiveShiftsWithVoiceStates(client) {
  const settings = getSettings();
  const guildId = settings.guild_id || process.env.DISCORD_GUILD_ID;
  if (!guildId) {
    logger.warn('BOT', 'DISCORD_GUILD_ID not set; skipping voice state reconciliation on startup.');
    return;
  }

  let guild = client.guilds.cache.get(guildId);
  if (!guild) {
    try {
      guild = await client.guilds.fetch(guildId);
    } catch (err) {
      logger.error('BOT', `Failed to fetch guild ${guildId} for voice sync.`, err);
      return;
    }
  }

  const shifts = await getOpenShifts();
  const monitoredSet = new Set(settings.monitored_vc_ids);
  const pool = getPool();
  const nowStr = toUtcMysqlDateTime(new Date());

  let activeCount = 0;
  for (const shift of shifts) {
    if (shift.status !== 'active') continue;
    activeCount += 1;

    const voiceState = guild.voiceStates.cache.get(shift.user_id);
    const channelId = voiceState?.channelId || null;
    const inMonitored = Boolean(channelId && monitoredSet.has(channelId));
    const isMutedAndDeafened = Boolean(
      voiceState &&
      (voiceState.selfMute || voiceState.serverMute) &&
      (voiceState.selfDeaf || voiceState.serverDeaf)
    );

    const updates = ['current_vc_id = ?'];
    const params = [channelId];

    if (inMonitored) {
      if (shift.vc_missing_since) {
        updates.push('vc_missing_since = NULL', 'vc_warnings = 0');
      }
      if (isMutedAndDeafened && !shift.mute_deaf_since) {
        updates.push('mute_deaf_since = ?', 'mute_deaf_warned = FALSE');
        params.push(nowStr);
      } else if (!isMutedAndDeafened && shift.mute_deaf_since) {
        updates.push('mute_deaf_since = NULL', 'mute_deaf_warned = FALSE');
      }
    } else {
      if (shift.mute_deaf_since) {
        updates.push('mute_deaf_since = NULL', 'mute_deaf_warned = FALSE');
      }
      if (!shift.vc_missing_since && monitoredSet.size > 0) {
        updates.push('vc_missing_since = ?');
        params.push(nowStr);
      }
    }

    params.push(shift.id);
    await pool.execute(`UPDATE shifts SET ${updates.join(', ')} WHERE id = ?`, params);

    // Reconcile timer state after restart
    const { transitionTimerState } = require('../db');
    if (inMonitored) {
      if ((shift.timer_state === 'pending_vc' || shift.timer_state === 'paused_vc') && !isMutedAndDeafened) {
        await transitionTimerState(shift.id, 'counting', 'startup_vc_sync');
      } else if (shift.timer_state === 'paused_muted' && !isMutedAndDeafened) {
        await transitionTimerState(shift.id, 'counting', 'startup_unmuted');
      }
    } else if (shift.timer_state === 'counting') {
      await transitionTimerState(shift.id, 'paused_vc', 'startup_missing_vc');
    }
  }

  logger.info('BOT', `Synced ${shifts.length} open shift(s) (${activeCount} active) with guild voice states.`);
}

module.exports = {
  createDiscordClient,
  syncActiveShiftsWithVoiceStates,
};
