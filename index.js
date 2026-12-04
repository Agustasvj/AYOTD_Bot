require('dotenv').config();

const fs = require('fs');
const path = require('path');
const P = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  normalizeMessageContent
} = require('@whiskeysockets/baileys');

const config = require('./config');
const { handleIncomingMessage } = require('./lib/ayotd');

const logger = P({ level: config.logLevel });
let reconnectTimer = null;
let reconnectAttempt = 0;
let connecting = false;
let stopping = false;

async function connectWhatsApp() {
  if (connecting || stopping) return;
  connecting = true;

  try {
    await fs.promises.mkdir(config.authDir, { recursive: true });
    const sessionPath = path.join(config.authDir, config.sessionName);
    await fs.promises.mkdir(sessionPath, { recursive: true });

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

    socket.ev.on('creds.update', saveCreds);

    socket.ev.on('connection.update', async (update) => {
      if (update.qr) {
        console.log('\n📲 Scan this QR code with the WhatsApp account that will receive AYOTD orders:\n');
        if (config.qrInTerminal) qrcode.generate(update.qr, { small: true });
        else console.log('QR received. Enable QR_IN_TERMINAL=true to display it in the logs.');
      }

      if (update.connection === 'open') {
        reconnectAttempt = 0;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        console.log('✅ AYOTD WhatsApp connected.');
      }

      if (update.connection === 'close') {
        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
        console.error('WhatsApp connection closed:', update.lastDisconnect?.error?.message || statusCode || 'unknown');
        if (statusCode === DisconnectReason.loggedOut) {
          console.error('This WhatsApp session was logged out. Delete its auth folder and pair again.');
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
          if (jid) await socket.sendMessage(jid, {
            text: 'Sorry, something went wrong while processing that message. Please try again in a moment, or type *menu* to restart.'
          }).catch(() => {});
        }
      }
    });

    return socket;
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
