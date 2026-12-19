'use strict';

const { REST, Routes } = require('discord.js');
const logger = require('../logger');
const sabCommand = require('./commands/sab');

async function deployCommands() {
  const token = process.env.DISCORD_BOT_TOKEN;
  const clientId = process.env.DISCORD_CLIENT_ID;
  const guildId = process.env.DISCORD_GUILD_ID;

  if (!token || !clientId || !guildId) {
    logger.warn('BOT', 'Skipping slash command deployment: DISCORD_BOT_TOKEN, DISCORD_CLIENT_ID, or DISCORD_GUILD_ID is missing.');
    return false;
  }

  const commands = [sabCommand.data.toJSON()];
  const rest = new REST({ version: '10' }).setToken(token);

  await rest.put(Routes.applicationGuildCommands(clientId, guildId), {
    body: commands,
  });

  logger.info('BOT', `Deployed ${commands.length} guild slash command(s) to guild ${guildId}.`);
  return true;
}

if (require.main === module) {
  require('dotenv').config();
  deployCommands()
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('BOT', 'Failed to deploy slash commands.', err);
      process.exit(1);
    });
}

module.exports = { deployCommands };
