# SAB Staff Duty Bot & Web Dashboard

A standalone Staff Clock-In/Out Discord Bot with a corporate dark-mode Web Dashboard built with **Node.js**, **discord.js v14**, **MySQL (`mysql2/promise`)**, and **Express/EJS**.

## Features

- **All-in-One Duty Panel (`/sab setpanel`)**: Single persistent embed with **Clock In**, **Take Break / Resume**, and **Clock Out** buttons, fully synchronized with per-user DM controls (with ephemeral fallback when DMs are closed).
- **State-Driven Active Timer Accounting**: Tracks `timer_state` (`counting`, `pending_vc`, `paused_vc`, `paused_muted`, `on_break`) in MySQL so only genuine active time inside monitored voice channels counts toward shift totals and leaderboards.
- **Voice Channel Monitoring & Escalation**: Logs VC joins, leaves, and channel hops; runs 2-warning absence escalation with forced clock-out and Higher-Up Review flagging.
- **2-Warning Mute & Deafen Pause**: Warning 1 alerts staff while timer keeps running; Warning 2 alerts and pauses timer (`paused_muted`); unmuting/undeafening resets warnings and resumes counting.
- **Randomized Anti-AFK Checks**: Sends randomized verification prompts with `I'm Active` confirmation buttons and flags missed checks for review.
- **Public Staff Status Embed (`/sab setstatus`)**: Live debounced status embed showing active and on-break counts, optional VC names, `<t:UNIX:R>` timestamps, and automatic recreation if deleted (`10008`).
- **Staff Profiles & Role History**: Syncs monitored staff roles on startup and tracks real-time `guildMemberUpdate` role additions/removals in `staff_profiles` and `staff_role_history`, with automatic force clock-out if all staff roles are removed.
- **Automatic MySQL Setup & Migrations**: Creates the database (if missing), verifies/creates all tables (`bot_settings`, `shifts`, `shift_events`, `staff_profiles`, `staff_role_history`), and applies safe column migrations on startup.
- **Corporate Web Dashboard**:
  - **Overview** & **Live Duty**: KPI strip (`Active Staff`, `Paused / On Break`, `Pending Reviews`, `Hours Logged Today`) and live duty roster with counting-only timers.
  - **Review Queue**: Flagged shifts with **Approve / Penalize** actions and slide-over audit timeline drawer.
  - **Staff Directory** & **Individual Profiles**: Searchable roster (`Active`, `Former`, `All`), role history timeline, shift audit logs, and editable internal notes.
  - **Leaderboard**: Active duty hour rankings (`daily`, `weekly`, `monthly`, `all-time`).
  - **Settings**: Live database configuration for channels, monitored VCs, staff roles, public status VC toggle, and thresholds.

## Tech Stack

- Node.js >= 18 (CommonJS)
- `discord.js` v14
- `mysql2/promise`
- `express` & `ejs`
- `dotenv` & `cross-env`

## Setup

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Configure environment variables**
   ```bash
   cp .env.example .env
   ```
   On Windows PowerShell:
   ```powershell
   Copy-Item .env.example .env
   ```
   Fill in `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID`, and your MySQL credentials (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`).

   > Make sure the **Server Members Intent** (`GuildMembers`) is enabled in the Discord Developer Portal for staff profile syncing and role history tracking.

3. **Run in Development** (binds dashboard to `127.0.0.1:3000`)
   ```bash
   npm run dev
   ```

4. **Run in Production** (binds dashboard to `HOST || 0.0.0.0` on `PORT || 3000`)
   ```bash
   npm start
   ```

5. **Optional — Manually redeploy slash commands**
   ```bash
   npm run deploy-commands
   ```

## Discord Commands

All commands require **Manage Server** / **Administrator** permission:
- `/sab setpanel channel:<#channel>` — Deploy the persistent 3-button Duty Panel.
- `/sab setstatus channel:<#channel>` — Deploy the live Public Staff Status embed.
- `/sab config` — View the active bot configuration.

## Project Structure

```text
├── .env.example
├── .gitignore
├── package.json
└── src/
    ├── index.js                # Boot sequence & graceful shutdown
    ├── logger.js               # Timestamped debug logger
    ├── db.js                   # MySQL pool, auto-schema/migrations & timer state machine
    ├── bot/
    │   ├── client.js           # Discord client & startup voice reconciliation
    │   ├── deployCommands.js   # Guild slash command registration
    │   ├── staffSync.js        # Startup staff profile sync
    │   ├── statusEmbed.js      # Debounced public status embed updater
    │   ├── scheduler.js        # Background enforcement & anti-AFK loop
    │   ├── commands/
    │   │   └── sab.js          # /sab setpanel, setstatus, config
    │   └── handlers/
    │       ├── interactions.js # Global panel/DM button & command handler
    │       ├── voice.js        # voiceStateUpdate monitoring & state transitions
    │       └── memberUpdate.js # guildMemberUpdate role tracking & force clock-out
    └── web/
        ├── server.js           # Express server (127.0.0.1 dev / HOST prod)
        ├── routes.js           # Dashboard pages & REST API endpoints
        └── views/              # Corporate dark-mode EJS templates, CSS & JS
```

## Security Note

Never commit `.env` or any file containing your `DISCORD_BOT_TOKEN` or database credentials. They are excluded via `.gitignore`.
