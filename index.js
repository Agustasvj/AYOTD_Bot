require('dotenv').config();

const fs = require('fs').promises;
const path = require('path');
const P = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  normalizeMessageContent,
  BufferJSON
} = require('@whiskeysockets/baileys');

const config = require('./config');
const { handleIncomingMessage } = require('./lib/ayotd');

const logger = P({ level: config.logLevel });
let reconnectTimer = null;
let reconnectAttempt = 0;
let connecting = false;
let stopping = false;
let socketRef = null;

function reviveAuthBuffers(key, value) {
  if (value?.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }
  return BufferJSON.reviver(key, value);
}

async function importSessionIfNeeded(sessionPath, encodedSession) {
  const credsPath = path.join(sessionPath, 'creds.json');
  const hasLocalCreds = await fs.access(credsPath).then(() => true).catch(() => false);

  // Once imported, the persistent local auth directory is the source of truth.
  // Baileys updates these files continuously as credentials and Signal keys rotate.
  if (hasLocalCreds) {
    const existingCreds = JSON.parse(await fs.readFile(credsPath, 'utf8'), reviveAuthBuffers);
    await fs.writeFile(credsPath, JSON.stringify(existingCreds, BufferJSON.replacer, 2));
    console.log('Existing WhatsApp credentials found; keeping the latest local session.');
    return;
  }

  let exported;
  try {
    exported = JSON.parse(
      Buffer.from(encodedSession, 'base64').toString('utf8'),
      reviveAuthBuffers
    );
  } catch (error) {
    throw new Error(`SESSION_IDS is not a valid base64-encoded Baileys session export: ${error.message}`);
  }

  // Sierra pairing exports have appeared in more than one compatible shape:
  // { creds, keys }, { authState: { creds, keys } }, and a root-level creds
  // object with a sibling "keys" property. Accept all three.
  const authState = exported?.authState || exported?.state || exported;
  const keys = exported?.keys || authState?.keys || {};
  let creds = exported?.creds || authState?.creds;

  // Legacy Sierra format: credentials are the root object and keys are
  // attached alongside them. Strip wrapper/key properties before saving creds.
  if (!creds && exported && typeof exported === 'object') {
    creds = { ...exported };
    delete creds.keys;
    delete creds.authState;
    delete creds.state;
  }

  if (!creds || typeof creds !== 'object' || !keys || typeof keys !== 'object' || Array.isArray(keys)) {
    throw new Error('SESSION_IDS does not contain a recognised Baileys auth export. Expected credentials plus Signal keys from the Sierra pairing website.');
  }

  let restoredKeyCount = 0;
  for (const [type, records] of Object.entries(keys)) {
    if (!records || typeof records !== 'object' || Array.isArray(records)) continue;

    for (const [id, value] of Object.entries(records)) {
      if (!/^[a-zA-Z0-9_.:-]+$/.test(type) || !/^[a-zA-Z0-9_.:-]+$/.test(id)) continue;
      if (value === undefined || value === null) continue;

      const fileName = `${type}-${id}.json`.replace(/\//g, '__').replace(/:/g, '-');
      await fs.writeFile(path.join(sessionPath, fileName), JSON.stringify(value, BufferJSON.replacer));
      restoredKeyCount += 1;
    }
  }

  if (!restoredKeyCount) {
    throw new Error('The session export contains no Signal key records. A creds-only export will not work. Generate a fresh full session from the pairing website.');
  }

  // Write creds last so an interrupted import can safely be retried.
  await fs.writeFile(credsPath, JSON.stringify(creds, BufferJSON.replacer, 2));
  console.log(`Imported WhatsApp session and ${restoredKeyCount} Signal key records from SESSION_IDS.`);
}

async function connectWhatsApp() {
  if (connecting || stopping) return;
  connecting = true;

  try {
    const sessionPath = path.join(config.authDir, 'session_0');
    await fs.mkdir(sessionPath, { recursive: true });
    await importSessionIfNeeded(sessionPath, config.sessionIds[0]);

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestWaWebVersion();

    const socket = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu('AYOTD'),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      keepAliveIntervalMs: 30_000,
      defaultQueryTimeoutMs: 60_000
    });

    socketRef = socket;
    socket.ev.on('creds.update', saveCreds);

    socket.ev.on('connection.update', (update) => {
      if (update.qr) {
        console.error('WhatsApp requested a new QR pairing. QR display is disabled: generate a fresh full session export from your pairing website and update SESSION_IDS.');
      }

      if (update.connection === 'open') {
        reconnectAttempt = 0;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        console.log(`AYOTD WhatsApp connected. Owner contact: +${config.ownerNumbers[0]}.`);
      }

      if (update.connection === 'close') {
        socketRef = null;
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        console.error('WhatsApp connection closed:', update.lastDisconnect?.error?.message || statusCode || 'unknown');

        if (statusCode === DisconnectReason.loggedOut) {
          console.error('This WhatsApp session was logged out. Generate a new session export from your pairing website and replace SESSION_IDS.');
          return;
        }
        scheduleReconnect();
      }
    });

    socket.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;

      for (const raw of messages || []) {
        if (!raw?.message || raw.key?.fromMe) continue;
        if (raw.key?.remoteJid === 'status@broadcast') continue;
        if (raw.key?.remoteJid?.endsWith('@g.us')) continue;

        const normalized = normalizeMessageContent(raw.message) || raw.message;
        const message = { ...raw, message: normalized };

        try {
          await handleIncomingMessage(socket, message);
        } catch (error) {
          console.error('Message processing failed:', error?.stack || error);
          const jid = raw.key?.remoteJid;
          if (jid) {
            await socket.sendMessage(jid, {
              text: 'Sorry, something went wrong while processing that message. Please try again in a moment, or type *menu* to restart.'
            }).catch(() => {});
          }
        }
      }
    });
  } catch (error) {
    console.error('WhatsApp startup failed:', error?.stack || error);
    scheduleReconnect();
  } finally {
    connecting = false;
  }
}

function scheduleReconnect() {
  if (stopping || reconnectTimer) return;
  reconnectAttempt += 1;
  const delay = Math.min(60_000, 2_000 * (2 ** Math.min(reconnectAttempt - 1, 5)));
  console.log(`Reconnecting in ${Math.round(delay / 1000)} seconds (attempt ${reconnectAttempt})...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWhatsApp();
  }, delay);
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  console.log(`Received ${signal}; shutting down AYOTD bot.`);
  try {
    await socketRef?.end?.(new Error(signal));
  } catch {}
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

try {
  config.assertReady();
  connectWhatsApp();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
