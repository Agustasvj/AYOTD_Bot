const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers
} = require('@whiskeysockets/baileys');

const fs = require('fs');
const http = require('http');
const P = require('pino');

const { readEnv } = require('./lib/database');
const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');
const greetingPlugin = require('./plugins/greeting');

global.startTime = Date.now();

// 🔒 STRONG DEDUPE (chat + message)
const processedMessages = new Map();

// Load side-effect plugins
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');

// ===== SESSION =====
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
} catch {
  throw new Error('Invalid SESSION_ID');
}

// ===== CONNECT =====
async function connectToWA() {
  const envConfig = await readEnv();
  const prefix = envConfig.PREFIX;

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestWaWebVersion();

  const conn = makeWASocket({
    logger: P({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    auth: state,
    version,
    syncFullHistory: false
  });

  conn.ev.on('creds.update', saveCreds);

  conn.ev.on('connection.update', (u) => {
    if (u.connection === 'close') {
      if (u.lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
        connectToWA();
      }
    }
    if (u.connection === 'open') {
      console.log('📡 Connected to WhatsApp!');
    }
  });

  // ===== MESSAGE HANDLER =====
  conn.ev.on('messages.upsert', async (mek) => {
    if (mek.type !== 'notify') return;

    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    const keyId = msg.key.id;
    const chatId = msg.key.remoteJid;
    const dedupeKey = `${chatId}:${keyId}`;

    // 🔒 HARD BLOCK DUPLICATES
    if (processedMessages.has(dedupeKey)) return;
    processedMessages.set(dedupeKey, Date.now());
    setTimeout(() => processedMessages.delete(dedupeKey), 120_000);

    // ===== GREETING PLUGIN =====
    const greeted = await greetingPlugin(conn, msg);
    if (greeted) return; // 🔥 STOP HERE – no double replies

    // ===== COMMANDS =====
    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';

    if (!body.startsWith(prefix)) return;

    const args = body.trim().split(/ +/).slice(1);
    const command = body.slice(prefix.length).trim().split(/ +/)[0].toLowerCase();
    const from = msg.key.remoteJid;

    const reply = async (text) =>
      sms(conn, from, text, msg).catch(() => {});

    const matchedCmd = commands.find(
      c => c.pattern === command || c.alias?.includes(command)
    );
    if (!matchedCmd) return;

    try {
      await matchedCmd.function(conn, msg, msg, {
        from,
        body,
        args,
        command,
        reply
      });
    } catch (e) {
      reply(`❌ Error: ${e.message}`);
    }
  });
}

setTimeout(connectToWA, 4000);

// ===== HEALTH SERVER =====
http.createServer((_, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0');
