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

const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');

global.startTime = Date.now();

// ===== OWNER ACTIVITY (AUTO-AWAY) =====
const OWNER_IDLE_MS = 10 * 60 * 1000;
let lastOwnerActivity = Date.now();

// ===== AWAY COOLDOWN =====
const AWAY_COOLDOWN_MS = 60 * 60 * 1000;
const lastAwayReply = new Map();

// ===== HARD DEDUPE =====
const processedMessages = new Set();
const processedUpdates = new Set();

// ===== ANTI CACHE (DM ONLY) =====
const recentMessages = new Map();
const recentMedia = new Map();

// ===== LOAD PLUGINS =====
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');
require('./plugins/away');

// ===== SESSION =====
const sessionPath = './temp/auth';
if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

const decoded = Buffer.from(config.SESSION_ID, 'base64').toString('utf-8');
fs.writeFileSync(
  `${sessionPath}/creds.json`,
  JSON.stringify(JSON.parse(decoded), null, 2)
);

// ===== CONNECT =====
async function connectToWA() {
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestWaWebVersion();

  const conn = makeWASocket({
    logger: P({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    auth: state,
    version
  });

  conn.ev.on('creds.update', saveCreds);

  conn.ev.on('connection.update', (u) => {
    if (u.connection === 'open') console.log('📡 Connected to WhatsApp!');
    if (u.connection === 'close') {
      if (u.lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
        process.exit(1);
      }
    }
  });

  // ===== MESSAGE UPSERT =====
  conn.ev.on('messages.upsert', async (mek) => {
    if (mek.type !== 'notify') return;

    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    const msgId = msg.key.id;
    if (processedMessages.has(msgId)) return;
    processedMessages.add(msgId);
    setTimeout(() => processedMessages.delete(msgId), 120_000);

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const isFromBot = msg.key.fromMe;

    // ===== STATUS VIEW (RESTORED) =====
    if (from === 'status@broadcast') {
      try { await conn.readMessages([msg.key]); } catch {}
      return;
    }

    // ===== OWNER ACTIVITY =====
    if (isFromBot) lastOwnerActivity = Date.now();

    // ===== NORMAL TEXT =====
    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      '';

    const text = body.trim();

    // ===== DM-ONLY CACHING (NO EXCEPTIONS) =====
    if (!isGroup) {
      recentMessages.set(msgId, {
        from,
        content: text,
        ts: Date.now()
      });

      if (msg.message.imageMessage || msg.message.videoMessage) {
        const type = msg.message.imageMessage ? 'image' : 'video';
        const node = msg.message.imageMessage || msg.message.videoMessage;
        try {
          const stream = await downloadContentFromMessage(node, type);
          let buffer = Buffer.from([]);
          for await (const c of stream) buffer = Buffer.concat([buffer, c]);
          recentMedia.set(msgId, { type, buffer });
        } catch {}
      }
    }

    // ===== AUTO-AWAY (DM ONLY) =====
    const ownerOffline = Date.now() - lastOwnerActivity > OWNER_IDLE_MS;

    if (ownerOffline && !isGroup && !isFromBot) {
      const now = Date.now();
      const last = lastAwayReply.get(from) || 0;

      if (now - last > AWAY_COOLDOWN_MS) {
        lastAwayReply.set(from, now);
        const name = msg.pushName ? ` ${msg.pushName.trim()}` : '';
        const replyText = global.AWAY.message.replace('{name}', name);
        await conn.sendMessage(from, { text: replyText });
        return;
      }
    }

    // ===== COMMANDS =====
    if (!text.startsWith('.')) return;

    const args = text.split(/\s+/).slice(1);
    const command = text.slice(1).split(/\s+/)[0].toLowerCase();

    const reply = (t) => sms(conn, from, t, msg).catch(() => {});
    const matched = commands.find(
      c => c.pattern === command || c.alias?.includes(command)
    );

    if (matched) {
      await matched.function(conn, msg, msg, {
        from,
        body: text,
        args,
        command,
        reply,
        isGroup
      });
    }
  });

  // ===== MESSAGE UPDATE (ANTI) =====
  conn.ev.on('messages.update', async (updates) => {
    for (const u of updates) {
      const id = u.key?.id;
      const from = u.key?.remoteJid;
      if (!id || !from || from.endsWith('@g.us')) continue;

      const tag = `${id}:${u.update?.message === null ? 'del' : 'edit'}`;
      if (processedUpdates.has(tag)) continue;
      processedUpdates.add(tag);
      setTimeout(() => processedUpdates.delete(tag), 120_000);

      // ANTI DELETE
      if (global.ANTI.antidelete.enabled && u.update?.message === null) {
        const cached = recentMessages.get(id);
        if (cached) {
          await conn.sendMessage(from, {
            text: `🗑️ Deleted message:\n${cached.content || '(non-text)'}`
          });
        }
      }

      // ANTI EDIT
      if (global.ANTI.antiedit.enabled && u.update?.message) {
        const cached = recentMessages.get(id);
        if (!cached) continue;

        const newText =
          u.update.message.conversation ||
          u.update.message.extendedTextMessage?.text ||
          '';

        if (newText && newText !== cached.content) {
          await conn.sendMessage(from, {
            text: `✏️ Edited message:\nBefore: ${cached.content}\nAfter: ${newText}`
          });
          cached.content = newText;
        }
      }
    }
  });
}

setTimeout(connectToWA, 4000);

// ===== HEALTH SERVER =====
http.createServer((_, res) => {
  res.writeHead(200);
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0');
