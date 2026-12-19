'use strict';

const { EmbedBuilder } = require('discord.js');
const logger = require('../logger');
const {
  getSettings,
  updateSettings,
  getOpenShifts,
  parseUtcDate,
} = require('../db');

const DEBOUNCE_MS = 12000;
let pendingTimer = null;
let lastEditAt = 0;
let isUpdating = false;
let rerunRequested = false;

function toUnixSeconds(dateVal) {
  const parsed = parseUtcDate(dateVal);
  if (!parsed) return Math.floor(Date.now() / 1000);
  return Math.floor(parsed.getTime() / 1000);
}

async function buildStatusEmbed(client) {
  const settings = getSettings();
  const openShifts = await getOpenShifts();
  const activeShifts = openShifts.filter((s) => s.status === 'active');
  const breakShifts = openShifts.filter((s) => s.status === 'on_break');
  const showVc = settings.show_vc_name_in_public_status;

  const guildId = settings.guild_id || process.env.DISCORD_GUILD_ID;
  const guild = client && guildId ? client.guilds.cache.get(guildId) : null;

  let color = 0xef4444; // red: 0 clocked in
  let summaryText = 'No Staff Currently On Duty';

  if (activeShifts.length > 0) {
    color = 0x22c55e; // green: at least 1 active
    summaryText = `${activeShifts.length} Active | ${breakShifts.length} On Break`;
  } else if (breakShifts.length > 0) {
    color = 0xf59e0b; // amber: 0 active, at least 1 on break
    summaryText = `0 Active | ${breakShifts.length} On Break`;
  }

  const nowUnix = Math.floor(Date.now() / 1000);

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle('SAB Staff Duty Status')
    .setDescription(`**${summaryText}**\n\nLast updated <t:${nowUnix}:R>`);

  if (activeShifts.length > 0) {
    const stateTag = {
      counting: 'Counting',
      pending_vc: 'Pending VC',
      paused_vc: 'Paused · VC',
      paused_muted: 'Paused · Muted',
      on_break: 'On Break',
    };
    const lines = activeShifts.slice(0, 25).map((shift) => {
      const clockInUnix = toUnixSeconds(shift.clock_in_at);
      const tLabel = stateTag[shift.timer_state] || 'Active';
      let vcPart = '';
      if (showVc && shift.current_vc_id) {
        const channel = guild ? guild.channels.cache.get(shift.current_vc_id) : null;
        vcPart = channel ? ` — <#${shift.current_vc_id}>` : ` — VC \`${shift.current_vc_id}\``;
      }
      return `• <@${shift.user_id}> [${tLabel}]${vcPart} (started <t:${clockInUnix}:R>)`;
    });
    if (activeShifts.length > 25) {
      lines.push(`*...and ${activeShifts.length - 25} more active*`);
    }
    embed.addFields({
      name: `Active Staff (${activeShifts.length})`,
      value: lines.join('\n'),
      inline: false,
    });
  } else {
    embed.addFields({
      name: 'Active Staff (0)',
      value: 'None currently active.',
      inline: false,
    });
  }

  if (breakShifts.length > 0) {
    const breakLines = breakShifts.slice(0, 20).map((shift) => {
      const breakUnix = toUnixSeconds(shift.break_started_at || shift.clock_in_at);
      return `• <@${shift.user_id}> (on break <t:${breakUnix}:R>)`;
    });
    if (breakShifts.length > 20) {
      breakLines.push(`*...and ${breakShifts.length - 20} more on break*`);
    }
    embed.addFields({
      name: `On Break (${breakShifts.length})`,
      value: breakLines.join('\n'),
      inline: false,
    });
  }

  embed.setFooter({ text: 'SAB Attendance System • Live Status' });
  embed.setTimestamp();

  return embed;
}

async function performStatusUpdate(client) {
  if (!client || !client.isReady()) return;

  const settings = getSettings();
  if (!settings.status_channel_id) return;

  if (isUpdating) {
    rerunRequested = true;
    return;
  }

  isUpdating = true;
  try {
    const channel = await client.channels.fetch(settings.status_channel_id).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      logger.warn('BOT', `Public status channel ${settings.status_channel_id} not accessible.`);
      return;
    }

    const embed = await buildStatusEmbed(client);

    if (!settings.status_message_id) {
      const fresh = await channel.send({ embeds: [embed] });
      await updateSettings({ status_message_id: fresh.id });
      lastEditAt = Date.now();
      logger.info('BOT', `Created public status message ${fresh.id} in channel ${channel.id}.`);
      return;
    }

    try {
      const existing = await channel.messages.fetch(settings.status_message_id);
      await existing.edit({ embeds: [embed] });
      lastEditAt = Date.now();
      logger.debug('BOT', `Updated public status embed (message ${existing.id}).`);
    } catch (err) {
      if (err?.code === 10008) {
        const recreated = await channel.send({ embeds: [embed] });
        await updateSettings({ status_message_id: recreated.id });
        lastEditAt = Date.now();
        logger.warn('BOT', 'Public status message was deleted; recreated.');
      } else {
        logger.warn('BOT', `Failed to update public status message ${settings.status_message_id}.`, err);
      }
    }
  } catch (err) {
    logger.error('BOT', 'Unexpected error updating public status embed.', err);
  } finally {
    isUpdating = false;
    if (rerunRequested) {
      rerunRequested = false;
      scheduleStatusUpdate(client);
    }
  }
}

/**
 * Queue a debounced public status embed update (edits at most once per DEBOUNCE_MS).
 */
function scheduleStatusUpdate(client) {
  if (!client || !client.isReady()) return;
  const settings = getSettings();
  if (!settings.status_channel_id) return;

  if (pendingTimer) return;

  const elapsed = Date.now() - lastEditAt;
  const delay = elapsed >= DEBOUNCE_MS ? 1500 : DEBOUNCE_MS - elapsed;

  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    performStatusUpdate(client);
  }, delay);
}

/**
 * Immediately update the public status embed (e.g., on /sab setstatus or settings change).
 */
async function forceStatusUpdate(client) {
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  await performStatusUpdate(client);
}

module.exports = {
  buildStatusEmbed,
  scheduleStatusUpdate,
  forceStatusUpdate,
};
