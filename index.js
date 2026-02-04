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

// ===== MESSAGE CACHE (DM ONLY) =====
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

  // ===== MESSAGE HANDLER =====
  conn.ev.on('messages.upsert', async (mek) => {
    if (mek.type !== 'notify') return;

    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const keyId = msg.key.id;

    // ===== STATUS =====
    if (from === 'status@broadcast') return;

    // ===== DM-ONLY CACHING =====
    if (!isGroup && keyId) {
      const body =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        '';

      if (!msg.key.fromMe || from === `${config.OWNER_NUMBER}@s.whatsapp.net`) {
        recentMessages.set(keyId, {
          from,
          sender: msg.key.participant || from,
          content: body,
          ts: Date.now()
        });
      }

      // cache media for anti-delete
      try {
        if (global.ANTI.antidelete.enabled) {
          let type, node;
          if (msg.message.imageMessage) {
            type = 'image';
            node = msg.message.imageMessage;
          } else if (msg.message.videoMessage) {
            type = 'video';
            node = msg.message.videoMessage;
          }

          if (type && node) {
            const stream = await downloadContentFromMessage(node, type);
            let buffer = Buffer.from([]);
            for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
            recentMedia.set(keyId, { type, buffer, from });
          }
        }
      } catch {}
    }

    // ===== COMMANDS =====
    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';

    if (body.startsWith('.')) {
      const args = body.trim().split(/\s+/).slice(1);
      const command = body.slice(1).split(/\s+/)[0].toLowerCase();

      const reply = (t) => sms(conn, from, t, msg).catch(() => {});

      const matched = commands.find(
        c => c.pattern === command || c.alias?.includes(command)
      );
      if (matched) {
        await matched.function(conn, msg, msg, {
          from,
          body,
          args,
          command,
          reply
        });
      }
    }
  });

  // ===== ANTI DELETE / EDIT (DM ONLY) =====
  conn.ev.on('messages.update', async (updates) => {
    for (const u of updates) {
      const id = u.key?.id;
      const from = u.key?.remoteJid;
      if (!id || !from || from.endsWith('@g.us')) continue;

      // ANTI DELETE
      if (
        global.ANTI.antidelete.enabled &&
        u.update?.message === null &&
        recentMessages.has(id)
      ) {
        const cached = recentMessages.get(id);
        await conn.sendMessage(from, {
          text: `🗑️ Deleted message:\n${cached.content || '(non-text)'}`
        });
        recentMessages.delete(id);
      }

      // ANTI EDIT
      if (
        global.ANTI.antiedit.enabled &&
        u.update?.message
      ) {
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
