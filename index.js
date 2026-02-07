const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  downloadContentFromMessage
} = require('@whiskeysockets/baileys');
const fs = require('fs').promises;
const http = require('http');
const P = require('pino');
const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');

global.startTime = Date.now();

// Load plugins
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');
require('./plugins/away');

// Parse ENV for Multi-Session
const sessionIds = process.env.SESSION_IDS ? process.env.SESSION_IDS.split(',').map(s => s.trim()) : [];
const ownerNumbers = process.env.OWNER_NUMBERS ? process.env.OWNER_NUMBERS.split(',').map(n => n.trim()) : [];

if (sessionIds.length !== ownerNumbers.length || sessionIds.length === 0) {
  throw new Error('SESSION_IDS and OWNER_NUMBERS must be provided and match in length.');
}

const sessions = [];

async function connectSession(index) {
  const sessionId = sessionIds[index];
  const ownerNumber = ownerNumbers[index];
  const sessionPath = `./temp/auth/session_${index}`;

  try {
    await fs.mkdir(sessionPath, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  const decoded = Buffer.from(sessionId, 'base64').toString('utf-8');
  await fs.writeFile(
    `${sessionPath}/creds.json`,
    JSON.stringify(JSON.parse(decoded), null, 2)
  );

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
    if (u.connection === 'open') {
      console.log(`📡 Session ${index} connected for ${ownerNumber}!`);
    }
    if (u.connection === 'close') {
      if (u.lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
        console.log(`Session ${index} disconnected, reconnecting...`);
        setTimeout(() => connectSession(index), 2000);
      }
    }
  });

  const sessionState = {
    OWNER_IDLE_MS: 10 * 60 * 1000,
    lastOwnerActivity: Date.now(),
    AWAY_COOLDOWN_MS: 60 * 60 * 1000,
    lastAwayReply: new Map(),
    processedMessages: new Set(),
    processedUpdates: new Set(),
    recentMessages: new Map(),
    recentMedia: new Map(),
    ANTI: {
      antidelete: { enabled: false },
      antiedit: { enabled: false }
    }
  };

  conn.ev.on('messages.upsert', async (mek) => {
    if (mek.type !== 'notify') return;
    const msg = mek.messages[0];
    if (!msg || !msg.message) return;
    const msgId = msg.key.id;
    if (sessionState.processedMessages.has(msgId)) return;
    sessionState.processedMessages.add(msgId);
    setTimeout(() => sessionState.processedMessages.delete(msgId), 120_000);
    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const isFromBot = msg.key.fromMe;

    if (from === 'status@broadcast') {
      try { await conn.readMessages([msg.key]); } catch {}
      return;
    }

    if (isFromBot) sessionState.lastOwnerActivity = Date.now();

    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      '';
    const text = body.trim();

    if (!isGroup) {
      sessionState.recentMessages.set(msgId, {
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
          sessionState.recentMedia.set(msgId, { type, buffer });
        } catch {}
      }
    }

    const ownerOffline = Date.now() - sessionState.lastOwnerActivity > sessionState.OWNER_IDLE_MS;
    if (ownerOffline && !isGroup && !isFromBot) {
      const now = Date.now();
      const last = sessionState.lastAwayReply.get(from) || 0;
      if (now - last > sessionState.AWAY_COOLDOWN_MS) {
        sessionState.lastAwayReply.set(from, now);
        const name = msg.pushName ? ` ${msg.pushName.trim()}` : '';
        const replyText = global.AWAY.message.replace('{name}', name);
        await conn.sendMessage(from, { text: replyText });
        return;
      }
    }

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
        isGroup,
        sessionState
      });
    }
  });

  // Improved anti-delete + anti-edit with debug
  conn.ev.on('messages.update', async (updates) => {
    for (const u of updates) {
      const id = u.key?.id;
      const from = u.key?.remoteJid;
      if (!id || !from || from.endsWith('@g.us')) continue;

      const tag = `${id}:${u.update?.message === null ? 'del' : 'edit'}`;
      if (sessionState.processedUpdates.has(tag)) continue;
      sessionState.processedUpdates.add(tag);
      setTimeout(() => sessionState.processedUpdates.delete(tag), 120_000);

      // Debug log every update (check Render logs after testing edit)
      console.log(`[ANTI DEBUG] Update for msg ${id} from ${from}:`, JSON.stringify(u.update, null, 2));

      // Anti-delete
      if (sessionState.ANTI.antidelete.enabled && u.update?.message === null) {
        const cached = sessionState.recentMessages.get(id);
        if (cached) {
          await conn.sendMessage(from, {
            text: `🗑️ Deleted message:\n${cached.content || '(non-text/media)'}`
          });
        } else {
          console.log(`[ANTI-DELETE] No cache found for ${id}`);
        }
      }

      // Anti-edit - more robust text extraction
      if (sessionState.ANTI.antiedit.enabled && u.update?.message) {
        const cached = sessionState.recentMessages.get(id);
        if (!cached) {
          console.log(`[ANTI-EDIT] No original cache for ${id}`);
          continue;
        }

        let newText = '';
        const newMsg = u.update.message;
        if (newMsg.conversation) newText = newMsg.conversation;
        else if (newMsg.extendedTextMessage?.text) newText = newMsg.extendedTextMessage.text;
        else if (newMsg.imageMessage?.caption) newText = newMsg.imageMessage.caption;
        else if (newMsg.videoMessage?.caption) newText = newMsg.videoMessage.caption;

        newText = newText.trim();
        const oldText = (cached.content || '').trim();

        if (newText && newText !== oldText) {
          await conn.sendMessage(from, {
            text: `✏️ Edited message:\nBefore: ${oldText || '(empty)'}\nAfter: ${newText || '(empty)'}`
          });
          cached.content = newText;
        } else {
          console.log(`[ANTI-EDIT] No meaningful change detected for ${id}`);
        }
      }
    }
  });

  sessions.push({ conn, ownerNumber, sessionState });
  return conn;
}

async function startAllSessions() {
  const connectionPromises = sessionIds.map((_, index) => connectSession(index));
  await Promise.all(connectionPromises);
  console.log('All sessions started.');
}

setTimeout(startAllSessions, 4000);

http.createServer((_, res) => {
  res.writeHead(200);
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0');

process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err);
});
