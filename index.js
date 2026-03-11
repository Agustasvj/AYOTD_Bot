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

const decoded = JSON.parse(
  Buffer.from(sessionId, 'base64').toString('utf-8')
);

// Support both formats
const creds = decoded.creds ? decoded.creds : decoded;

await fs.writeFile(
  `${sessionPath}/creds.json`,
  JSON.stringify(creds, null, 2)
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
      console.log(`Session ${index} (${ownerNumber}) connected`);
    }
    if (u.connection === 'close') {
      if (u.lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
        setTimeout(() => connectSession(index), 2000);
      }
    }
  });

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
    VV_AUTO_ENABLED: false   // ← the toggle we care about
  };

  conn.ev.on('messages.upsert', async (mek) => {
    if (mek.type !== 'notify') return;
    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    const msgId = msg.key.id;
    if (sessionState.processedMessages.has(msgId)) return;
    sessionState.processedMessages.add(msgId);
    setTimeout(() => sessionState.processedMessages.delete(msgId), 120000);

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const isFromMe = msg.key.fromMe;

    // Status auto-view
    if (from === 'status@broadcast') {
      await conn.readMessages([msg.key]).catch(() => {});
      return;
    }

    if (isFromMe) sessionState.lastOwnerActivity = Date.now();

    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      '';
    const text = body.trim();

    // Cache for anti-delete/edit (DMs only)
    if (!isGroup) {
      sessionState.recentMessages.set(msgId, { from, content: text, ts: Date.now() });

      if (sessionState.ANTI.antidelete.enabled && (msg.message.imageMessage || msg.message.videoMessage)) {
        const type = msg.message.imageMessage ? 'image' : 'video';
        const node = msg.message.imageMessage || msg.message.videoMessage;
        try {
          const stream = await downloadContentFromMessage(node, type);
          let buffer = Buffer.from([]);
          for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
          sessionState.recentMedia.set(msgId, { type, buffer, caption: node.caption || '' });
        } catch {}
      }
    }

    // Auto-away logic
    const ownerOffline = Date.now() - sessionState.lastOwnerActivity > sessionState.OWNER_IDLE_MS;
    if (ownerOffline && !isGroup && !isFromMe) {
      const now = Date.now();
      const lastReply = sessionState.lastAwayReply.get(from) || 0;
      if (now - lastReply > sessionState.AWAY_COOLDOWN_MS) {
        sessionState.lastAwayReply.set(from, now);
        const name = msg.pushName ? ` ${msg.pushName.trim()}` : '';
        const replyText = global.AWAY?.message?.replace('{name}', name) || 'I am currently away.';
        await conn.sendMessage(from, { text: replyText });
      }
    }

    // ────────────────────────────────────────────────
    //               AUTO VIEW-ONCE FORWARD
    // ────────────────────────────────────────────────
    if (sessionState.VV_AUTO_ENABLED && !isGroup && !isFromMe) {
      let mediaNode = null;
      let mediaType = null;

      // Check common view-once structures
      const possibleViewOnce = [
        msg.message?.viewOnceMessage?.message,
        msg.message?.viewOnceMessageV2?.message,
        msg.message?.viewOnceMessage?.message?.imageMessage && msg.message.viewOnceMessage.message,
        msg.message?.viewOnceMessage?.message?.videoMessage && msg.message.viewOnceMessage.message
      ].find(Boolean);

      if (possibleViewOnce) {
        if (possibleViewOnce.imageMessage) {
          mediaNode = possibleViewOnce.imageMessage;
          mediaType = 'image';
        } else if (possibleViewOnce.videoMessage) {
          mediaNode = possibleViewOnce.videoMessage;
          mediaType = 'video';
        }
      }

      if (mediaNode && mediaType) {
        try {
          // Normal behavior: mark as read
          await conn.readMessages([msg.key]);

          // Download the media
          const stream = await downloadContentFromMessage(mediaNode, mediaType);
          let buffer = Buffer.from([]);
          for await (const chunk of stream) {
            buffer = Buffer.concat([buffer, chunk]);
          }

          // Forward to owner DM
          const ownerJid = `${ownerNumber}@s.whatsapp.net`;
          const senderName = msg.pushName || from.split('@')[0];
          await conn.sendMessage(ownerJid, {
            [mediaType]: buffer,
            caption: `View-once ${mediaType} received from ${senderName} (${from})`
          });

          console.log(`[VV AUTO] Forwarded ${mediaType} from ${from} to owner`);
        } catch (err) {
          console.error('[VV AUTO ERROR]', err.message);
        }
      }
    }

    // ────────────────────────────────────────────────
    //                    COMMANDS
    // ────────────────────────────────────────────────
    if (!text.startsWith('.')) return;

    const args = text.slice(1).trim().split(/\s+/);
    const cmdName = args.shift().toLowerCase();
    const replyFn = (txt) => sms(conn, from, txt, msg).catch(() => {});

    const matchedCmd = commands.find(
      c => c.pattern === cmdName || (c.alias && c.alias.includes(cmdName))
    );

    if (matchedCmd) {
    await matchedCmd.function(conn, msg, msg, {
      from,
      body: text,
      args,
      command: cmdName,
      reply: replyFn,
      isGroup,
      ownerNumber,
      sessionState
    });
    }
  });

  // Anti-delete / anti-edit handler (unchanged from working version)
  conn.ev.on('messages.update', async (updates) => {
    for (const u of updates) {
      const id = u.key?.id;
      const from = u.key?.remoteJid;
      if (!id || !from || from.endsWith('@g.us')) continue;

      const tag = `${id}:${u.update?.message === null ? 'del' : 'edit'}`;
      if (sessionState.processedUpdates.has(tag)) continue;
      sessionState.processedUpdates.add(tag);
      setTimeout(() => sessionState.processedUpdates.delete(tag), 120000);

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
          await conn.sendMessage(from, { text: `🗑️ Deleted: ${cached.content || '(non-text)'}` });
        }
        sessionState.recentMessages.delete(id);
      }

      if (sessionState.ANTI.antiedit.enabled && u.update?.message) {
        if (!cached) continue;

        let newText = '';
        const msgContent = u.update.message;
        if (msgContent.conversation) newText = msgContent.conversation;
        else if (msgContent.extendedTextMessage?.text) newText = msgContent.extendedTextMessage.text;
        else if (msgContent.imageMessage?.caption) newText = msgContent.imageMessage.caption;
        else if (msgContent.videoMessage?.caption) newText = msgContent.videoMessage.caption;

        newText = newText.trim();
        const oldText = (cached.content || '').trim();

        if (newText && newText !== oldText) {
          await conn.sendMessage(from, {
            text: `✏️ Edited:\nBefore: ${oldText || '(empty)'}\nAfter: ${newText}`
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
  await Promise.all(sessionIds.map((_, i) => connectSession(i)));
  console.log('All sessions started.');
}

setTimeout(startAllSessions, 4000);

http.createServer((_, res) => {
  res.writeHead(200);
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0');

process.on('unhandledRejection', console.error);
