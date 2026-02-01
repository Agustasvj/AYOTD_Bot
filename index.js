const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  downloadContentFromMessage
} = require('@whiskeysockets/baileys');

const fs = require('fs');
const http = require('http');
const P = require('pino');

const { readEnv } = require('./lib/database');
const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');

// 👉 Greeting plugin
const greetingPlugin = require('./plugins/greeting');

global.startTime = Date.now();

// ===== DEDUPE SET (IMPORTANT) =====
const processedMessages = new Set();

// In-memory cache for anti-delete/edit
const recentMessages = new Map();
const recentMedia = new Map();

// One-time welcome + presence guard
let hasWelcomed = false;
let presenceIntervalId = null;

// Load other plugins (side-effect ones)
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');

if (!config.OWNER_NUMBER) {
  console.warn('WARNING: OWNER_NUMBER not set.');
} else {
  console.log(`[Setup] OWNER_NUMBER: ${config.OWNER_NUMBER}`);
}

// ===== SESSION SETUP =====
const sessionPath = './temp/auth';
if (!fs.existsSync(sessionPath)) {
  fs.mkdirSync(sessionPath, { recursive: true });
}

try {
  const decoded = Buffer.from(config.SESSION_ID, 'base64').toString('utf-8');
  fs.writeFileSync(
    `${sessionPath}/creds.json`,
    JSON.stringify(JSON.parse(decoded), null, 2)
  );
} catch (e) {
  throw new Error('Invalid SESSION_ID format');
}

// ===== CONNECT FUNCTION =====
async function connectToWA() {
  const envConfig = await readEnv();
  const prefix = envConfig.PREFIX;
  const alwaysOnline = envConfig.ALWAYS_ONLINE;
  const autoLikeStatus = envConfig.AUTO_LIKE_STATUS;

  console.log(`[Setup] ALWAYS_ONLINE: ${alwaysOnline}`);
  console.log(`[Setup] AUTO_LIKE_STATUS: ${autoLikeStatus}`);

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestWaWebVersion();

  const conn = makeWASocket({
    logger: P({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    auth: state,
    version,
    syncFullHistory: false, // 👈 important
    keepAliveIntervalMs: 30000
  });

  conn.ev.on('creds.update', saveCreds);

  // ===== CONNECTION UPDATES =====
  conn.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update;
    console.log(
      'Connection update:',
      connection,
      lastDisconnect?.error?.output?.statusCode
    );

    if (connection === 'close') {
      if (presenceIntervalId) {
        clearInterval(presenceIntervalId);
        presenceIntervalId = null;
      }
      if (lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
        connectToWA();
      }
    }

    if (connection === 'open') {
      console.log('📡 Connected to WhatsApp!');

      if (!hasWelcomed && config.OWNER_NUMBER) {
        hasWelcomed = true;
        conn.sendMessage(
          `${config.OWNER_NUMBER}@s.whatsapp.net`,
          { text: `Sierra MD is ONLINE ✅\nPrefix: ${prefix}` }
        ).catch(() => {});
      }

      if (alwaysOnline && !presenceIntervalId) {
        presenceIntervalId = setInterval(() => {
          conn.sendPresenceUpdate('available').catch(() => {});
        }, 10000);
      }
    }
  });

  // ===== MESSAGE HANDLER =====
  conn.ev.on('messages.upsert', async (mek) => {
    if (mek.type !== 'notify') return;

    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    const keyId = msg.key.id;

    // ===== DEDUPE =====
    if (processedMessages.has(keyId)) return;
    processedMessages.add(keyId);
    setTimeout(() => processedMessages.delete(keyId), 60_000);

    // ===== RUN GREETING PLUGIN FIRST =====
    try {
      await greetingPlugin(conn, msg);
    } catch {}

    // ===== STATUS HANDLING =====
    if (msg.key.remoteJid === 'status@broadcast') return;

    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    const senderNumber = sender.split('@')[0];
    const botNumber = conn.user.id.split(':')[0];
    const pushname = msg.pushName || 'unknown';

    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';

    const isCmd = body.startsWith(prefix);
    if (!isCmd) return;

    const args = body.trim().split(/ +/).slice(1);
    const command = body.slice(prefix.length).trim().split(/ +/)[0].toLowerCase();
    const q = args.join(' ');

    const reply = async (text) => {
      await sms(conn, from, text, msg).catch(() => {});
    };

    const matchedCmd = commands.find(
      (c) => c.pattern === command || c.alias?.includes(command)
    );
    if (!matchedCmd) return;

    const isOwner =
      senderNumber === config.OWNER_NUMBER || senderNumber === botNumber;

    if (matchedCmd.category === 'owner' && !isOwner) {
      return reply('⚠️ Owner only command.');
    }

    try {
      await matchedCmd.function(conn, msg, msg, {
        from,
        body,
        args,
        q,
        sender,
        senderNumber,
        botNumber,
        pushname,
        isOwner,
        reply
      });
    } catch (e) {
      reply(`❌ Error: ${e.message}`);
    }
  });
}

// ===== START =====
setTimeout(connectToWA, 4000);

// ===== HEALTH SERVER =====
http.createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0', () => {
  console.log('HTTP server listening');
});
