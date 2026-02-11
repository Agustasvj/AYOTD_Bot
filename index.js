// index.js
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
    version,
    syncFullHistory: true,
    keepAliveIntervalMs: 30000,
    defaultQueryTimeoutMs: 60000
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

  // Per-session state (added VV toggle)
  const sessionState = {
    OWNER_IDLE_MS: 10 * 60 * 1000,
    lastOwnerActivity: Date.now(),
    AWAY_COOLDOWN_MS: 24 * 60 * 60 * 1000,
    lastAwayReply: new Map(),
    processedMessages: new Set(),
    processedUpdates: new Set(),
    recentMessages: new Map(),
    recentMedia: new Map(),
    ANTI: {
      antidelete: { enabled: false },
      antiedit: { enabled: false }
    },
    VV: {
      enabled: false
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

    // Status viewing
    if (from === 'status@broadcast') {
      try { await conn.readMessages([msg.key]); } catch {}
      return;
    }

    // Update owner activity
    if (isFromBot) sessionState.lastOwnerActivity = Date.now();

    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      '';
    const text = body.trim();

    // Cache for anti
    if (!isGroup) {
      sessionState.recentMessages.set(msgId, {
        from,
        content: text,
        ts: Date.now()
      });

      if (sessionState.ANTI.antidelete.enabled && (msg.message.imageMessage || msg.message.videoMessage)) {
        const type = msg.message.imageMessage ? 'image' : 'video';
        const node = msg.message.imageMessage || msg.message.videoMessage;
        try {
          const stream = await downloadContentFromMessage(node, type);
          let buffer = Buffer.from([]);
          for await (const c of stream) buffer = Buffer.concat([buffer, c]);
          sessionState.recentMedia.set(msgId, { type, buffer, caption: node.caption || '' });
        } catch {}
      }
    }

    // Auto-away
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

    // Auto View-Once handler (new)
    if (sessionState.VV.enabled && !isGroup && !isFromBot) {
      let node = null;
      let type = null;
      if (msg.message.viewOnceMessage?.message) {
        const inner = msg.message.viewOnceMessage.message;
        if (inner.imageMessage) {
          node = inner.imageMessage;
          type = 'image';
        } else if (inner.videoMessage) {
          node = inner.videoMessage;
          type = 'video';
        }
      } else if (msg.message.viewOnceMessageV2?.message) {
        const inner = msg.message.viewOnceMessageV2.message;
        if (inner.imageMessage) {
          node = inner.imageMessage;
          type = 'image';
        } else if (inner.videoMessage) {
          node = inner.videoMessage;
          type = 'video';
        }
      }

      if (node && type) {
        try {
          // Mark as read (normal behavior)
          await conn.readMessages([msg.key]);

          // Download
          const stream = await downloadContentFromMessage(node, type);
          let buffer = Buffer.from([]);
          for await (const c of stream) buffer = Buffer.concat([buffer, c]);

          // Forward to owner DM
          const ownerJid = `${ownerNumber}@s.whatsapp.net`;
          const chatName = msg.pushName || from.split('@')[0];
          await conn.sendMessage(ownerJid, {
            [type]: buffer,
            caption: `View-once media received in ${chatName}.`
          });
        } catch (e) {
          console.error('[VV Auto Error]', e);
        }
      }
    }

    // Commands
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

  // Anti-delete/edit
  conn.ev.on('messages.update', async (updates) => {
    for (const u of updates) {
      const id = u.key?.id;
      const from = u.key?.remoteJid;
      if (!id || !from || from.endsWith('@g.us')) continue;

      const tag = `${id}:${u.update?.message === null ? 'del' : 'edit'}`;
      if (sessionState.processedUpdates.has(tag)) continue;
      sessionState.processedUpdates.add(tag);
      setTimeout(() => sessionState.processedUpdates.delete(tag), 120_000);

      if (process.env.DEBUG_ANTI === 'true') {
        console.log(`[ANTI DEBUG] ${tag} from ${from}:`, JSON.stringify(u, null, 2));
      }

      const cached = sessionState.recentMessages.get(id);
      const cachedMedia = sessionState.recentMedia.get(id);
      if (!cached && !cachedMedia) continue;

      if (sessionState.ANTI.antidelete.enabled && u.update?.message === null) {
        if (cachedMedia) {
          await conn.sendMessage(from, {
            [cachedMedia.type]: cachedMedia.buffer,
            caption: `🗑️ Recovered deleted ${cachedMedia.type}${cachedMedia.caption ? `\n${cachedMedia.caption}` : ''}`
          }).catch(() => {});
          sessionState.recentMedia.delete(id);
        } else if (cached) {
          await conn.sendMessage(from, {
            text: `🗑️ Deleted message:\n${cached.content || '(non-text)'}`
          });
        }
        sessionState.recentMessages.delete(id);
      }

      if (sessionState.ANTI.antiedit.enabled && u.update?.message) {
        if (!cached) continue;

        const containers = [
          u.update.message,
          u.update.message?.message,
          u.update.message?.editedMessage?.message,
          u.update.message?.editedMessage
        ].filter(Boolean);

        let newText = '';
        for (const c of containers) {
          if (c.conversation) newText = c.conversation;
          else if (c.extendedTextMessage?.text) newText = c.extendedTextMessage.text;
          else if (c.imageMessage?.caption) newText = c.imageMessage.caption;
          else if (c.videoMessage?.caption) newText = c.videoMessage.caption;
          if (newText) break;
        }
        newText = newText.trim();

        const oldText = (cached.content || '').trim();
        if (newText && newText !== oldText) {
          await conn.sendMessage(from, {
            text: `✏️ Edited message:\nBefore: ${oldText || '(empty)'}\nAfter: ${newText}`
          });
          cached.content = newText;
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
