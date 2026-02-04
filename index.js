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

const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');

global.startTime = Date.now();

// ===== OWNER ACTIVITY TRACKING =====
const OWNER_IDLE_MS = 10 * 60 * 1000; // 10 minutes = offline
let lastOwnerActivity = Date.now();

// ===== AWAY COOLDOWN =====
const AWAY_COOLDOWN_MS = 5 * 60 * 1000;
const lastAwayReply = new Map(); // chatJid -> timestamp

// ===== MESSAGE DEDUPE =====
const processedMessages = new Set();

// ===== LOAD PLUGINS =====
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');
require('./plugins/away');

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
    if (u.connection === 'open') {
      console.log('📡 Connected to WhatsApp!');
    }

    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) {
        process.exit(1);
      }
    }
  });

  // ===== MESSAGE HANDLER =====
  conn.ev.on('messages.upsert', async (mek) => {
    if (mek.type !== 'notify') return;

    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    // ===== DEDUPE =====
    const msgId = msg.key.id;
    if (processedMessages.has(msgId)) return;
    processedMessages.add(msgId);
    setTimeout(() => processedMessages.delete(msgId), 120_000);

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const isFromBot = msg.key.fromMe;

    // ===== STATUS VIEW =====
    if (from === 'status@broadcast') {
      try { await conn.readMessages([msg.key]); } catch {}
      return;
    }

    // ===== NORMALIZE TEXT =====
    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      '';

    const text = body.trim();

    // ===== OWNER ACTIVITY (ONLINE SIGNAL) =====
    if (isFromBot) {
      lastOwnerActivity = Date.now();
    }

    // ===== AUTO-AWAY LOGIC =====
    const ownerOffline =
      Date.now() - lastOwnerActivity > OWNER_IDLE_MS;

    const isOwnerDM =
      config.OWNER_NUMBER &&
      from === `${config.OWNER_NUMBER}@s.whatsapp.net`;

    if (ownerOffline && (!isFromBot || isOwnerDM)) {
      const scope = global.AWAY.scope;
      const allowed =
        (scope === 'dm' && !isGroup) ||
        (scope === 'group' && isGroup) ||
        scope === 'both';

      const now = Date.now();
      const last = lastAwayReply.get(from) || 0;

      if (allowed && now - last > AWAY_COOLDOWN_MS) {
        lastAwayReply.set(from, now);

        // ✅ SAFE NAME RESOLUTION (pushName ONLY)
        const name = msg.pushName ? msg.pushName.trim() : '';
        const finalText = global.AWAY.message.replace(
          '{name}',
          name ? ` ${name}` : ''
        );

        await conn.sendMessage(from, { text: finalText });
        return; // ⛔ stop like WhatsApp Business
      }
    }

    // ===== COMMANDS =====
    if (!text.startsWith('.')) return;

    const args = text.split(/\s+/).slice(1);
    const command = text.slice(1).split(/\s+/)[0].toLowerCase();

    const reply = async (txt) =>
      sms(conn, from, txt, msg).catch(() => {});

    const matchedCmd = commands.find(
      c => c.pattern === command || c.alias?.includes(command)
    );
    if (!matchedCmd) return;

    try {
      await matchedCmd.function(conn, msg, msg, {
        from,
        body: text,
        args,
        command,
        reply,
        isGroup
      });
    } catch (e) {
      reply(`❌ Error: ${e.message}`);
    }
  });
}

setTimeout(connectToWA, 4000);

// ===== HEALTH SERVER =====
http.createServer((_, res) => {
  res.writeHead(200);
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0');
