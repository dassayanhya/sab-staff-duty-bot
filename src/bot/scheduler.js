'use strict';

const {
  EmbedBuilder,
} = require('discord.js');
const logger = require('../logger');
const {
  getPool,
  getSettings,
  getOpenShifts,
  logShiftEvent,
  transitionTimerState,
  getNextAfkCheckDate,
  toUtcMysqlDateTime,
  parseUtcDate,
  formatDuration,
  computeActiveSeconds,
} = require('../db');
const { scheduleStatusUpdate } = require('./statusEmbed');

let timerHandle = null;
let isRunning = false;
let lastStatusFallbackAt = 0;

async function sendToChannel(client, channelId, payload) {
  if (!channelId) return null;
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel && channel.isTextBased()) {
      return await channel.send(payload);
    }
  } catch (err) {
    logger.warn('BOT', `Failed to send message to channel ${channelId}.`, err);
  }
  return null;
}

const AFK_PING_DELETE_MS = 2 * 60 * 1000;

async function sendDm(client, userId, payload) {
  try {
    const user = await client.users.fetch(userId);
    await user.send(payload);
    return true;
  } catch (err) {
    if (err?.code === 50007) {
      logger.debug('BOT', `User ${userId} has DMs closed (50007).`);
    } else {
      logger.warn('BOT', `Failed to DM user ${userId}.`, err);
    }
    return false;
  }
}

async function runSchedulerTick(client) {
  if (isRunning) return;
  isRunning = true;

  try {
    const settings = getSettings();
    const guildId = settings.guild_id || process.env.DISCORD_GUILD_ID;
    const guild = guildId ? client.guilds.cache.get(guildId) : null;
    if (!guild) return;

    const shifts = await getOpenShifts();
    if (shifts.length === 0) return;

    const monitoredSet = new Set(settings.monitored_vc_ids);
    const afkExcludedSet = new Set(settings.afk_excluded_user_ids || []);
    const pool = getPool();
    const now = new Date();
    const nowStr = toUtcMysqlDateTime(now);

    for (const shift of shifts) {
      if (shift.status !== 'active') continue;

      const voiceState = guild.voiceStates.cache.get(shift.user_id) || null;
      const currentVcId = voiceState?.channelId || null;
      const inMonitored = Boolean(currentVcId && monitoredSet.has(currentVcId));
      const isMutedAndDeafened = Boolean(
        inMonitored &&
        (voiceState.selfMute || voiceState.serverMute) &&
        (voiceState.selfDeaf || voiceState.serverDeaf)
      );

      // 1. Missing from Monitored VC Escalation
      if (monitoredSet.size > 0 && !inMonitored) {
        if (!shift.vc_missing_since) {
          await pool.execute(
            'UPDATE shifts SET vc_missing_since = ?, current_vc_id = ? WHERE id = ?',
            [nowStr, currentVcId, shift.id]
          );
          shift.vc_missing_since = nowStr;
        }

        const missingSince = parseUtcDate(shift.vc_missing_since);
        const missingMins = missingSince ? (now.getTime() - missingSince.getTime()) / 60000 : 0;

        if (missingMins >= settings.vc_force_out_mins) {
          const totalActiveSeconds = computeActiveSeconds(shift, now);
          const endReason = 'Forced clock-out: Not in monitored VC after 2 warnings';

          await pool.execute(
            `UPDATE shifts SET
              status = 'auto_ended',
              clock_out_at = ?,
              total_active_seconds = ?,
              accumulated_active_seconds = ?,
              last_state_changed_at = ?,
              vc_missing_since = NULL,
              mute_deaf_since = NULL,
              pending_afk_since = NULL,
              flagged_for_review = TRUE,
              review_status = 'pending',
              end_reason = ?
             WHERE id = ?`,
            [nowStr, totalActiveSeconds, totalActiveSeconds, nowStr, endReason, shift.id]
          );

          await logShiftEvent(
            shift.id,
            shift.user_id,
            'force_clock_out',
            `${endReason}. Active duration: ${formatDuration(totalActiveSeconds)}.`
          );

          logger.warn('VC', `Forced clock-out for ${shift.username} (shift #${shift.id}) after ${missingMins.toFixed(1)}m out of VC.`);

          const alertEmbed = new EmbedBuilder()
            .setColor(0xef4444)
            .setTitle(`Forced Clock-Out - Shift #${shift.id}`)
            .setDescription(`<@${shift.user_id}> (${shift.username}) was automatically clocked out.`)
            .addFields(
              { name: 'Reason', value: endReason, inline: false },
              { name: 'Active Time', value: formatDuration(totalActiveSeconds), inline: true },
              { name: 'Review Status', value: 'Pending Higher-Up Review', inline: true }
            )
            .setTimestamp();

          await sendToChannel(client, settings.review_channel_id, { embeds: [alertEmbed] });
          await sendToChannel(client, settings.log_channel_id, { embeds: [alertEmbed] });
          await sendDm(client, shift.user_id, { embeds: [alertEmbed] });
          scheduleStatusUpdate(client);
          continue;
        }

        if (missingMins >= settings.vc_warn_2_mins && Number(shift.vc_warnings) < 2) {
          await pool.execute('UPDATE shifts SET vc_warnings = 2 WHERE id = ?', [shift.id]);
          await logShiftEvent(
            shift.id,
            shift.user_id,
            'vc_warn',
            `Warning 2/2: Missing from monitored VC for ${missingMins.toFixed(1)} min(s).`
          );
          logger.warn('VC', `Warning 2/2 sent to ${shift.username} (shift #${shift.id}).`);

          const warnEmbed = new EmbedBuilder()
            .setColor(0xf97316)
            .setTitle('Final VC Warning (2/2)')
            .setDescription(
              `You have been outside a monitored staff voice channel for **${Math.floor(missingMins)} minute(s)**.\n` +
              `Return immediately or you will be **forcefully clocked out** at **${settings.vc_force_out_mins} minutes** and flagged for review.`
            )
            .setTimestamp();

          await sendDm(client, shift.user_id, { embeds: [warnEmbed] });
          await sendToChannel(client, settings.log_channel_id, {
            content: `<@${shift.user_id}>`,
            embeds: [warnEmbed],
          });
        } else if (missingMins >= settings.vc_warn_1_mins && Number(shift.vc_warnings) < 1) {
          await pool.execute('UPDATE shifts SET vc_warnings = 1 WHERE id = ?', [shift.id]);
          await logShiftEvent(
            shift.id,
            shift.user_id,
            'vc_warn',
            `Warning 1/2: Missing from monitored VC for ${missingMins.toFixed(1)} min(s).`
          );
          logger.warn('VC', `Warning 1/2 sent to ${shift.username} (shift #${shift.id}).`);

          const warnEmbed = new EmbedBuilder()
            .setColor(0xf59e0b)
            .setTitle('VC Absence Warning (1/2)')
            .setDescription(
              `You have been outside a monitored staff voice channel for **${Math.floor(missingMins)} minute(s)**.\n` +
              `Please rejoin a monitored VC or take a break if stepping away.`
            )
            .setTimestamp();

          await sendDm(client, shift.user_id, { embeds: [warnEmbed] });
          await sendToChannel(client, settings.log_channel_id, {
            content: `<@${shift.user_id}>`,
            embeds: [warnEmbed],
          });
        }
      } else if (inMonitored && (shift.vc_missing_since || Number(shift.vc_warnings) > 0)) {
        await pool.execute(
          'UPDATE shifts SET vc_missing_since = NULL, vc_warnings = 0, current_vc_id = ? WHERE id = ?',
          [currentVcId, shift.id]
        );
      }

      // 2. Muted & Deafened Detection (2-Warning Pause)
      if (isMutedAndDeafened) {
        if (!shift.mute_deaf_since) {
          await pool.execute(
            'UPDATE shifts SET mute_deaf_since = ?, mute_deaf_warned = FALSE WHERE id = ?',
            [nowStr, shift.id]
          );
          shift.mute_deaf_since = nowStr;
          shift.mute_deaf_warned = 0;
        }

        const mdSince = parseUtcDate(shift.mute_deaf_since);
        const mdMins = mdSince ? (now.getTime() - mdSince.getTime()) / 60000 : 0;
        const currentMdWarnings = Number(shift.mute_deaf_warnings) || 0;

        if (mdMins >= settings.mute_deaf_limit_mins && currentMdWarnings === 0) {
          // 1st warning: timer KEEPS running, reset timer anchor for 2nd warning window
          await pool.execute(
            `UPDATE shifts
             SET mute_deaf_warned = TRUE, mute_deaf_warnings = 1, mute_deaf_since = ?
             WHERE id = ?`,
            [nowStr, shift.id]
          );
          await logShiftEvent(
            shift.id,
            shift.user_id,
            'mute_deaf_warn',
            `Warning 1/2: Muted and deafened in monitored VC <#${currentVcId}> for ${mdMins.toFixed(1)} min(s). Timer still running.`
          );
          logger.warn('VC', `Mute/deafen warning 1/2 sent to ${shift.username} (shift #${shift.id}, timer still counting).`);

          const mdEmbed = new EmbedBuilder()
            .setColor(0xf59e0b)
            .setTitle('Mute & Deafen Warning (1/2)')
            .setDescription(
              `You have been **muted and deafened** in <#${currentVcId}> for over **${settings.mute_deaf_limit_mins} minutes**.\n` +
              'Your timer is still running for now. Please unmute/undeafen or switch to **On Break** before a 2nd warning pauses your timer.'
            )
            .setTimestamp();

          await sendToChannel(client, settings.log_channel_id, {
            content: `<@${shift.user_id}>`,
            embeds: [mdEmbed],
          });
          await sendDm(client, shift.user_id, { embeds: [mdEmbed] });
        } else if (mdMins >= settings.mute_deaf_limit_mins && currentMdWarnings === 1) {
          // 2nd warning: send warning AND pause timer (paused_muted)
          await pool.execute(
            'UPDATE shifts SET mute_deaf_warned = TRUE, mute_deaf_warnings = 2 WHERE id = ?',
            [shift.id]
          );
          await logShiftEvent(
            shift.id,
            shift.user_id,
            'mute_deaf_warn',
            `Warning 2/2: Still muted and deafened in monitored VC <#${currentVcId}>. Timer paused (paused_muted).`
          );
          await transitionTimerState(shift.id, 'paused_muted', 'muted_and_deafened');
          logger.warn('VC', `Mute/deafen warning 2/2 sent to ${shift.username} (shift #${shift.id}); timer paused_muted.`);

          const mdEmbed = new EmbedBuilder()
            .setColor(0xef4444)
            .setTitle('Mute & Deafen Warning (2/2) — Timer Paused')
            .setDescription(
              `You remained **muted and deafened** in <#${currentVcId}> after your first warning.\n` +
              'Your active duty timer is now **paused** (`Paused · Muted`). Unmute or undeafen to resume counting.'
            )
            .setTimestamp();

          await sendToChannel(client, settings.log_channel_id, {
            content: `<@${shift.user_id}>`,
            embeds: [mdEmbed],
          });
          await sendDm(client, shift.user_id, { embeds: [mdEmbed] });
          scheduleStatusUpdate(client);
        }
      } else if (shift.mute_deaf_since || Number(shift.mute_deaf_warnings) > 0 || shift.timer_state === 'paused_muted') {
        await pool.execute(
          'UPDATE shifts SET mute_deaf_since = NULL, mute_deaf_warned = FALSE, mute_deaf_warnings = 0 WHERE id = ?',
          [shift.id]
        );
        if (inMonitored && shift.timer_state === 'paused_muted') {
          await transitionTimerState(shift.id, 'counting', 'unmuted_undeafened');
          scheduleStatusUpdate(client);
        }
      }

      // 3. Randomized Active Check (Anti-Timer)
      if (afkExcludedSet.has(shift.user_id)) {
        if (shift.pending_afk_since || Number(shift.afk_misses) > 0) {
          await pool.execute(
            'UPDATE shifts SET pending_afk_since = NULL, afk_misses = 0 WHERE id = ?',
            [shift.id]
          );
        }
      } else if (shift.pending_afk_since) {
        const pendingSince = parseUtcDate(shift.pending_afk_since);
        const pendingMins = pendingSince ? (now.getTime() - pendingSince.getTime()) / 60000 : 0;

        if (pendingMins >= settings.afk_response_window_mins) {
          const nextAfkMisses = (Number(shift.afk_misses) || 0) + 1;

          if (nextAfkMisses >= 2) {
            const totalActiveSeconds = computeActiveSeconds(shift, now);
            const endReason = 'Forced clock-out: Missed 2 Active Duty Verification checks';

            await pool.execute(
              `UPDATE shifts SET
                status = 'auto_ended',
                clock_out_at = ?,
                total_active_seconds = ?,
                accumulated_active_seconds = ?,
                last_state_changed_at = ?,
                vc_missing_since = NULL,
                mute_deaf_since = NULL,
                pending_afk_since = NULL,
                afk_misses = ?,
                flagged_for_review = TRUE,
                review_status = 'pending',
                end_reason = ?
               WHERE id = ?`,
              [nowStr, totalActiveSeconds, totalActiveSeconds, nowStr, nextAfkMisses, endReason, shift.id]
            );

            await logShiftEvent(
              shift.id,
              shift.user_id,
              'force_clock_out',
              `${endReason}. Active duration: ${formatDuration(totalActiveSeconds)}.`
            );

            logger.warn('AFK', `Forced clock-out for ${shift.username} (shift #${shift.id}) after missing ${nextAfkMisses} active checks.`);

            const alertEmbed = new EmbedBuilder()
              .setColor(0xef4444)
              .setTitle(`Forced Clock-Out - Shift #${shift.id}`)
              .setDescription(`<@${shift.user_id}> (${shift.username}) was automatically clocked out.`)
              .addFields(
                { name: 'Reason', value: endReason, inline: false },
                { name: 'Active Time', value: formatDuration(totalActiveSeconds), inline: true },
                { name: 'Review Status', value: 'Pending Higher-Up Review', inline: true }
              )
              .setTimestamp();

            await sendToChannel(client, settings.review_channel_id, { embeds: [alertEmbed] });
            await sendToChannel(client, settings.log_channel_id, { embeds: [alertEmbed] });
            await sendDm(client, shift.user_id, { embeds: [alertEmbed] });
            scheduleStatusUpdate(client);
            continue;
          }

          const nextAfkStr = toUtcMysqlDateTime(
            getNextAfkCheckDate(settings.afk_min_mins, settings.afk_max_mins)
          );

          await pool.execute(
            `UPDATE shifts SET
              pending_afk_since = NULL,
              afk_misses = ?,
              next_afk_check_at = ?
             WHERE id = ?`,
            [nextAfkMisses, nextAfkStr, shift.id]
          );

          await logShiftEvent(
            shift.id,
            shift.user_id,
            'afk_miss',
            `Missed active duty verification (${nextAfkMisses}/2, no response within ${settings.afk_response_window_mins} min(s)).`
          );
          logger.warn('AFK', `${shift.username} missed active check ${nextAfkMisses}/2 for shift #${shift.id}.`);

          const missEmbed = new EmbedBuilder()
            .setColor(0xf59e0b)
            .setTitle(`Missed Active Check (${nextAfkMisses}/2) - Shift #${shift.id}`)
            .setDescription(
              `<@${shift.user_id}> (${shift.username}) did not respond to the active verification check within **${settings.afk_response_window_mins} minutes**.\n` +
              'Missing the next check will result in a **forced clock-out** and **flag for review**.'
            )
            .setTimestamp();

          await sendToChannel(client, settings.log_channel_id, {
            content: `<@${shift.user_id}>`,
            embeds: [missEmbed],
          });
          await sendDm(client, shift.user_id, { embeds: [missEmbed] });
        }
      } else if (inMonitored && shift.next_afk_check_at) {
        const nextCheck = parseUtcDate(shift.next_afk_check_at);
        if (nextCheck && now.getTime() >= nextCheck.getTime()) {
          await pool.execute(
            'UPDATE shifts SET pending_afk_since = ? WHERE id = ?',
            [nowStr, shift.id]
          );

          await logShiftEvent(
            shift.id,
            shift.user_id,
            'afk_sent',
            `Sent randomized active check (window: ${settings.afk_response_window_mins} min(s)).`
          );
          logger.info('AFK', `Sent randomized active check to ${shift.username} (shift #${shift.id}).`);

          const targetChannelId = settings.panel_channel_id || settings.log_channel_id;
          if (!settings.panel_channel_id) {
            logger.warn('AFK', 'panel_channel_id is not configured; falling back to log_channel_id for active check notification.');
          }

          if (targetChannelId) {
            const sentMsg = await sendToChannel(client, targetChannelId, {
              content:
                `<@${shift.user_id}> — **Active Duty Verification**! ` +
                `Click **I'm Active** on the verification panel above within **${settings.afk_response_window_mins} minutes** to confirm. ` +
                '*(This reminder deletes in 2 minutes.)*',
            });

            if (sentMsg) {
              setTimeout(() => {
                sentMsg.delete().catch(() => {});
              }, AFK_PING_DELETE_MS).unref();
            }
          } else {
            logger.warn('AFK', `Could not send active check notification for ${shift.username} (shift #${shift.id}): no panel or log channel set.`);
          }
        }
      }
    }
  } catch (err) {
    logger.error('BOT', 'Error in scheduler tick.', err);
  } finally {
    // 60-second fallback tick for public staff status embed
    if (Date.now() - lastStatusFallbackAt >= 60000) {
      lastStatusFallbackAt = Date.now();
      scheduleStatusUpdate(client);
    }
    isRunning = false;
  }
}

function startScheduler(client, intervalMs = 30000) {
  if (timerHandle) return timerHandle;
  logger.info('BOT', `Background scheduler started (interval: ${intervalMs / 1000}s).`);
  timerHandle = setInterval(() => {
    runSchedulerTick(client);
  }, intervalMs);
  return timerHandle;
}

function stopScheduler() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
    logger.info('BOT', 'Background scheduler stopped.');
  }
}

module.exports = {
  startScheduler,
  stopScheduler,
  runSchedulerTick,
};
