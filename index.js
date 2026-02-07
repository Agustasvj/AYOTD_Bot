// index.js
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  downloadContentFromMessage
} = require('@whiskeysockets/baileys');
const fs = require('fs-extra'); // Changed to fs-extra for easier dir handling
const http = require('http');
const P = require('pino');
const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');
global.startTime = Date.now();

// ===== LOAD PLUGINS (Shared across sessions) =====
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');
require('./plugins/away');

// ===== PARSE ENV for Multi-Session =====
const sessionIds = process.env.SESSION_IDS ? process.env.SESSION_IDS.split(',').map(s => s.trim()) : [];
const ownerNumbers = process.env.OWNER_NUMBERS ? process.env.OWNER_NUMBERS.split(',').map(n => n.trim()) : [];

if (sessionIds.length !== ownerNumbers.length || sessionIds.length === 0) {
  throw new Error('SESSION_IDS and OWNER_NUMBERS must be provided and match in length.');
}

// ===== SESSIONS ARRAY =====
const sessions = [];

// ===== CONNECT FUNCTION (Per Session) =====
async function connectSession(index) {
  const sessionId = sessionIds[index];
  const ownerNumber = ownerNumbers[index];
  const sessionPath = `./temp/auth/session_${index}`;
  
  // Ensure session dir exists
  await fs.ensureDir(sessionPath);
  
  // Decode and write creds.json
  const decoded = Buffer.from(sessionId, 'base64').toString('utf-8');
  await fs.writeFile(`${sessionPath}/creds.json`, JSON.stringify(JSON.parse(decoded), null, 2));
  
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
    if (u.connection === 'open') console.log(`📡 Session ${index} connected for ${ownerNumber}!`);
    if (u.connection === 'close') {
      if (u.lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) {
        console.log(`Session ${index} disconnected, reconnecting...`);
        connectSession(index); // Reconnect logic
      }
    }
  });
  
  // ===== PER-SESSION STATE =====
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
  
  // ===== MESSAGE UPSERT (Per Session) =====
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
    
    // ===== STATUS VIEW (RESTORED) =====
    if (from === 'status@broadcast') {
      try { await conn.readMessages([msg.key]); } catch {}
      return;
    }
    
    // ===== OWNER ACTIVITY =====
    if (isFromBot) sessionState.lastOwnerActivity = Date.now();
    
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
    
    // ===== AUTO-AWAY (DM ONLY) =====
    const ownerOffline = Date.now() - sessionState.lastOwnerActivity > sessionState.OWNER_IDLE_MS;
    if (ownerOffline && !isGroup && !isFromBot) {
      const now = Date.now();
      const last = sessionState.lastAwayReply.get(from) || 0;
      if (now - last > sessionState.AWAY_COOLDOWN_MS) {
        sessionState.lastAwayReply.set(from, now);
        const name = msg.pushName ? ` ${msg.pushName.trim()}` : '';
        const replyText = global.AWAY.message.replace('{name}', name); // Assuming global.AWAY from config
        await conn.sendMessage(from, { text: replyText });
        return;
      }
    }
    
    // ===== COMMANDS (Shared, but pass conn) =====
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
        sessionState // Pass sessionState for plugins that need it (e.g., anti)
      });
    }
  });
  
  // ===== MESSAGE UPDATE (ANTI) (Per Session) =====
  conn.ev.on('messages.update', async (updates) => {
    for (const u of updates) {
      const id = u.key?.id;
      const from = u.key?.remoteJid;
      if (!id || !from || from.endsWith('@g.us')) continue;
      const tag = `${id}:${u.update?.message === null ? 'del' : 'edit'}`;
      if (sessionState.processedUpdates.has(tag)) continue;
      sessionState.processedUpdates.add(tag);
      setTimeout(() => sessionState.processedUpdates.delete(tag), 120_000);
      
      // ANTI DELETE
      if (sessionState.ANTI.antidelete.enabled && u.update?.message === null) {
        const cached = sessionState.recentMessages.get(id);
        if (cached) {
          await conn.sendMessage(from, {
            text: `🗑️ Deleted message:\n${cached.content || '(non-text)'}`
          });
        }
      }
      
      // ANTI EDIT
      if (sessionState.ANTI.antiedit.enabled && u.update?.message) {
        const cached = sessionState.recentMessages.get(id);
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
  
  // Store session
  sessions.push({ conn, ownerNumber, sessionState });
  return conn;
}

// ===== START ALL SESSIONS =====
async function startAllSessions() {
  const connectionPromises = sessionIds.map((_, index) => connectSession(index));
  await Promise.all(connectionPromises);
  console.log('All sessions started.');
}

setTimeout(startAllSessions, 4000);

// ===== HEALTH SERVER (Single for all) =====
http.createServer((_, res) => {
  res.writeHead(200);
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0');
