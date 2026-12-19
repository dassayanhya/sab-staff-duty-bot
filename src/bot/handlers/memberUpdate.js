'use strict';

const { AuditLogEvent, EmbedBuilder } = require('discord.js');
const logger = require('../../logger');
const {
  getPool,
  getSettings,
  getActiveShiftByUser,
  upsertStaffProfile,
  syncStaffIdentity,
  insertRoleHistory,
  logShiftEvent,
  toUtcMysqlDateTime,
  computeActiveSeconds,
  formatDuration,
} = require('../../db');
const { extractMemberIdentity } = require('../staffSync');
const { scheduleStatusUpdate } = require('../statusEmbed');

async function fetchRoleUpdaterId(guild, targetUserId) {
  try {
    const logs = await guild.fetchAuditLogs({
      type: AuditLogEvent.MemberRoleUpdate,
      limit: 1,
    });
    const entry = logs.entries.first();
    if (!entry) return null;
    if (entry.targetId !== targetUserId) return null;
    if (Date.now() - entry.createdTimestamp > 15000) return null;
    return entry.executorId || null;
  } catch {
    // Missing ViewAuditLog permission or transient failure; non-blocking
    return null;
  }
}

async function handleGuildMemberUpdate(oldMember, newMember) {
  if (newMember.user?.bot) return;

  const settings = getSettings();
  const monitoredRoles = new Set(settings.staff_role_ids);
  if (monitoredRoles.size === 0) return;

  const identity = extractMemberIdentity(newMember);

  const oldMonitored = oldMember.roles.cache.filter((r) => monitoredRoles.has(r.id));
  const newMonitored = newMember.roles.cache.filter((r) => monitoredRoles.has(r.id));

  const addedRoles = newMonitored.filter((r) => !oldMonitored.has(r.id));
  const removedRoles = oldMonitored.filter((r) => !newMonitored.has(r.id));

  // If no monitored role changed, still keep existing profile identity in sync
  if (addedRoles.size === 0 && removedRoles.size === 0) {
    if (newMonitored.size > 0) {
      await syncStaffIdentity(
        identity.user_id,
        identity.username,
        identity.display_name,
        identity.avatar_url
      );
    }
    return;
  }

  const now = new Date();
  const nowStr = toUtcMysqlDateTime(now);
  const changedBy = await fetchRoleUpdaterId(newMember.guild, newMember.id);
  const remainingRoleIds = newMonitored.map((r) => r.id);
  const isCurrentlyStaff = remainingRoleIds.length > 0;

  // Ensure profile exists & update state BEFORE inserting role history (FK requirement)
  await upsertStaffProfile({
    ...identity,
    is_currently_staff: isCurrentlyStaff,
    current_roles: remainingRoleIds,
    last_role_added_at: addedRoles.size > 0 ? nowStr : null,
    last_role_removed_at: removedRoles.size > 0 ? nowStr : null,
  });

  for (const role of addedRoles.values()) {
    await insertRoleHistory({
      user_id: newMember.id,
      role_id: role.id,
      role_name: role.name,
      action: 'added',
      changed_by: changedBy,
    });
    logger.info(
      'BOT',
      `Staff role added: ${role.name} (${role.id}) -> ${identity.display_name} (${newMember.id})` +
        (changedBy ? ` by ${changedBy}` : '')
    );
  }

  for (const role of removedRoles.values()) {
    await insertRoleHistory({
      user_id: newMember.id,
      role_id: role.id,
      role_name: role.name,
      action: 'removed',
      changed_by: changedBy,
    });
    logger.info(
      'BOT',
      `Staff role removed: ${role.name} (${role.id}) <- ${identity.display_name} (${newMember.id})` +
        (changedBy ? ` by ${changedBy}` : '')
    );
  }

  // If all monitored roles were removed, force clock-out any open shift
  if (!isCurrentlyStaff && removedRoles.size > 0) {
    const openShift = await getActiveShiftByUser(newMember.id);
    if (openShift) {
      const totalActiveSeconds = computeActiveSeconds(openShift, now);
      const endReason = 'Staff role removed';

      await getPool().execute(
        `UPDATE shifts SET
          status = 'auto_ended',
          clock_out_at = ?,
          break_started_at = NULL,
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
        [nowStr, totalActiveSeconds, totalActiveSeconds, nowStr, endReason, openShift.id]
      );

      await logShiftEvent(
        openShift.id,
        newMember.id,
        'force_clock_out',
        `Forced clock-out: ${endReason}. Active duration: ${formatDuration(totalActiveSeconds)}.`
      );

      logger.warn(
        'BOT',
        `Forced clock-out for ${identity.display_name} (shift #${openShift.id}): ${endReason}.`
      );

      if (settings.review_channel_id) {
        try {
          const reviewCh = await newMember.client.channels.fetch(settings.review_channel_id);
          if (reviewCh && reviewCh.isTextBased()) {
            const alertEmbed = new EmbedBuilder()
              .setColor(0xef4444)
              .setTitle(`Forced Clock-Out - Shift #${openShift.id}`)
              .setDescription(`<@${newMember.id}> (${identity.display_name}) was automatically clocked out.`)
              .addFields(
                { name: 'Reason', value: endReason, inline: false },
                { name: 'Active Time', value: formatDuration(totalActiveSeconds), inline: true },
                { name: 'Review Status', value: 'Pending Higher-Up Review', inline: true }
              )
              .setTimestamp();
            await reviewCh.send({ embeds: [alertEmbed] });
          }
        } catch (err) {
          logger.warn('BOT', `Failed to notify review channel ${settings.review_channel_id}.`, err);
        }
      }

      scheduleStatusUpdate(newMember.client);
    }
  }
}

module.exports = { handleGuildMemberUpdate };
