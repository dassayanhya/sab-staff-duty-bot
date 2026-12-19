'use strict';

const logger = require('../../logger');
const {
  getPool,
  getSettings,
  getActiveShiftByUser,
  logShiftEvent,
  transitionTimerState,
  syncStaffIdentity,
  toUtcMysqlDateTime,
} = require('../../db');
const { scheduleStatusUpdate } = require('../statusEmbed');

function formatChannelLabel(guild, channelId) {
  if (!channelId) return 'None';
  const ch = guild.channels.cache.get(channelId);
  return ch ? `#${ch.name} (${channelId})` : channelId;
}

async function handleVoiceStateUpdate(oldState, newState) {
  const userId = newState.id || oldState.id;
  if (!userId) return;

  const shift = await getActiveShiftByUser(userId);
  if (!shift || shift.status !== 'active') return;

  const settings = getSettings();
  const monitoredSet = new Set(settings.monitored_vc_ids);
  const guild = newState.guild || oldState.guild;
  const oldChannelId = oldState.channelId || null;
  const newChannelId = newState.channelId || null;

  const wasInMonitored = Boolean(oldChannelId && monitoredSet.has(oldChannelId));
  const isInMonitored = Boolean(newChannelId && monitoredSet.has(newChannelId));

  const isMutedAndDeafened = Boolean(
    newChannelId &&
    (newState.selfMute || newState.serverMute) &&
    (newState.selfDeaf || newState.serverDeaf)
  );

  const nowStr = toUtcMysqlDateTime(new Date());
  const pool = getPool();
  const updates = [];
  const params = [];

  if (oldChannelId !== newChannelId) {
    updates.push('current_vc_id = ?');
    params.push(newChannelId);

    if (!oldChannelId && newChannelId) {
      if (isInMonitored) {
        await logShiftEvent(
          shift.id,
          userId,
          'vc_join',
          `Joined monitored VC ${formatChannelLabel(guild, newChannelId)}.`
        );
        logger.debug('VC', `${shift.username} joined monitored VC ${formatChannelLabel(guild, newChannelId)}.`);
      }
    } else if (oldChannelId && !newChannelId) {
      if (wasInMonitored) {
        await logShiftEvent(
          shift.id,
          userId,
          'vc_leave',
          `Left monitored VC ${formatChannelLabel(guild, oldChannelId)}.`
        );
        logger.debug('VC', `${shift.username} left monitored VC ${formatChannelLabel(guild, oldChannelId)}.`);
      }
    } else if (oldChannelId && newChannelId) {
      if (wasInMonitored) {
        updates.push('vc_hops = vc_hops + 1');
        const hopDetails =
          `Hopped from ${formatChannelLabel(guild, oldChannelId)} ` +
          `to ${formatChannelLabel(guild, newChannelId)} (${nowStr} UTC).`;
        await logShiftEvent(shift.id, userId, 'vc_hop', hopDetails);
        logger.info('VC', `${shift.username} VC hop: ${hopDetails}`);
      } else if (isInMonitored) {
        await logShiftEvent(
          shift.id,
          userId,
          'vc_join',
          `Moved into monitored VC ${formatChannelLabel(guild, newChannelId)}.`
        );
        logger.debug('VC', `${shift.username} moved into monitored VC ${formatChannelLabel(guild, newChannelId)}.`);
      }
    }

    // Reconcile VC missing timer & warnings
    if (isInMonitored) {
      if (shift.vc_missing_since || shift.vc_warnings > 0) {
        updates.push('vc_missing_since = NULL', 'vc_warnings = 0');
        logger.debug('VC', `${shift.username} returned to monitored VC; cleared absence timer.`);
      }
    } else if (monitoredSet.size > 0 && !shift.vc_missing_since) {
      updates.push('vc_missing_since = ?');
      params.push(nowStr);
    }
  }

  // Track mute & deafen while inside a monitored VC
  if (isInMonitored && isMutedAndDeafened) {
    if (!shift.mute_deaf_since) {
      updates.push('mute_deaf_since = ?', 'mute_deaf_warned = FALSE');
      params.push(nowStr);
      logger.debug('VC', `${shift.username} is now muted & deafened in monitored VC ${newChannelId}.`);
    }
  } else if (shift.mute_deaf_since || Number(shift.mute_deaf_warnings) > 0) {
    updates.push('mute_deaf_since = NULL', 'mute_deaf_warned = FALSE', 'mute_deaf_warnings = 0');
    logger.debug('VC', `${shift.username} cleared mute/deafen state and warning counter.`);
  }

  if (updates.length > 0) {
    params.push(shift.id);
    await pool.execute(`UPDATE shifts SET ${updates.join(', ')} WHERE id = ?`, params);
  }

  // State machine transitions
  const currentState = shift.timer_state || 'pending_vc';
  if (isInMonitored) {
    if (currentState === 'paused_muted' && !isMutedAndDeafened) {
      await transitionTimerState(shift.id, 'counting', 'unmuted_undeafened');
    } else if (currentState === 'pending_vc' || currentState === 'paused_vc') {
      await transitionTimerState(shift.id, 'counting', 'joined_monitored_vc');
    }
  } else if (currentState === 'counting') {
    await transitionTimerState(shift.id, 'paused_vc', 'left_monitored_vc');
  }

  if (oldChannelId !== newChannelId) {
    const member = newState.member || oldState.member;
    if (member?.user) {
      await syncStaffIdentity(
        member.id,
        member.user.username || member.user.tag || member.id,
        member.displayName || member.user.globalName || member.user.username || member.id,
        member.user.displayAvatarURL({ extension: 'png', size: 128 })
      ).catch(() => {});
    }
    scheduleStatusUpdate(newState.client || oldState.client);
  }
}

module.exports = { handleVoiceStateUpdate };
