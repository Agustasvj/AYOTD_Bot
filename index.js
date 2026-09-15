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
require('./plugins/sticker');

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

  // msgStore lets Baileys re-decrypt messages on retry — fixes 'waiting for this message'
  const msgStore = new Map();

  const sessionState = {
    processedMessages: new Set(),
    processedUpdates: new Set(),
    recentMessages: new Map(),
    recentMedia: new Map(),
    ANTI: {
      antidelete: { enabled: true },
      antiedit: { enabled: true }
    },
    lastOwnerActivity: 0
  };

  try {
    await fs.mkdir(sessionPath, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  // Only seed creds.json on first run — after that Baileys manages it.
  // Overwriting on every restart wipes Signal pre-keys and causes
  // "Waiting for this message" decryption failures.
  const credsPath = `${sessionPath}/creds.json`;
  let credsFileExists = false;
  try {
    await fs.access(credsPath);
    credsFileExists = true;
  } catch { /* file doesn't exist yet */ }

  if (!credsFileExists) {
    const decoded = JSON.parse(Buffer.from(sessionId, 'base64').toString('utf-8'));
    const creds = decoded.creds ? decoded.creds : decoded;
    await fs.writeFile(credsPath, JSON.stringify(creds, null, 2));
    console.log(`Session ${index}: wrote initial creds.json`);
  } else {
    console.log(`Session ${index}: using existing auth state`);
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestWaWebVersion();

  const conn = makeWASocket({
    logger: P({ level: 'silent' }),
    browser: Browsers.macOS('Chrome'),
    auth: state,
    version,
    syncFullHistory: false,
    keepAliveIntervalMs: 30000,
    defaultQueryTimeoutMs: 60000,
    // Required to re-decrypt retried messages — prevents 'waiting for this message'
    getMessage: async (key) => {
      return msgStore.get(key.id) || undefined;
    }
  });

  conn.ev.on('creds.update', saveCreds);

  conn.ev.on('connection.update', async (u) => {
    if (u.connection === 'open') {
      if (!sessionState.isConnected) {
        console.log(`Session ${index} (${ownerNumber}) connected`);
        sessionState.isConnected = true;

        // Send startup DM to owner
        const ownerJid = ownerNumber.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
        const uptime = new Date().toLocaleString('en-KE', { timeZone: 'Africa/Nairobi' });
        await conn.sendMessage(ownerJid, {
          text: `✅ *Sierra MD is now online!*\n\n` +
                `📅 *Time:* ${uptime}\n` +
                `🔢 *Session:* ${index}\n` +
                `📞 *Number:* ${ownerNumber}\n\n` +
                `_Type .alive to confirm the bot is responding._`
        }).catch(() => {});
      }
    }
    if (u.connection === 'close') {
      sessionState.isConnected = false;
      if (u.lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
        setTimeout(() => connectSession(index), 2000);
      }
    }
  });
  
  conn.ev.on('messages.upsert', async (mek) => {
    // Cache every message so getMessage can serve decryption retries
    for (const m of mek.messages) {
      if (m.key?.id && m.message) {
        msgStore.set(m.key.id, m.message);
        setTimeout(() => msgStore.delete(m.key.id), 300000);
      }
    }

    // View ALL status updates in this batch.
    // Statuses can arrive as both 'notify' and 'append' types.
    // readMessages() does NOT work for statuses — must use sendReadReceipt per sender.
    for (const m of mek.messages) {
      if (m.key?.remoteJid !== 'status@broadcast' || m.key?.fromMe || !m.message) continue;
      const sender = m.key.participant || m.participant;
      if (!sender) continue;
      await conn.sendReadReceipt('status@broadcast', sender, [m.key.id]).catch(() => {});
    }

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

    // Skip status messages (already handled above)
    if (from === 'status@broadcast') return;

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
      const ownerJid = ownerNumber.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
      await matchedCmd.function(conn, msg, msg, {
        from,
        body: text,
        args,
        command: cmdName,
        reply: replyFn,
        quoted: msg,
        isGroup,
        ownerNumber,
        ownerJid,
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
