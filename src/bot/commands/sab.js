'use strict';

const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const logger = require('../../logger');
const { getSettings, updateSettings } = require('../../db');
const { buildStatusEmbed } = require('../statusEmbed');

function buildPanelMessage() {
  const embed = new EmbedBuilder()
    .setColor(0x10b981)
    .setTitle('SAB Staff Duty Panel')
    .setDescription(
      'Manage your shift directly from this panel or via your DM controls.\n\n' +
      '**Duty Accounting Rules**\n' +
      '- Active timer only counts while inside a monitored voice channel.\n' +
      '- Leaving monitored VC or reaching 2 mute/deafen warnings pauses the timer.\n' +
      '- Respond to randomized active checks promptly.\n\n' +
      '**Controls**\n' +
      '• **Clock In** — Start your shift.\n' +
      '• **Take Break / Resume** — Pause or resume your duty status.\n' +
      '• **Clock Out** — End your shift and finalize logged hours.'
    )
    .setFooter({ text: 'SAB Attendance Operations' })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('sab:clock_in')
      .setLabel('Clock In')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('sab:break_toggle')
      .setLabel('Take Break / Resume')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('sab:clock_out')
      .setLabel('Clock Out')
      .setStyle(ButtonStyle.Danger)
  );

  return { embeds: [embed], components: [row] };
}

function buildAfkPanelMessage() {
  const settings = getSettings();
  const embed = new EmbedBuilder()
    .setColor(0x0ea5e9)
    .setTitle('Active Duty Verification')
    .setDescription(
      'Are you still actively monitoring your staff duties?\n' +
      `When notified in this channel, click **I'm Active** within **${settings.afk_response_window_mins} minutes** to confirm.\n\n` +
      'Your notification ping will automatically delete after **2 minutes**.'
    )
    .setFooter({ text: 'SAB Attendance Operations' })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('sab:afk_confirm')
      .setLabel("I'm Active")
      .setStyle(ButtonStyle.Success)
  );

  return { embeds: [embed], components: [row] };
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('sab')
    .setDescription('Manage the SAB Staff Attendance Bot')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) =>
      sub
        .setName('setpanel')
        .setDescription('Deploy the persistent Clock In panel to a text channel')
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('Target text channel for the Clock In panel')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('setstatus')
        .setDescription('Deploy the live public staff status embed to a text channel')
        .addChannelOption((opt) =>
          opt
            .setName('channel')
            .setDescription('Target text channel for the public staff status embed')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName('config')
        .setDescription('View the current SAB bot configuration')
    ),

  async execute(interaction) {
    const subcommand = interaction.options.getSubcommand();

    if (subcommand === 'setpanel') {
      const channel = interaction.options.getChannel('channel', true);
      await interaction.deferReply({ ephemeral: true });

      const message = await channel.send(buildPanelMessage());
      const afkMessage = await channel.send(buildAfkPanelMessage());
      await updateSettings({
        guild_id: interaction.guildId || process.env.DISCORD_GUILD_ID || '',
        panel_channel_id: channel.id,
        panel_message_id: message.id,
        afk_panel_message_id: afkMessage.id,
      });

      logger.info(
        'BOT',
        `Clock-in panel (${message.id}) and AFK verification panel (${afkMessage.id}) set in #${channel.name} (${channel.id}).`
      );

      return interaction.editReply({
        content: `Staff Clock-In panel and Active Duty Verification panel deployed to ${channel}.`,
      });
    }

    if (subcommand === 'setstatus') {
      const channel = interaction.options.getChannel('channel', true);
      await interaction.deferReply({ ephemeral: true });

      const embed = await buildStatusEmbed(interaction.client);
      const message = await channel.send({ embeds: [embed] });
      await updateSettings({
        guild_id: interaction.guildId || process.env.DISCORD_GUILD_ID || '',
        status_channel_id: channel.id,
        status_message_id: message.id,
      });

      logger.info('BOT', `Public status embed set in #${channel.name} (${channel.id}), message ${message.id}.`);

      return interaction.editReply({
        content: `Live public staff status embed deployed to ${channel}.`,
      });
    }

    if (subcommand === 'config') {
      const settings = getSettings();
      const formatList = (arr, prefix) =>
        arr.length > 0 ? arr.map((id) => `<${prefix}${id}>`).join(', ') : 'Not configured';

      const embed = new EmbedBuilder()
        .setColor(0x0ea5e9)
        .setTitle('SAB Current Configuration')
        .addFields(
          {
            name: 'Channels',
            value:
              `Panel: ${settings.panel_channel_id ? `<#${settings.panel_channel_id}>` : 'Not set'}\n` +
              `Public Status: ${settings.status_channel_id ? `<#${settings.status_channel_id}>` : 'Not set'} ` +
              `(VC names: ${settings.show_vc_name_in_public_status ? 'Shown' : 'Hidden'})\n` +
              `Logs: ${settings.log_channel_id ? `<#${settings.log_channel_id}>` : 'Not set'}\n` +
              `Review Queue: ${settings.review_channel_id ? `<#${settings.review_channel_id}>` : 'Not set'}`,
            inline: false,
          },
          {
            name: 'Monitored Voice Channels',
            value: formatList(settings.monitored_vc_ids, '#'),
            inline: false,
          },
          {
            name: 'Staff Roles',
            value: formatList(settings.staff_role_ids, '@&'),
            inline: false,
          },
          {
            name: 'VC Absence Thresholds',
            value:
              `Warn 1: ${settings.vc_warn_1_mins}m\n` +
              `Warn 2: ${settings.vc_warn_2_mins}m\n` +
              `Force Out: ${settings.vc_force_out_mins}m`,
            inline: true,
          },
          {
            name: 'Mute/Deafen & AFK',
            value:
              `Mute/Deaf Limit: ${settings.mute_deaf_limit_mins}m\n` +
              `AFK Window: ${settings.afk_min_mins}-${settings.afk_max_mins}m\n` +
              `Response Window: ${settings.afk_response_window_mins}m\n` +
              `Excluded Users: ${formatList(settings.afk_excluded_user_ids || [], '@')}`,
            inline: true,
          }
        )
        .setFooter({ text: 'Update these values anytime in the Web Dashboard Settings page.' })
        .setTimestamp();

      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    return null;
  },

  buildPanelMessage,
  buildAfkPanelMessage,
};
