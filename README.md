# Sierra MD 🤖

A multi-session WhatsApp bot built with Node.js and [Baileys](https://github.com/WhiskeySockets/Baileys). Sierra MD includes media tools, message recovery controls, utility commands and a lightweight HTTP health endpoint for Render.

## Features

- Multi-session WhatsApp connections.
- Command aliases and an automatically generated command menu.
- Image and short-video sticker creation.
- Automatic forwarding of supported incoming view-once photos/videos to the configured owner DM.
- Selective private caching of statuses from explicitly approved phone-number contacts; only cached statuses later deleted by their poster are forwarded to the owner DM. Recovery listens for Baileys `messages.delete` and revoke-style `messages.update` events.
- Automatic DM anti-delete and anti-edit recovery, forwarded privately to the configured owner.
- A redesigned, emoji-rich command menu.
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

## Deploy to Heroku

The app is Node.js-based and can run on Heroku, but **the current deployment setup is designed for Render**. Heroku dynos have an ephemeral filesystem, while Baileys stores changing credentials and Signal keys under `AUTH_DIR`. A dyno restart can discard those files and may force WhatsApp re-linking.

A `Procfile` is included so Heroku knows to run `npm start`. For a temporary test deployment:

1. Create a Heroku app and add the Node.js buildpack.
2. Set `SESSION_IDS` and `OWNER_NUMBERS` as config vars (never commit them).
3. Push this branch to the Heroku Git remote.

This can run the app, but **do not rely on it as a stable production WhatsApp session yet**. Before using Heroku reliably, add a durable auth-storage adapter (for example, backed by a managed database or object storage) and restore the latest credentials before starting Baileys. Merely setting `AUTH_DIR` to a different local directory does not make it persistent.

Heroku's Eco dynos sleep after 30 minutes without traffic; use an always-on dyno tier for a continuously connected WhatsApp bot. See Heroku's current [dyno pricing](https://www.heroku.com/pricing/) and [filesystem documentation](https://devcenter.heroku.com/articles/dyno-isolation).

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
| `.anti` | Show anti-delete and anti-edit status |
| `.antidelete on/off` | Toggle DM anti-delete |
| `.antiedit on/off` | Toggle DM anti-edit |
| `.status` | Show status recovery settings (owner only) |
| `.status add 2547XXXXXXXX` | Approve a contact for status recovery (owner only) |
| `.status remove 2547XXXXXXXX` | Remove a contact from the approved list (owner only) |
| `.status list` | List approved status contacts (owner only) |
| `.status on/off` | Enable or disable status recovery (owner only) |

Owner-restricted commands (including `.owner`, `.anti`, `.antidelete`, and `.antiedit`) are marked in their command metadata and enforced by the message handler. Supported incoming view-once photos/videos are detected automatically and forwarded to the owner DM; no `.vv` command is required. A hidden `.vv` command remains as an optional manual fallback. Automatic detection also checks group messages and forwards supported media to the owner DM.

## Stability and operational notes

- Reconnect attempts use exponential backoff, capped at 30 seconds.
- Anti-delete media caching is limited to 8 MB per item and 10 cached items per session; cached records expire after five minutes. Recovered messages are sent to the configured owner DM, not the original chat.
- Automatic view-once detection supports incoming direct and group chat photos/videos up to 12 MB and forwards them to the owner DM. Unsupported media or messages that Baileys cannot decrypt may not be recoverable.
- Status recovery is enabled by default. `.status off` disables it and clears the current status cache; `.status on` re-enables it. The toggle resets to enabled after a restart. The approved phone-number list is stored as JSON under `AUTH_DIR` and survives restarts when that directory is on persistent storage.
- Only statuses delivered to the bot from phone-number contacts explicitly added with `.status add` are cached privately in memory; all other senders are ignored before media download. Cached statuses are not forwarded on arrival. If WhatsApp reports that an approved contact deleted a cached status, Sierra MD forwards that copy to the owner DM. Statuses that expire normally are not sent. Sierra MD does not intentionally send a status read receipt. It cannot retrieve statuses excluded by the poster's audience/privacy settings. Sender matching checks the PN and alternate-PN JID fields exposed by Baileys; unresolved LID-only senders are ignored and logged.
- Status text and image/video updates are supported; image/video downloads are capped at 12 MB. The status cache holds up to 200 items for 24 hours in memory and is cleared when the process restarts.
- Use recovery features only where you have the sender's consent and a legitimate reason to retain the content.
- Sticker input is limited to 20 MB and videos to 10 seconds.
- Render health checks use `/health`; the JSON response includes connected and configured WhatsApp session counts. `/ready` returns HTTP 503 when no WhatsApp session is connected. Use `/ready` when checking bot connectivity and `/health` for a simple uptime ping.
- On Render Free, an external uptime monitor can request `https://YOUR-SERVICE.onrender.com/health` every 5 minutes to reduce idle spin-down. This does not make Free hosting production-reliable or provide persistent storage. Paid Render services do not spin down.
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
├── Procfile
├── render.yaml
└── temp/
```

## Status archive

Statuses delivered to the bot's WhatsApp account from explicitly approved phone-number contacts are cached privately and forwarded to the configured owner DM only if WhatsApp reports that the poster deleted them. Sierra MD does not call `readMessages` for statuses, so it does not intentionally send a status-view receipt. This does not bypass WhatsApp audience controls: statuses hidden from the bot account cannot be fetched. The in-memory cache is limited to 200 items and 24 hours, and is lost when the process restarts. Image/video status media is limited to 12 MB.

Use `.status add 2547XXXXXXXX` to approve a sender, `.status remove 2547XXXXXXXX` to revoke approval, and `.status list` to review the allowlist. Use `.status off` to stop caching and clear the current cache, or `.status on` to resume it. The allowlist is stored under `AUTH_DIR`; the on/off toggle resets to enabled after a restart.

## Security

- Never commit `.env`, session strings, QR codes, pairing codes, or auth files.
- Restrict access to Render environment variables and persistent disk backups.
- Do not share owner-only session data with third parties.
- Only use media recovery features where you have the right and consent to access the content.

## License

MIT
