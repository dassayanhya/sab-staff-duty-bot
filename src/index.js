'use strict';

require('dotenv').config();

const logger = require('./logger');
const { initDatabase, closeDatabase } = require('./db');
const {
  createDiscordClient,
  syncActiveShiftsWithVoiceStates,
} = require('./bot/client');
const { deployCommands } = require('./bot/deployCommands');
const { handleInteraction } = require('./bot/handlers/interactions');
const { handleVoiceStateUpdate } = require('./bot/handlers/voice');
const { handleGuildMemberUpdate } = require('./bot/handlers/memberUpdate');
const { syncStaffProfiles } = require('./bot/staffSync');
const { scheduleStatusUpdate } = require('./bot/statusEmbed');
const { startScheduler, stopScheduler } = require('./bot/scheduler');
const { startWebServer } = require('./web/server');

let discordClient = null;
let webServer = null;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  logger.info('BOOT', `Received ${signal}. Shutting down gracefully...`);
  stopScheduler();

  if (webServer) {
    await new Promise((resolve) => {
      webServer.close(() => {
        logger.info('WEB', 'Web server closed.');
        resolve();
      });
    });
  }

  if (discordClient) {
    discordClient.destroy();
    logger.info('BOT', 'Discord client destroyed.');
  }

  await closeDatabase().catch((err) => {
    logger.error('DB', 'Error closing MySQL pool.', err);
  });

  logger.info('BOOT', 'Shutdown complete.');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => {
  logger.error('BOOT', 'Unhandled promise rejection.', err);
});

async function bootstrap() {
  const mode = process.env.NODE_ENV || 'development';
  logger.info('BOOT', `Starting SAB Staff Attendance Bot (mode: ${mode}, debug: ${process.env.DEBUG === 'true'}).`);

  // 1. Initialize MySQL pool and verify/create schema
  try {
    await initDatabase();
  } catch (err) {
    logger.error('DB', 'Database initialization failed. Exiting cleanly.', err);
    process.exit(1);
  }

  // 2. Initialize Discord bot and login
  discordClient = createDiscordClient();
  discordClient.on('interactionCreate', handleInteraction);
  discordClient.on('voiceStateUpdate', (oldState, newState) => {
    handleVoiceStateUpdate(oldState, newState).catch((err) => {
      logger.error('VC', 'Error handling voiceStateUpdate.', err);
    });
  });
  discordClient.on('guildMemberUpdate', (oldMember, newMember) => {
    handleGuildMemberUpdate(oldMember, newMember).catch((err) => {
      logger.error('BOT', 'Error handling guildMemberUpdate.', err);
    });
  });

  discordClient.once('ready', async () => {
    logger.info('BOT', `Logged in as ${discordClient.user.tag}.`);
    try {
      await syncActiveShiftsWithVoiceStates(discordClient);
    } catch (err) {
      logger.error('BOT', 'Failed to sync active shifts on startup.', err);
    }
    try {
      await syncStaffProfiles(discordClient);
    } catch (err) {
      logger.error('BOT', 'Failed to sync staff profiles on startup.', err);
    }
    scheduleStatusUpdate(discordClient);
    startScheduler(discordClient, 30000);
  });

  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    logger.error('BOT', 'DISCORD_BOT_TOKEN is missing in .env. Bot login skipped; dashboard will still start.');
  } else {
    try {
      await deployCommands();
    } catch (err) {
      logger.warn('BOT', 'Slash command deployment failed (continuing login).', err);
    }

    try {
      await discordClient.login(token);
    } catch (err) {
      logger.error('BOT', 'Discord login failed. Exiting cleanly.', err);
      await closeDatabase().catch(() => {});
      process.exit(1);
    }
  }

  // 3. Start Web Dashboard
  webServer = await startWebServer(discordClient);
  logger.info('BOOT', 'SAB Staff Attendance Bot startup sequence complete.');
}

bootstrap().catch(async (err) => {
  logger.error('BOOT', 'Fatal error during bootstrap.', err);
  await closeDatabase().catch(() => {});
  process.exit(1);
});
