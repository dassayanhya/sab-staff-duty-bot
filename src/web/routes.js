'use strict';

const express = require('express');
const logger = require('../logger');
const {
  getPool,
  getSettings,
  refreshSettings,
  updateSettings,
  getOpenShifts,
  getReviewQueue,
  getPendingReviewCount,
  getHoursLoggedToday,
  getLeaderboard,
  getShiftById,
  logShiftEvent,
  getStaffRoster,
  getStaffProfileDetail,
  updateStaffNotes,
  computeActiveSeconds,
  formatDuration,
  parseUtcDate,
} = require('../db');
const { forceStatusUpdate } = require('../bot/statusEmbed');

const TIMER_LABELS = {
  counting: 'Counting',
  pending_vc: 'Pending VC',
  paused_vc: 'Paused · VC',
  paused_muted: 'Paused · Muted',
  on_break: 'On Break',
};

function parseIdList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

function resolveRoleNames(roleIds, discordClient) {
  const settings = getSettings();
  const guildId = settings.guild_id || process.env.DISCORD_GUILD_ID;
  const guild = discordClient && guildId ? discordClient.guilds.cache.get(guildId) : null;
  return (roleIds || []).map((id) => {
    const role = guild ? guild.roles.cache.get(id) : null;
    return {
      id,
      name: role ? role.name : id,
    };
  });
}

function enrichLiveShift(shift, discordClient) {
  const settings = getSettings();
  const guildId = settings.guild_id || process.env.DISCORD_GUILD_ID;
  const guild = discordClient && guildId ? discordClient.guilds.cache.get(guildId) : null;
  const channel = shift.current_vc_id && guild ? guild.channels.cache.get(shift.current_vc_id) : null;

  const activeSeconds = computeActiveSeconds(shift);
  const muteDeafSince = parseUtcDate(shift.mute_deaf_since);
  const muteDeafMins = muteDeafSince
    ? Math.max(0, Math.floor((Date.now() - muteDeafSince.getTime()) / 60000))
    : 0;
  const timerState = shift.timer_state || (shift.status === 'on_break' ? 'on_break' : 'pending_vc');

  return {
    ...shift,
    timer_state: timerState,
    timer_label: TIMER_LABELS[timerState] || timerState,
    vc_name: channel ? `#${channel.name}` : (shift.current_vc_id ? shift.current_vc_id : '—'),
    in_monitored_vc: Boolean(
      shift.current_vc_id && settings.monitored_vc_ids.includes(shift.current_vc_id)
    ),
    active_seconds: activeSeconds,
    active_formatted: formatDuration(activeSeconds),
    is_muted_deafened: Boolean(shift.mute_deaf_since),
    mute_deaf_mins: muteDeafMins,
    pending_afk: Boolean(shift.pending_afk_since),
  };
}

function createRoutes(discordClient) {
  const router = express.Router();

  // Shared template locals for layout shell
  router.use(async (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    try {
      const env = process.env.NODE_ENV || 'development';
      res.locals.env = env;
      res.locals.bindHost = env === 'production' ? (process.env.HOST || '0.0.0.0') : '127.0.0.1';
      res.locals.botReady = Boolean(discordClient && discordClient.isReady());
      res.locals.pendingReviews = await getPendingReviewCount();
      res.locals.quickSearch = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      next();
    } catch (err) {
      next(err);
    }
  });

  // ---- Health Check ----
  router.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      mode: process.env.NODE_ENV || 'development',
      botReady: Boolean(discordClient && discordClient.isReady()),
    });
  });

  // ---- Overview (/) & Live Duty (/live) ----
  async function renderLivePage(req, res, next, pageKey, pageTitle) {
    try {
      const [openShifts, hoursToday, pendingReviews] = await Promise.all([
        getOpenShifts(),
        getHoursLoggedToday(),
        getPendingReviewCount(),
      ]);
      const enriched = openShifts.map((s) => enrichLiveShift(s, discordClient));

      const countingCount = enriched.filter((s) => s.timer_state === 'counting').length;
      const pausedOrBreakCount = enriched.filter((s) => s.timer_state !== 'counting').length;

      res.render('live', {
        page: pageKey,
        pageTitle,
        shifts: enriched,
        stats: {
          activeStaff: countingCount,
          pausedOrBreak: pausedOrBreakCount,
          pendingReviews,
          hoursToday: hoursToday.toFixed(1),
        },
      });
    } catch (err) {
      next(err);
    }
  }

  router.get('/', (req, res, next) => renderLivePage(req, res, next, 'overview', 'Overview'));
  router.get('/live', (req, res, next) => renderLivePage(req, res, next, 'live', 'Live Duty'));

  router.get('/api/live', async (req, res, next) => {
    try {
      const openShifts = await getOpenShifts();
      res.json({
        shifts: openShifts.map((s) => enrichLiveShift(s, discordClient)),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      next(err);
    }
  });

  // ---- Review Queue ----
  router.get('/review', async (req, res, next) => {
    try {
      const queue = await getReviewQueue();
      const enriched = queue.map((s) => ({
        ...s,
        active_formatted: formatDuration(s.total_active_seconds || computeActiveSeconds(s)),
        break_formatted: formatDuration(s.total_break_seconds || 0),
        timer_label: TIMER_LABELS[s.timer_state] || s.timer_state || '—',
      }));

      res.render('review', {
        page: 'review',
        pageTitle: 'Review Queue',
        queue: enriched,
        pendingCount: enriched.filter((s) => s.review_status === 'pending').length,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/review', async (req, res, next) => {
    try {
      const queue = await getReviewQueue();
      res.json({ queue });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/review/:shiftId', async (req, res, next) => {
    try {
      const shiftId = Number(req.params.shiftId);
      const { action, note } = req.body || {};
      if (!shiftId || !['approve', 'penalize'].includes(action)) {
        return res.status(400).json({ error: 'Invalid shiftId or action. Expected approve or penalize.' });
      }

      const shift = await getShiftById(shiftId);
      if (!shift) {
        return res.status(404).json({ error: 'Shift not found.' });
      }

      const newStatus = action === 'approve' ? 'approved' : 'penalized';
      await getPool().execute(
        'UPDATE shifts SET review_status = ? WHERE id = ?',
        [newStatus, shiftId]
      );

      const details =
        `Review marked as ${newStatus.toUpperCase()} via web dashboard.` +
        (note ? ` Note: ${String(note).trim()}` : '');
      await logShiftEvent(shiftId, shift.user_id, 'review_action', details);
      logger.info('WEB', `Shift #${shiftId} (${shift.username}) reviewed: ${newStatus}.`);

      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.json({ ok: true, shiftId, review_status: newStatus });
      }
      return res.redirect('/review');
    } catch (err) {
      next(err);
    }
  });

  // ---- Leaderboard ----
  router.get('/leaderboard', async (req, res, next) => {
    try {
      const validPeriods = ['daily', 'weekly', 'monthly', 'all-time'];
      const period = validPeriods.includes(req.query.period) ? req.query.period : 'all-time';
      const rows = await getLeaderboard(period);

      const ranked = rows.map((row, idx) => ({
        rank: idx + 1,
        ...row,
        active_hours: ((Number(row.total_active_seconds) || 0) / 3600).toFixed(2),
        active_formatted: formatDuration(row.total_active_seconds || 0),
        break_formatted: formatDuration(row.total_break_seconds || 0),
      }));

      res.render('leaderboard', {
        page: 'leaderboard',
        pageTitle: 'Leaderboard',
        period,
        rows: ranked,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/leaderboard', async (req, res, next) => {
    try {
      const validPeriods = ['daily', 'weekly', 'monthly', 'all-time'];
      const period = validPeriods.includes(req.query.period) ? req.query.period : 'all-time';
      const rows = await getLeaderboard(period);
      res.json({ period, rows });
    } catch (err) {
      next(err);
    }
  });

  // ---- Staff Directory ----
  router.get('/staff', async (req, res, next) => {
    try {
      const validFilters = ['all', 'active', 'former'];
      const filter = validFilters.includes(req.query.filter) ? req.query.filter : 'active';
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';

      const roster = await getStaffRoster({ filter, search });
      const enriched = roster.map((member) => ({
        ...member,
        role_badges: resolveRoleNames(member.current_roles, discordClient),
        active_hours: (member.total_active_seconds / 3600).toFixed(2),
      }));

      res.render('staff', {
        page: 'staff',
        pageTitle: 'Staff Directory',
        filter,
        search,
        roster: enriched,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/staff', async (req, res, next) => {
    try {
      const validFilters = ['all', 'active', 'former'];
      const filter = validFilters.includes(req.query.filter) ? req.query.filter : 'all';
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const roster = await getStaffRoster({ filter, search });
      res.json({ filter, search, roster });
    } catch (err) {
      next(err);
    }
  });

  // ---- Individual Staff Profile ----
  router.get('/staff/:userId', async (req, res, next) => {
    try {
      const detail = await getStaffProfileDetail(req.params.userId);
      if (!detail) {
        return res.status(404).redirect('/staff');
      }

      const roleBadges = resolveRoleNames(detail.profile.current_roles, discordClient);
      const shifts = detail.shifts.map((s) => ({
        ...s,
        active_formatted: formatDuration(s.total_active_seconds || computeActiveSeconds(s)),
        break_formatted: formatDuration(s.total_break_seconds || 0),
        timer_label: TIMER_LABELS[s.timer_state] || s.timer_state || '—',
      }));

      res.render('staff_profile', {
        page: 'staff',
        pageTitle: `Staff Directory / ${detail.profile.display_name}`,
        profile: detail.profile,
        roleBadges,
        roleHistory: detail.roleHistory,
        shifts,
        stats: {
          ...detail.stats,
          totalActiveHours: (detail.stats.totalActiveSeconds / 3600).toFixed(2),
          avgShiftFormatted: formatDuration(detail.stats.avgShiftSeconds),
        },
        savedNotes: req.query.notes === 'saved',
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/staff/:userId', async (req, res, next) => {
    try {
      const detail = await getStaffProfileDetail(req.params.userId);
      if (!detail) {
        return res.status(404).json({ error: 'Staff profile not found.' });
      }
      res.json(detail);
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/staff/:userId/notes', async (req, res, next) => {
    try {
      const userId = req.params.userId;
      const notes = req.body?.notes ?? '';
      const updated = await updateStaffNotes(userId, notes);
      if (!updated) {
        return res.status(404).json({ error: 'Staff profile not found.' });
      }
      logger.info('WEB', `Updated internal notes for staff profile ${userId}.`);

      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.json({ ok: true, user_id: userId, notes });
      }
      return res.redirect(`/staff/${encodeURIComponent(userId)}?notes=saved`);
    } catch (err) {
      next(err);
    }
  });

  // ---- Settings ----
  router.get('/settings', async (req, res, next) => {
    try {
      const settings = await refreshSettings();
      res.render('settings', {
        page: 'settings',
        pageTitle: 'Settings',
        settings,
        saved: req.query.saved === '1',
        error: req.query.error || null,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/settings', async (req, res, next) => {
    try {
      const settings = await refreshSettings();
      res.json({ settings });
    } catch (err) {
      next(err);
    }
  });

  router.post('/api/settings', async (req, res, next) => {
    try {
      const body = req.body || {};
      const showVcFlag =
        body.show_vc_name_in_public_status === '1' ||
        body.show_vc_name_in_public_status === 'true' ||
        body.show_vc_name_in_public_status === 'on' ||
        body.show_vc_name_in_public_status === true;

      const updated = await updateSettings({
        guild_id: body.guild_id,
        log_channel_id: body.log_channel_id,
        review_channel_id: body.review_channel_id,
        status_channel_id: body.status_channel_id !== undefined ? body.status_channel_id : undefined,
        show_vc_name_in_public_status: showVcFlag,
        monitored_vc_ids: parseIdList(body.monitored_vc_ids),
        staff_role_ids: parseIdList(body.staff_role_ids),
        afk_excluded_user_ids: parseIdList(body.afk_excluded_user_ids),
        vc_warn_1_mins: body.vc_warn_1_mins,
        vc_warn_2_mins: body.vc_warn_2_mins,
        vc_force_out_mins: body.vc_force_out_mins,
        mute_deaf_limit_mins: body.mute_deaf_limit_mins,
        afk_min_mins: body.afk_min_mins,
        afk_max_mins: body.afk_max_mins,
        afk_response_window_mins: body.afk_response_window_mins,
      });

      logger.info('WEB', 'Bot settings updated via web dashboard.');
      forceStatusUpdate(discordClient).catch(() => {});

      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.json({ ok: true, settings: updated });
      }
      return res.redirect('/settings?saved=1');
    } catch (err) {
      logger.error('WEB', 'Failed to update settings.', err);
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.status(500).json({ error: 'Failed to save settings.' });
      }
      return res.redirect('/settings?error=Failed+to+save+settings');
    }
  });

  return router;
}

module.exports = { createRoutes };
