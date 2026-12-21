'use strict';

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} = require('discord.js');
const logger = require('../../logger');
const {
  getPool,
  getSettings,
  getActiveShiftByUser,
  getShiftById,
  logShiftEvent,
  transitionTimerState,
  syncStaffIdentity,
  getNextAfkCheckDate,
  toUtcMysqlDateTime,
  parseUtcDate,
  formatDuration,
  computeActiveSeconds,
} = require('../../db');
const { scheduleStatusUpdate } = require('../statusEmbed');

const EPHEMERAL_DELETE_MS = 10 * 1000;

async function replyAutoDelete(interaction, payload, delayMs = EPHEMERAL_DELETE_MS) {
  const res = await interaction.reply({ ...payload, ephemeral: true });
  setTimeout(() => {
    interaction.deleteReply().catch(() => {});
  }, delayMs).unref();
  return res;
}

const TIMER_STATE_LABELS = {
  counting: 'Counting (Active VC)',
  pending_vc: 'Pending VC',
  paused_vc: 'Paused (Left VC)',
  paused_muted: 'Paused (Muted & Deafened)',
  on_break: 'On Break',
};

function buildControlRow(status, disabled = false) {
  const breakButton =
    status === 'on_break'
      ? new ButtonBuilder()
          .setCustomId('sab:break_end')
          .setLabel('Resume Shift')
          .setStyle(ButtonStyle.Primary)
          .setDisabled(disabled)
      : new ButtonBuilder()
          .setCustomId('sab:break_start')
          .setLabel('Take Break')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(disabled);

  const clockOutButton = new ButtonBuilder()
    .setCustomId('sab:clock_out')
    .setLabel('Clock Out')
    .setStyle(ButtonStyle.Danger)
    .setDisabled(disabled);

  return new ActionRowBuilder().addComponents(breakButton, clockOutButton);
}

function buildActiveShiftEmbed(shift, statusLabel = 'Active') {
  const isBreak = shift.status === 'on_break';
  const timerState = shift.timer_state || (isBreak ? 'on_break' : 'pending_vc');
  const timerLabel = TIMER_STATE_LABELS[timerState] || timerState;

  return new EmbedBuilder()
    .setColor(isBreak ? 0xf59e0b : timerState === 'counting' ? 0x10b981 : 0xf59e0b)
    .setTitle(`SAB Shift Control - ${statusLabel}`)
    .setDescription(
      isBreak
        ? 'You are currently **on break**. Timer and voice monitoring are paused.'
        : timerState === 'counting'
          ? 'Your active duty timer is **counting** inside a monitored voice channel.'
          : 'You are clocked in, but your active timer is **paused** until you are active (unmuted/undeafened) in a monitored VC.'
    )
    .addFields(
      { name: 'Shift ID', value: `#${shift.id}`, inline: true },
      { name: 'Timer State', value: timerLabel, inline: true },
      { name: 'Clock In (UTC)', value: String(shift.clock_in_at), inline: true }
    )
    .setFooter({ text: 'SAB Attendance Operations' })
    .setTimestamp();
}

async function sendLogEmbed(client, embed, content = null) {
  const settings = getSettings();
  if (!settings.log_channel_id) return;
  try {
    const channel = await client.channels.fetch(settings.log_channel_id);
    if (channel && channel.isTextBased()) {
      await channel.send({ content: content || undefined, embeds: [embed] });
    }
  } catch (err) {
    logger.warn('BOT', `Failed to send log message to ${settings.log_channel_id}.`, err);
  }
}

/**
 * Sync the user's stored DM control message (used when actions come from the shared panel).
 */
async function syncStoredDmControl(client, shift, embed, components) {
  if (!shift.control_dm_channel_id || !shift.control_dm_message_id) return;
  try {
    const dmChannel = await client.channels.fetch(shift.control_dm_channel_id);
    if (!dmChannel || !dmChannel.isTextBased()) return;
    const dmMessage = await dmChannel.messages.fetch(shift.control_dm_message_id);
    await dmMessage.edit({ embeds: [embed], components });
  } catch (err) {
    logger.debug('BOT', `Could not sync stored DM control for shift #${shift.id}: ${err.message}`);
  }
}

function isFromPublicPanel(interaction) {
  return Boolean(interaction.guildId);
}

async function handleClockIn(interaction) {
  const settings = getSettings();
  const member = interaction.member;

  if (settings.staff_role_ids.length > 0) {
    const memberRoles = member?.roles?.cache;
    const hasRole = memberRoles
      ? settings.staff_role_ids.some((roleId) => memberRoles.has(roleId))
      : Array.isArray(member?.roles) &&
        settings.staff_role_ids.some((roleId) => member.roles.includes(roleId));

    if (!hasRole) {
      return replyAutoDelete(interaction, {
        content: 'You do not have a configured staff role required to clock in.',
      });
    }
  }

  const existing = await getActiveShiftByUser(interaction.user.id);
  if (existing) {
    return replyAutoDelete(interaction, {
      content: `You already have an open shift (#${existing.id}, status: **${existing.status}**, timer: **${TIMER_STATE_LABELS[existing.timer_state] || existing.timer_state}**).`,
    });
  }

  const now = new Date();
  const nowStr = toUtcMysqlDateTime(now);
  const nextAfkStr = toUtcMysqlDateTime(
    getNextAfkCheckDate(settings.afk_min_mins, settings.afk_max_mins)
  );

  const voiceState = interaction.guild?.voiceStates?.cache.get(interaction.user.id) || null;
  const currentVcId = voiceState?.channelId || null;
  const monitoredSet = new Set(settings.monitored_vc_ids);
  const inMonitored = Boolean(currentVcId && monitoredSet.has(currentVcId));
  const isMutedAndDeafened = Boolean(
    voiceState &&
    (voiceState.selfMute || voiceState.serverMute) &&
    (voiceState.selfDeaf || voiceState.serverDeaf)
  );

  const initialTimerState = inMonitored ? 'counting' : 'pending_vc';
  const vcMissingSince = !inMonitored && monitoredSet.size > 0 ? nowStr : null;
  const muteDeafSince = inMonitored && isMutedAndDeafened ? nowStr : null;

  const username = interaction.user.tag || interaction.user.username;
  const pool = getPool();

  const [result] = await pool.execute(
    `INSERT INTO shifts (
      user_id, username, status, clock_in_at,
      timer_state, last_state_changed_at, accumulated_active_seconds,
      current_vc_id, vc_missing_since, mute_deaf_since, next_afk_check_at
    ) VALUES (?, ?, 'active', ?, ?, ?, 0, ?, ?, ?, ?)`,
    [
      interaction.user.id,
      username,
      nowStr,
      initialTimerState,
      nowStr,
      currentVcId,
      vcMissingSince,
      muteDeafSince,
      nextAfkStr,
    ]
  );

  const shiftId = result.insertId;
  await logShiftEvent(
    shiftId,
    interaction.user.id,
    'clock_in',
    `Clocked in via duty panel. Initial timer: ${initialTimerState}` +
      (currentVcId ? ` (in VC ${currentVcId}).` : ' (not in VC).')
  );

  const shift = {
    id: shiftId,
    status: 'active',
    timer_state: initialTimerState,
    clock_in_at: nowStr,
  };

  logger.info(
    'BOT',
    `${username} (${interaction.user.id}) clocked in (shift #${shiftId}, timer_state: ${initialTimerState}).`
  );

  await syncStaffIdentity(
    interaction.user.id,
    interaction.user.username || username,
    interaction.member?.displayName || interaction.user.globalName || interaction.user.username || username,
    interaction.user.displayAvatarURL({ extension: 'png', size: 128 })
  ).catch(() => {});
  scheduleStatusUpdate(interaction.client);

  const logEmbed = new EmbedBuilder()
    .setColor(0x10b981)
    .setTitle('Shift Clock-In')
    .setDescription(`<@${interaction.user.id}> (${username}) clocked in.`)
    .addFields(
      { name: 'Shift ID', value: `#${shiftId}`, inline: true },
      { name: 'Timer State', value: TIMER_STATE_LABELS[initialTimerState], inline: true },
      { name: 'Current VC', value: currentVcId ? `<#${currentVcId}>` : 'None', inline: true }
    )
    .setTimestamp();
  await sendLogEmbed(interaction.client, logEmbed);

  const dmEmbed = buildActiveShiftEmbed(shift, 'Active');
  const dmRow = buildControlRow('active', false);

  try {
    const dmMessage = await interaction.user.send({ embeds: [dmEmbed], components: [dmRow] });
    await pool.execute(
      'UPDATE shifts SET control_dm_channel_id = ?, control_dm_message_id = ? WHERE id = ?',
      [dmMessage.channelId, dmMessage.id, shiftId]
    );
    return replyAutoDelete(interaction, {
      content: `Clocked in (Shift #${shiftId}) — Timer: **${TIMER_STATE_LABELS[initialTimerState]}**. Controls synced to your DMs.`,
    });
  } catch (err) {
    if (err?.code === 50007) {
      logger.warn('BOT', `Cannot DM ${username} (${interaction.user.id}) [50007]. Falling back to ephemeral controls.`);
      return interaction.reply({
        content: 'Your DMs are closed, so your shift controls are provided below (you can also use the Duty Panel).',
        embeds: [dmEmbed],
        components: [dmRow],
        ephemeral: true,
      });
    }
    logger.error('BOT', `Unexpected error sending clock-in DM to ${interaction.user.id}.`, err);
    return interaction.reply({
      content: 'Could not deliver shift controls to your DMs. Use the controls below or the Duty Panel.',
      embeds: [dmEmbed],
      components: [dmRow],
      ephemeral: true,
    });
  }
}

async function executeBreakStart(interaction, shift) {
  if (shift.status === 'on_break') {
    return replyAutoDelete(interaction, { content: 'You are already on break.' });
  }

  await transitionTimerState(shift.id, 'on_break', 'break_start');

  const nowStr = toUtcMysqlDateTime(new Date());
  await getPool().execute(
    `UPDATE shifts SET
      status = 'on_break',
      break_started_at = ?,
      vc_missing_since = NULL,
      vc_warnings = 0,
      mute_deaf_since = NULL,
      mute_deaf_warned = FALSE,
      mute_deaf_warnings = 0,
      pending_afk_since = NULL
     WHERE id = ?`,
    [nowStr, shift.id]
  );

  await logShiftEvent(shift.id, interaction.user.id, 'break_start', 'Staff started break.');
  logger.info('BOT', `${shift.username} (${interaction.user.id}) started break (shift #${shift.id}).`);
  scheduleStatusUpdate(interaction.client);

  const updated = { ...shift, status: 'on_break', timer_state: 'on_break' };
  const embed = buildActiveShiftEmbed(updated, 'On Break');
  const row = buildControlRow('on_break', false);

  if (isFromPublicPanel(interaction)) {
    await syncStoredDmControl(interaction.client, shift, embed, [row]);
    return replyAutoDelete(interaction, {
      content: `Shift #${shift.id} is now **On Break**. Your active timer is paused.`,
    });
  }

  return interaction.update({ embeds: [embed], components: [row] });
}

async function executeBreakEnd(interaction, shift) {
  if (shift.status !== 'on_break') {
    return replyAutoDelete(interaction, { content: 'You are not currently on break.' });
  }

  const settings = getSettings();
  const now = new Date();
  const nowStr = toUtcMysqlDateTime(now);
  const breakStart = parseUtcDate(shift.break_started_at);
  const extraBreakSeconds = breakStart
    ? Math.max(0, Math.floor((now.getTime() - breakStart.getTime()) / 1000))
    : 0;
  const totalBreakSeconds = (Number(shift.total_break_seconds) || 0) + extraBreakSeconds;
  const nextAfkStr = toUtcMysqlDateTime(
    getNextAfkCheckDate(settings.afk_min_mins, settings.afk_max_mins)
  );

  const guildId = settings.guild_id || process.env.DISCORD_GUILD_ID;
  const guild = guildId ? interaction.client.guilds.cache.get(guildId) : null;
  const voiceState = guild?.voiceStates?.cache.get(interaction.user.id) || null;
  const currentVcId = voiceState?.channelId || null;
  const monitoredSet = new Set(settings.monitored_vc_ids);
  const inMonitored = Boolean(currentVcId && monitoredSet.has(currentVcId));
  const isMutedAndDeafened = Boolean(
    voiceState &&
    (voiceState.selfMute || voiceState.serverMute) &&
    (voiceState.selfDeaf || voiceState.serverDeaf)
  );

  const resumedState = inMonitored
    ? (isMutedAndDeafened ? 'paused_muted' : 'counting')
    : 'paused_vc';
  const vcMissingSince = !inMonitored && monitoredSet.size > 0 ? nowStr : null;
  const muteDeafSince = inMonitored && isMutedAndDeafened ? nowStr : null;

  await getPool().execute(
    `UPDATE shifts SET
      status = 'active',
      break_started_at = NULL,
      total_break_seconds = ?,
      current_vc_id = ?,
      vc_missing_since = ?,
      mute_deaf_since = ?,
      mute_deaf_warned = FALSE,
      mute_deaf_warnings = 0,
      next_afk_check_at = ?
     WHERE id = ?`,
    [totalBreakSeconds, currentVcId, vcMissingSince, muteDeafSince, nextAfkStr, shift.id]
  );

  await transitionTimerState(shift.id, resumedState, 'break_end');

  await logShiftEvent(
    shift.id,
    interaction.user.id,
    'break_end',
    `Resumed shift after ${formatDuration(extraBreakSeconds)} break (timer: ${resumedState}).`
  );
  logger.info(
    'BOT',
    `${shift.username} (${interaction.user.id}) resumed shift #${shift.id} (timer_state: ${resumedState}).`
  );
  scheduleStatusUpdate(interaction.client);

  const updated = { ...shift, status: 'active', timer_state: resumedState };
  const embed = buildActiveShiftEmbed(updated, 'Active');
  const row = buildControlRow('active', false);

  if (isFromPublicPanel(interaction)) {
    await syncStoredDmControl(interaction.client, shift, embed, [row]);
    return replyAutoDelete(interaction, {
      content: `Shift #${shift.id} resumed — Timer: **${TIMER_STATE_LABELS[resumedState]}**.`,
    });
  }

  return interaction.update({ embeds: [embed], components: [row] });
}

async function handleBreakStart(interaction) {
  const shift = await getActiveShiftByUser(interaction.user.id);
  if (!shift) {
    return replyAutoDelete(interaction, { content: 'You do not have an active shift.' });
  }
  return executeBreakStart(interaction, shift);
}

async function handleBreakEnd(interaction) {
  const shift = await getActiveShiftByUser(interaction.user.id);
  if (!shift) {
    return replyAutoDelete(interaction, { content: 'You do not have an open shift.' });
  }
  return executeBreakEnd(interaction, shift);
}

async function handleBreakToggle(interaction) {
  const shift = await getActiveShiftByUser(interaction.user.id);
  if (!shift) {
    return replyAutoDelete(interaction, {
      content: 'You are not currently clocked in. Click **Clock In** first.',
    });
  }
  if (shift.status === 'on_break') {
    return executeBreakEnd(interaction, shift);
  }
  return executeBreakStart(interaction, shift);
}

async function handleClockOut(interaction) {
  const shift = await getActiveShiftByUser(interaction.user.id);
  if (!shift) {
    if (!isFromPublicPanel(interaction)) {
      return interaction.update({
        content: 'This shift has already ended.',
        components: [buildControlRow('active', true)],
      }).catch(() =>
        replyAutoDelete(interaction, { content: 'You do not have an active shift.' })
      );
    }
    return replyAutoDelete(interaction, {
      content: 'You do not have an active shift to clock out from.',
    });
  }

  const now = new Date();
  const nowStr = toUtcMysqlDateTime(now);
  let totalBreakSeconds = Number(shift.total_break_seconds) || 0;
  if (shift.status === 'on_break' && shift.break_started_at) {
    const breakStart = parseUtcDate(shift.break_started_at);
    if (breakStart) {
      totalBreakSeconds += Math.max(0, Math.floor((now.getTime() - breakStart.getTime()) / 1000));
    }
  }

  const totalActiveSeconds = computeActiveSeconds(shift, now);

  await getPool().execute(
    `UPDATE shifts SET
      status = 'completed',
      clock_out_at = ?,
      break_started_at = NULL,
      total_break_seconds = ?,
      total_active_seconds = ?,
      accumulated_active_seconds = ?,
      last_state_changed_at = ?,
      vc_missing_since = NULL,
      mute_deaf_since = NULL,
      pending_afk_since = NULL,
      end_reason = 'Manual Clock Out'
     WHERE id = ?`,
    [nowStr, totalBreakSeconds, totalActiveSeconds, totalActiveSeconds, nowStr, shift.id]
  );

  await logShiftEvent(
    shift.id,
    interaction.user.id,
    'clock_out',
    `Manual clock-out. Counted Active: ${formatDuration(totalActiveSeconds)}, Break: ${formatDuration(totalBreakSeconds)}.`
  );

  logger.info(
    'BOT',
    `${shift.username} (${interaction.user.id}) clocked out (shift #${shift.id}, counted active ${formatDuration(totalActiveSeconds)}).`
  );
  scheduleStatusUpdate(interaction.client);

  const summaryEmbed = new EmbedBuilder()
    .setColor(0x64748b)
    .setTitle(`Shift Completed - #${shift.id}`)
    .setDescription(`**${shift.username}** has clocked out.`)
    .addFields(
      { name: 'Active Time (Counted)', value: formatDuration(totalActiveSeconds), inline: true },
      { name: 'Break Time', value: formatDuration(totalBreakSeconds), inline: true },
      { name: 'VC Hops', value: String(shift.vc_hops || 0), inline: true },
      { name: 'Reason', value: 'Manual Clock Out', inline: false }
    )
    .setFooter({ text: 'SAB Attendance Operations' })
    .setTimestamp();

  await sendLogEmbed(interaction.client, summaryEmbed);

  const disabledRow = buildControlRow('active', true);

  if (isFromPublicPanel(interaction)) {
    await syncStoredDmControl(interaction.client, shift, summaryEmbed, [disabledRow]);
    return replyAutoDelete(interaction, { embeds: [summaryEmbed] });
  }

  return interaction.update({
    embeds: [summaryEmbed],
    components: [disabledRow],
  });
}

async function handleAfkConfirm(interaction, shiftIdRaw = null) {
  const isSharedPanel = !shiftIdRaw;
  let shift = null;

  if (isSharedPanel) {
    shift = await getActiveShiftByUser(interaction.user.id);
    if (!shift) {
      return replyAutoDelete(interaction, {
        content: 'You do not have an active shift right now.',
      });
    }
  } else {
    const shiftId = Number(shiftIdRaw);
    if (!shiftId) {
      return replyAutoDelete(interaction, { content: 'Invalid check reference.' });
    }

    shift = await getShiftById(shiftId);
    if (!shift || shift.user_id !== interaction.user.id) {
      return replyAutoDelete(interaction, { content: 'This active check does not belong to you.' });
    }
  }

  const disabledRow = isSharedPanel
    ? null
    : new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`sab:afk_confirm:${shift.id}`)
          .setLabel("I'm Active")
          .setStyle(ButtonStyle.Success)
          .setDisabled(true)
      );

  if (shift.status !== 'active' || !shift.pending_afk_since) {
    if (isSharedPanel) {
      return replyAutoDelete(interaction, {
        content: 'You do not have a pending active duty verification check right now.',
      });
    }
    return interaction.update({
      content: 'This active check has already been processed or expired.',
      components: [disabledRow],
    });
  }

  const settings = getSettings();
  const pendingSince = parseUtcDate(shift.pending_afk_since);
  const elapsedMins = pendingSince ? (Date.now() - pendingSince.getTime()) / 60000 : Infinity;

  if (elapsedMins > settings.afk_response_window_mins) {
    if (isSharedPanel) {
      return replyAutoDelete(interaction, {
        content: 'Your response window has expired. This check has been flagged for review.',
      });
    }
    return interaction.update({
      content: 'Response window expired. This check has been flagged for review.',
      components: [disabledRow],
    });
  }

  const nextAfkStr = toUtcMysqlDateTime(
    getNextAfkCheckDate(settings.afk_min_mins, settings.afk_max_mins)
  );

  await getPool().execute(
    `UPDATE shifts SET
      pending_afk_since = NULL,
      afk_misses = 0,
      next_afk_check_at = ?
     WHERE id = ?`,
    [nextAfkStr, shift.id]
  );

  await logShiftEvent(
    shift.id,
    interaction.user.id,
    'afk_pass',
    `Passed active check within ${elapsedMins.toFixed(1)} min(s).`
  );
  logger.info('AFK', `${shift.username} passed active check for shift #${shift.id}.`);

  const embed = new EmbedBuilder()
    .setColor(0x10b981)
    .setTitle('Active Check Confirmed')
    .setDescription('Thank you for confirming. Your shift remains active.')
    .setTimestamp();

  if (isSharedPanel) {
    return replyAutoDelete(interaction, { embeds: [embed] });
  }

  return interaction.update({ embeds: [embed], components: [disabledRow] });
}

async function handleInteraction(interaction) {
  try {
    if (interaction.isChatInputCommand()) {
      const command = interaction.client.commands.get(interaction.commandName);
      if (!command) return;
      await command.execute(interaction);
      return;
    }

    if (interaction.isButton()) {
      const { customId } = interaction;
      logger.debug('BOT', `Button click: ${customId} by ${interaction.user.id} (${interaction.guildId ? 'panel' : 'dm'})`);
      if (customId === 'sab:clock_in') {
        await handleClockIn(interaction);
      } else if (customId === 'sab:break_toggle') {
        await handleBreakToggle(interaction);
      } else if (customId === 'sab:break_start') {
        await handleBreakStart(interaction);
      } else if (customId === 'sab:break_end') {
        await handleBreakEnd(interaction);
      } else if (customId === 'sab:clock_out') {
        await handleClockOut(interaction);
      } else if (customId === 'sab:afk_confirm') {
        await handleAfkConfirm(interaction);
      } else if (customId.startsWith('sab:afk_confirm:')) {
        const shiftId = customId.split(':')[2];
        await handleAfkConfirm(interaction, shiftId);
      }
    }
  } catch (err) {
    logger.error('BOT', `Interaction error (${interaction.id}).`, err);
    const payload = {
      content: 'An error occurred while processing this interaction.',
      ephemeral: true,
    };
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await replyAutoDelete(interaction, payload).catch(() => {});
    }
  }
}

module.exports = {
  handleInteraction,
  buildControlRow,
  sendLogEmbed,
  syncStoredDmControl,
  TIMER_STATE_LABELS,
};
