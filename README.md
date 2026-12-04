# Sierra MD 🤖

A multi-session WhatsApp bot built with Node.js and [Baileys](https://github.com/WhiskeySockets/Baileys). Sierra MD includes media tools, message recovery controls, utility commands and a lightweight HTTP health endpoint for Render.

## Features

- Multi-session WhatsApp connections.
- Command aliases and an automatically generated command menu.
- Image and short-video sticker creation.
- View-once media forwarding to the configured owner.
- DM anti-delete and anti-edit controls.
- Bounded message/media caches and media download limits.
- Reconnect backoff and graceful process shutdown.
- Render health endpoint at `/health`.

## Requirements

- Node.js 24 LTS.
- npm.
- FFmpeg is bundled through `ffmpeg-static` for animated sticker conversion.
- A valid Baileys session export for every configured WhatsApp account.

## Run locally

1. Clone the repository and install dependencies:

   ```bash
   git clone https://github.com/Agustasvj/sierra_bot.git
   cd sierra_bot
   npm install
   ```

2. Create a `.env` file (or export the variables in your shell):

   ```env
   SESSION_IDS=BASE64_SESSION_JSON
   OWNER_NUMBERS=2547XXXXXXXX
   PREFIX=.
   AUTH_DIR=./temp/auth
   ALIVE_MSG=Sierra MD is online!
   ```

3. Start the bot:

   ```bash
   npm start
   ```

4. Check syntax before pushing changes:

   ```bash
   npm run check
   ```

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `SESSION_IDS` | Yes | Comma-separated base64-encoded Baileys auth exports. Each entry maps to one owner number. |
| `OWNER_NUMBERS` | Yes | Comma-separated owner phone numbers in international format, digits only preferred. Must have the same number of entries as `SESSION_IDS`. |
| `PREFIX` | No | Command prefix. Defaults to `.`. |
| `AUTH_DIR` | No | Directory used for persistent Baileys credentials and Signal keys. Defaults to `./temp/auth`. |
| `ALIVE_IMG` | No | Optional public image URL used by `.alive`. |
| `ALIVE_MSG` | No | Optional online response text. |
| `PORT` | No | HTTP port supplied by Render. The app reads this automatically. |

**Session format:** each `SESSION_IDS` item must be base64-encoded JSON containing the Baileys `creds` and `keys` export. Do not publish session strings, QR/pairing credentials, or the `temp/auth` directory. Treat them like passwords.

For multiple sessions, keep the values in the same order. Example structure (placeholders only):

```env
SESSION_IDS=BASE64_SESSION_ONE,BASE64_SESSION_TWO
OWNER_NUMBERS=254700000001,254700000002
```

## Deploy to Render

This repository includes a `render.yaml` Blueprint.

1. Push the repository to GitHub.
2. In Render, choose **New → Blueprint** and connect this repository.
3. Review the service settings. The Blueprint creates a Node web service in Frankfurt with a persistent disk mounted at `/var/data`.
4. Add the secret values for `SESSION_IDS` and `OWNER_NUMBERS` in the Render Dashboard. Add `ALIVE_IMG` only if needed.
5. Deploy and check the service logs. The health endpoint is `https://YOUR-SERVICE.onrender.com/health`.

### Important: persistent storage

Render's default filesystem is ephemeral. WhatsApp credentials and Signal keys must live on a persistent disk or the bot may need to be paired again after a restart or deploy. The included Blueprint attaches a 1 GB persistent disk and sets `AUTH_DIR=/var/data/auth`.

Render persistent disks require a paid web service plan. The Blueprint uses the Starter plan for this reason. Keep the service at a single instance: a persistent disk is attached to one instance and cannot be shared across scaled instances. Back up your session export securely before migrating.

## Commands

The prefix defaults to `.`.

| Command | Description |
| --- | --- |
| `.menu` | List available commands |
| `.alive` | Check bot status |
| `.ping` | Check response latency |
| `.runtime` | Show process uptime |
| `.jid` | Show chat and sender IDs |
| `.owner` | Show the configured owner number (owner only) |
| `.repo` | Show the source repository |
| `.poll Question \| Option 1 \| Option 2` | Create a single-choice WhatsApp poll (2–12 options) |
| `.sticker` | Convert an image or short video/GIF into a sticker |
| `.vv` | Owner-only: reply to supported view-once media to forward it to the owner |
| `.anti` | Show anti-delete and anti-edit status |
| `.antidelete on/off` | Toggle DM anti-delete |
| `.antiedit on/off` | Toggle DM anti-edit |

Owner-restricted commands (including `.owner`, `.vv`, `.anti`, `.antidelete`, and `.antiedit`) are marked in their command metadata and enforced by the message handler. Group anti-delete/anti-edit recovery is intentionally not enabled.

## Stability and operational notes

- Reconnect attempts use exponential backoff, capped at 30 seconds.
- Anti-delete media caching is limited to 8 MB per item and 10 cached items per session; cached records expire after five minutes.
- View-once forwarding is limited to 12 MB per media item.
- Sticker input is limited to 20 MB and videos to 10 seconds.
- Render health checks use `/health`; the root path also responds for simple availability checks.
- Keep exactly one running instance when using local multi-file auth storage.
- The WhatsApp Web protocol can change independently of this project. Keep the Baileys dependency pinned and test upgrades before deploying.

## Project structure

```text
.
├── command.js
├── config.js
├── index.js
├── lib/
│   ├── database.js
│   └── msg.js
├── plugins/
│   ├── alive.js
│   ├── anti.js
│   ├── menu.js
│   ├── sticker.js
│   ├── utility.js
│   └── vv.js
├── render.yaml
└── temp/
```

## Security

- Never commit `.env`, session strings, QR codes, pairing codes, or auth files.
- Restrict access to Render environment variables and persistent disk backups.
- Do not share owner-only session data with third parties.
- Only use media recovery features where you have the right and consent to access the content.

## License

MIT
