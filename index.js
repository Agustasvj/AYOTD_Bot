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

// ===== DEDUPE =====
const processedMessages = new Set();

// ===== GREETING COOLDOWN =====
const lastGreeting = new Map();
const GREETING_COOLDOWN_MS = 60 * 1000;

// ===== LOAD PLUGINS =====
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');
require('./plugins/greeting');

// ===== SESSION =====
const sessionPath = './temp/auth';
if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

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
    // 🔥 CRITICAL FIX
    if (mek.type !== 'notify') return;

    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    // ===== DEDUPE =====
    const msgId = msg.key.id;
    if (processedMessages.has(msgId)) return;
    processedMessages.add(msgId);
    setTimeout(() => processedMessages.delete(msgId), 120_000);

    // ===== STATUS VIEW =====
    if (msg.key.remoteJid === 'status@broadcast') {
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

    const text = body.toLowerCase().trim();
    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const isFromBot = msg.key.fromMe;

    // ===== GREETING =====
    if (global.GREETING?.enabled && !isFromBot && text) {
      const scope = global.GREETING.scope;
      const allowed =
        (scope === 'dm' && !isGroup) ||
        (scope === 'group' && isGroup) ||
        scope === 'both';

      const triggers = ['hi', 'hello', 'hey', 'yooh', 'wassup', 'semaje'];
      const hasGreeting = triggers.some(t => text.includes(t));

      const now = Date.now();
      const last = lastGreeting.get(from) || 0;

      if (allowed && hasGreeting && now - last > GREETING_COOLDOWN_MS) {
        const jid = msg.key.participant || msg.key.remoteJid;

        const name =
          msg.pushName ||
          conn.contacts?.[jid]?.name ||
          conn.contacts?.[jid]?.notify ||
          '';

        lastGreeting.set(from, now);

        const replyText = name
          ? `¿Cómo estás? ✨ ${name}, I’m offline right now — leave your message and I’ll reply soon 💬`
          : `¿Cómo estás? ✨ I’m offline right now — leave your message and I’ll reply soon 💬`;

        await conn.sendMessage(from, { text: replyText });
        return;
      }
    }

    // ===== COMMANDS =====
    if (!text.startsWith('.')) return;

    const args = text.split(/\s+/).slice(1);
    const command = text.slice(1).split(/\s+/)[0];

    const reply = async (txt) =>
      sms(conn, from, txt, msg).catch(() => {});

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
