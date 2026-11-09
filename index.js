const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  downloadContentFromMessage,
  normalizeMessageContent,
  BufferJSON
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
require('./plugins/menu');

// Resolve command names and aliases in O(1) during message handling.
const commandMap = new Map();
for (const command of commands) {
  if (command.pattern && !commandMap.has(command.pattern)) commandMap.set(command.pattern, command);
  if (Array.isArray(command.alias)) {
    for (const alias of command.alias) {
      if (alias && !commandMap.has(alias)) commandMap.set(alias, command);
    }
  }
}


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

  // Import a complete Baileys auth export once. A valid session consists of
  // BOTH creds and Signal keys; creds-only imports can connect but cannot
  // decrypt messages addressed to missing Signal sessions/pre-keys.
  const credsPath = `${sessionPath}/creds.json`;
  const reviveAuthBuffers = (key, value) => {
    if (value?.type === 'Buffer' && Array.isArray(value.data)) {
      return Buffer.from(value.data);
    }
    return BufferJSON.reviver(key, value);
  };

  let decodedSession;
  try {
    decodedSession = JSON.parse(
      Buffer.from(sessionId, 'base64').toString('utf-8'),
      reviveAuthBuffers
    );
  } catch (err) {
    throw new Error(`Session ${index}: SESSION_IDS entry is not valid base64-encoded Baileys JSON: ${err.message}`);
  }

  const importedCreds = decodedSession?.creds || decodedSession;
  const importedKeys = decodedSession?.keys || decodedSession?.authState?.keys || {};
  const hasCredsFile = await fs.access(credsPath).then(() => true).catch(() => false);

  if (!hasCredsFile) {
    await fs.writeFile(credsPath, JSON.stringify(importedCreds, BufferJSON.replacer, 2));
    console.log(`Session ${index}: imported initial credentials`);
  } else {
    // Migrate legacy JSON.stringify(Buffer) records to Baileys BufferJSON format.
    // This is safe: it preserves the existing live credentials and only normalizes serialization.
    const existingCreds = JSON.parse(await fs.readFile(credsPath, 'utf-8'), reviveAuthBuffers);
    await fs.writeFile(credsPath, JSON.stringify(existingCreds, BufferJSON.replacer, 2));
    console.log(`Session ${index}: existing credentials preserved and serialization normalized`);
  }

  // useMultiFileAuthState stores each Signal key record as <type>-<id>.json.
  // Restore exported records only where a local record does not already exist.
  let restoredKeyCount = 0;
  for (const [type, records] of Object.entries(importedKeys || {})) {
    if (!records || typeof records !== 'object' || Array.isArray(records)) continue;
    for (const [id, value] of Object.entries(records)) {
      if (!/^[a-zA-Z0-9_.:-]+$/.test(type) || !/^[a-zA-Z0-9_.:-]+$/.test(id)) continue;
      const keyFileName = `${type}-${id}.json`.replace(/\//g, '__').replace(/:/g, '-');
      const keyPath = `${sessionPath}/${keyFileName}`;
      const exists = await fs.access(keyPath).then(() => true).catch(() => false);
      if (exists || value === undefined || value === null) continue;
      await fs.writeFile(keyPath, JSON.stringify(value, BufferJSON.replacer));
      restoredKeyCount++;
    }
  }

  const authFiles = await fs.readdir(sessionPath);
  const localKeyFileCount = authFiles.filter(name => name !== 'creds.json' && name.endsWith('.json')).length;
  if (localKeyFileCount === 0 && restoredKeyCount === 0) {
    console.error(`Session ${index}: WARNING — no Signal key files found in the imported session. A creds-only session cannot recover missing Signal keys; generate a fresh linked-device session that exports creds AND keys.`);
  } else {
    console.log(`Session ${index}: Signal key files present (${localKeyFileCount}); restored ${restoredKeyCount} from SESSION_IDS`);
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestWaWebVersion();

  const conn = makeWASocket({
    logger: P({ level: 'silent' }),
    browser: ['Sierra MD', 'Ubuntu', 'Chrome'],
    auth: state,
    version,
    syncFullHistory: false,
    keepAliveIntervalMs: 30000,
    defaultQueryTimeoutMs: 60000,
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
    // Status updates may arrive in notify or append batches.
    for (const incoming of mek.messages || []) {
      if (incoming.key?.id && incoming.message) {
        msgStore.set(incoming.key.id, incoming.message);
        setTimeout(() => msgStore.delete(incoming.key.id), 300000);
      }

      if (incoming.key?.remoteJid === 'status@broadcast' && !incoming.key?.fromMe) {
        try {
          await conn.readMessages([incoming.key]);
          console.log('[STATUS] Session ' + index + ': viewed status ' + (incoming.key.id || '(no id)'));
        } catch (err) {
          console.error('[STATUS] Session ' + index + ': read receipt failed:', err?.message || err);
        }
      }
    }

    if (!['notify', 'append'].includes(mek.type)) return;

    for (const rawMsg of mek.messages || []) {
      if (!rawMsg?.message || !rawMsg.key?.remoteJid ||
          rawMsg.key.remoteJid === 'status@broadcast') continue;

      const msgId = rawMsg.key.id;
      if (!msgId || sessionState.processedMessages.has(msgId)) continue;

      const normalized = normalizeMessageContent(rawMsg.message) || rawMsg.message;
      const msg = { ...rawMsg, message: normalized };
      const from = msg.key.remoteJid;
      const isGroup = from.endsWith('@g.us');
      const isFromMe = Boolean(msg.key.fromMe);

      // Avoid replaying old history as commands.
      const timestamp = Number(msg.messageTimestamp || 0);
      if (mek.type === 'append' && timestamp &&
          (Date.now() / 1000 - timestamp) > 300) continue;

      sessionState.processedMessages.add(msgId);
      setTimeout(() => sessionState.processedMessages.delete(msgId), 120000);

      if (isFromMe) sessionState.lastOwnerActivity = Date.now();

      const body =
        normalized.conversation ||
        normalized.extendedTextMessage?.text ||
        normalized.imageMessage?.caption ||
        normalized.videoMessage?.caption ||
        normalized.documentMessage?.caption ||
        '';
      const text = String(body).trim();

      if (!isGroup) {
        sessionState.recentMessages.set(msgId, { from, content: text, ts: Date.now() });

        if (sessionState.ANTI.antidelete.enabled &&
            (normalized.imageMessage || normalized.videoMessage)) {
          const type = normalized.imageMessage ? 'image' : 'video';
          const node = normalized.imageMessage || normalized.videoMessage;
          try {
            const stream = await downloadContentFromMessage(node, type);
            let buffer = Buffer.from([]);
            for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);
            sessionState.recentMedia.set(msgId, { type, buffer, caption: node.caption || '' });
          } catch (err) {
            console.error('[ANTI-DELETE] Session ' + index + ': media cache failed:', err?.message || err);
          }
        }
      }

      const prefix = config.PREFIX || '.';
      if (!text.startsWith(prefix)) continue;

      const args = text.slice(prefix.length).trim().split(/\s+/);
      const cmdName = (args.shift() || '').toLowerCase();
      if (!cmdName) continue;

      const replyFn = (txt) => sms(conn, from, txt, msg).catch(err => {
        console.error('[COMMAND] Session ' + index + ': reply failed:', err?.message || err);
      });

      const matchedCmd = commandMap.get(cmdName);

      if (!matchedCmd) {
        console.log('[COMMAND] Session ' + index + ': no command matched "' + cmdName + '"');
        continue;
      }

      const ownerJid = ownerNumber.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
      const senderJid = isGroup ? (msg.key.participant || '') : from;
      const ownerDigits = ownerNumber.replace(/[^0-9]/g, '');
      const isOwner = isFromMe || senderJid === ownerJid ||
        senderJid.split('@')[0].split(':')[0] === ownerDigits;

      if (matchedCmd.restrictToOwner && !isOwner) {
        await replyFn('⛔ This command is restricted to the bot owner.');
        continue;
      }

      console.log('[COMMAND] Session ' + index + ': executing "' + cmdName + '" from ' + senderJid);
      try {
        await matchedCmd.function(conn, msg, msg, {
          from, body: text, args, command: cmdName, reply: replyFn,
          quoted: msg, isGroup, ownerNumber, ownerJid, sessionState
        });
      } catch (err) {
        console.error('[COMMAND] Session ' + index + ': "' + cmdName + '" failed:', err?.stack || err);
        await replyFn('❌ Command failed: ' + (err?.message || 'unknown error'));
      }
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
