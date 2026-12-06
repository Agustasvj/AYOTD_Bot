require('dotenv').config();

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
const path = require('path');
const P = require('pino');
const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');
const { handleIncomingMessage, senderPhone, interactiveReplyId } = require('./lib/ayotd');

global.startTime = Date.now();

// Only these prefixed commands exist. .alive is a health check; .tourl turns a replied-to picture
// into a link for menu items. Both can be used by the owner(s) only (.alive is open to everyone).
require('./plugins/alive');
require('./plugins/tourl');
const ENABLED_COMMANDS = new Set(['alive', 'tourl']);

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

if (sessionIds.length !== ownerNumbers.length || sessionIds.length === 0 ||
    sessionIds.some(value => !value) || ownerNumbers.some(value => !value)) {
  throw new Error('SESSION_IDS and OWNER_NUMBERS must be provided and match in length.');
}

const sessions = new Map();
const reconnectTimers = new Map();
const reconnectAttempts = new Map();
const connectingSessions = new Set();

function scheduleReconnect(index, minimumDelayMs = 0) {
  if (reconnectTimers.has(index)) return;
  const attempt = (reconnectAttempts.get(index) || 0) + 1;
  reconnectAttempts.set(index, attempt);
  const delay = Math.max(minimumDelayMs, Math.min(30000, 2000 * (2 ** Math.min(attempt - 1, 4))));
  console.warn('[SESSION ' + index + '] Reconnecting in ' + Math.round(delay / 1000) + 's (attempt ' + attempt + ')');
  const timer = setTimeout(() => {
    reconnectTimers.delete(index);
    connectSession(index).catch(err => {
      console.error('[SESSION ' + index + '] Reconnect failed:', err?.stack || err);
      scheduleReconnect(index);
    });
  }, delay);
  reconnectTimers.set(index, timer);
}

function pruneCache(map, maxAgeMs, maxEntries) {
  const now = Date.now();
  for (const [key, value] of map) {
    if (!value?.ts || now - value.ts > maxAgeMs) map.delete(key);
  }
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

// Unwrap WhatsApp ephemeral wrappers and identify view-once payloads.
function extractViewOnce(message) {
  let content = message;
  let isViewOnce = false;

  for (let depth = 0; depth < 6 && content; depth++) {
    if (content.ephemeralMessage?.message) {
      content = content.ephemeralMessage.message;
      continue;
    }
    if (content.viewOnceMessage?.message) {
      content = content.viewOnceMessage.message;
      isViewOnce = true;
      continue;
    }
    if (content.viewOnceMessageV2?.message) {
      content = content.viewOnceMessageV2.message;
      isViewOnce = true;
      continue;
    }
    if (content.viewOnceMessageV2Extension?.message) {
      content = content.viewOnceMessageV2Extension.message;
      isViewOnce = true;
      continue;
    }
    if (content.documentWithCaptionMessage?.message) {
      content = content.documentWithCaptionMessage.message;
      continue;
    }
    break;
  }

  if (content?.imageMessage?.viewOnce || content?.videoMessage?.viewOnce) {
    isViewOnce = true;
  }
  return { content: content || {}, isViewOnce };
}

async function cacheStatusForRecovery(conn, incoming, sessionState, ownerJid, index) {
  if (!sessionState.STATUS_ARCHIVE.enabled) return;
  const id = incoming.key?.id;
  if (!id || !incoming.message) return;

  const normalized = normalizeMessageContent(incoming.message) || incoming.message;
  // Match only phone-number JIDs. LID-only identities cannot safely be mapped to a phone number.
  const senderCandidates = [
    incoming.key.participantPn,
    incoming.key.participantAlt,
    incoming.key.participant
  ].filter(Boolean);
  const senderJid = senderCandidates.find(value =>
    /@(s\.whatsapp\.net|c\.us)$/.test(String(value))
  ) || '';
  const senderAddress = String(senderJid).split('@')[0].split(':')[0];
  const senderNumber = senderJid ? senderAddress.replace(/\D/g, '') : '';
  if (!senderNumber || !sessionState.approvedStatusSenders.has(senderNumber)) {
    const seen = senderCandidates.length ? senderCandidates.join(',') : 'no participant JID';
    console.log('[STATUS] Session ' + index + ': ignored status from unapproved/unresolved sender (' + seen + ').');
    return;
  }
  const text = normalized.conversation ||
    normalized.extendedTextMessage?.text ||
    normalized.imageMessage?.caption ||
    normalized.videoMessage?.caption ||
    normalized.documentMessage?.caption ||
    '';

  const mediaNode = normalized.imageMessage || normalized.videoMessage;
  const mediaType = normalized.imageMessage ? 'image' :
    normalized.videoMessage ? 'video' : null;

  const entry = {
    senderJid,
    text: String(text || '').trim(),
    type: null,
    buffer: null,
    caption: String(text || '').trim(),
    ts: Date.now()
  };

  if (mediaNode && mediaType) {
    try {
      const stream = await downloadContentFromMessage(mediaNode, mediaType);
      const chunks = [];
      let total = 0;
      for await (const chunk of stream) {
        total += chunk.length;
        if (total > 12 * 1024 * 1024) {
          throw new Error('Status media exceeds the 12 MB archive limit.');
        }
        chunks.push(chunk);
      }
      if (total) {
        entry.type = mediaType;
        entry.buffer = Buffer.concat(chunks, total);
      }
    } catch (err) {
      console.warn('[STATUS] Session ' + index + ': could not cache status media:', err?.message || err);
    }
  }

  sessionState.recentStatuses.set(id, entry);
  pruneCache(sessionState.recentStatuses, 24 * 60 * 60 * 1000, 200);

  // Keep the status only in the bounded in-memory cache. Do not forward it
  // unless WhatsApp later reports that the poster deleted it.
  console.log('[STATUS] Session ' + index + ': status cached privately; awaiting deletion event.');
}

async function handleDeletedStatusKey(conn, key, sessionState, ownerJid, index) {
  const id = key?.id;
  const remoteJid = key?.remoteJid;
  if (!id || remoteJid !== 'status@broadcast') return false;

  const deletedStatus = sessionState.recentStatuses.get(id);
  if (!deletedStatus) {
    console.log('[STATUS] Session ' + index + ': deletion event received for uncached status ' + id + '.');
    return false;
  }

  try {
    await forwardDeletedStatusToOwner(conn, deletedStatus, ownerJid, id, index);
  } catch (err) {
    console.error('[STATUS] Session ' + index + ': deleted status forwarding failed:', err?.stack || err);
  } finally {
    sessionState.recentStatuses.delete(id);
  }
  return true;
}

async function forwardDeletedStatusToOwner(conn, status, ownerJid, statusId, index) {
  const sender = String(status.senderJid || 'Unknown sender').split('@')[0];
  const header = '🗑️ *Deleted WhatsApp status recovered*\n' +
    '👤 *Posted by:* ' + sender + '\n' +
    '🆔 *Status ID:* ' + statusId;

  if (status.buffer && status.type) {
    await conn.sendMessage(ownerJid, {
      [status.type]: status.buffer,
      caption: header + (status.caption ? '\n\n' + status.caption : '')
    });
  } else {
    await conn.sendMessage(ownerJid, {
      text: header + (status.text ? '\n\n' + status.text : '\n\n_(Status media could not be cached.)_')
    });
  }
  console.log('[STATUS] Session ' + index + ': deleted status forwarded to owner DM.');
}

async function forwardViewOnceToOwner(conn, rawMsg, ownerJid, index) {
  const rawContent = rawMsg.message || {};
  const normalized = normalizeMessageContent(rawContent) || rawContent;
  const candidates = [rawContent, normalized];
  let extracted = { content: {}, isViewOnce: false };

  for (const candidate of candidates) {
    const result = extractViewOnce(candidate);
    if (result.isViewOnce) {
      extracted = result;
      break;
    }
  }
  if (!extracted.isViewOnce) return false;

  const content = extracted.content;
  const mediaType = content.imageMessage ? 'image' :
    content.videoMessage ? 'video' : null;
  const media = mediaType ? content[mediaType + 'Message'] : null;
  if (!media) {
    console.warn('[VIEW-ONCE] Session ' + index + ': detected an unsupported view-once payload.');
    return false;
  }

  const stream = await downloadContentFromMessage(media, mediaType);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > 12 * 1024 * 1024) {
      throw new Error('View-once media exceeds the 12 MB recovery limit.');
    }
    chunks.push(chunk);
  }
  if (!total) throw new Error('View-once media download was empty.');

  const remoteJid = rawMsg.key.remoteJid || '';
  const senderJid = rawMsg.key.participant || rawMsg.key.participantPn || remoteJid;
  const sender = String(senderJid).split('@')[0].split(':')[0];
  const source = remoteJid.endsWith('@g.us') ? 'Group: ' + remoteJid.split('@')[0] : 'Private chat';

  await conn.sendMessage(ownerJid, {
    [mediaType]: Buffer.concat(chunks, total),
    caption: '👁️ *Automatic view-once recovery*\n' +
      '📩 *Sender:* ' + (sender ? '+' + sender : 'Unknown') + '\n' +
      '💬 *Source:* ' + source + '\n' +
      '_Forwarded automatically to your Sierra MD owner DM._'
  });
  console.log('[VIEW-ONCE] Session ' + index + ': forwarded ' + mediaType + ' from ' + sender + ' to owner DM.');
  return true;
}

async function connectSession(index) {
  if (connectingSessions.has(index)) return;
  connectingSessions.add(index);
  try {
  const sessionId = sessionIds[index];
  const ownerNumber = ownerNumbers[index];
  const ownerJid = ownerNumber.replace(/[^0-9]/g, '') + '@s.whatsapp.net';
  const authRoot = process.env.AUTH_DIR || path.join(process.cwd(), 'temp', 'auth');
  const sessionPath = path.join(authRoot, 'session_' + index);
  const statusAllowlistPath = path.join(authRoot, 'status-allowlist-session_' + index + '.json');

  // msgStore lets Baileys re-decrypt messages on retry — fixes 'waiting for this message'
  const msgStore = new Map();

  const sessionState = {
    processedMessages: new Set(),
    processedUpdates: new Set(),
    recentMessages: new Map(),
    recentMedia: new Map(),
    recoveredViewOnce: new Set(),
    processingViewOnce: new Set(),
    recentStatuses: new Map(),
    approvedStatusSenders: new Set(),
    statusAllowlistPath: null,
    STATUS_ARCHIVE: { enabled: true },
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

  sessionState.statusAllowlistPath = statusAllowlistPath;
  try {
    const savedSenders = JSON.parse(await fs.readFile(statusAllowlistPath, 'utf-8'));
    if (Array.isArray(savedSenders)) {
      for (const value of savedSenders) {
        const number = String(value).replace(/\D/g, '');
        if (number.length >= 7 && number.length <= 15) sessionState.approvedStatusSenders.add(number);
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[STATUS] Session ' + index + ': could not load approved contacts:', err.message || err);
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

  // Temporary, metadata-only diagnostics for individual contact status stanzas.
  // The pinned Baileys fork handles CB:status internally but does not emit
  // ordinary contact statuses as messages.upsert. Never log stanza content.
  if (conn.ws && typeof conn.ws.on === 'function') {
    conn.ws.on('CB:status', (node) => {
      const childTags = Array.isArray(node?.content)
        ? node.content.map(child => child?.tag).filter(Boolean)
        : [];
      console.log('[STATUS-RAW] Session ' + index + ': CB:status received; from=' +
        String(node?.attrs?.from || 'unknown') + '; id=' +
        String(node?.attrs?.id || 'none') + '; childTags=' +
        (childTags.join(',') || 'none') + '.');
    });
  } else {
    console.warn('[STATUS-RAW] Session ' + index + ': raw websocket event diagnostics unavailable.');
  }

  conn.ev.on('creds.update', saveCreds);

  conn.ev.on('connection.update', async (u) => {
    if (u.connection === 'open') {
      const pendingReconnect = reconnectTimers.get(index);
      if (pendingReconnect) {
        clearTimeout(pendingReconnect);
        reconnectTimers.delete(index);
      }
      if (!sessionState.isConnected) {
        console.log(`Session ${index} (${ownerNumber}) connected`);
        sessionState.isConnected = true;
      }
    }
    if (u.connection === 'close') {
      sessionState.isConnected = false;
      const disconnectError = u.lastDisconnect?.error;
      const disconnectCode = disconnectError?.output?.statusCode ??
        disconnectError?.data?.attrs?.code ?? 'unknown';
      console.warn('[SESSION ' + index + '] Connection closed; code=' + disconnectCode +
        '; reason=' + (disconnectError?.message || 'not supplied by WhatsApp'));
      if (disconnectCode === 440) {
        console.error('[SESSION ' + index + '] WhatsApp reports a competing connection. Ensure only one Heroku dyno/process uses this SESSION_IDS value.');
        scheduleReconnect(index, 30000);
      } else if (disconnectCode !== DisconnectReason.loggedOut) {
        scheduleReconnect(index);
      } else {
        console.error('[SESSION ' + index + '] Logged out. Re-link this WhatsApp session before restarting.');
      }
    }
  });
  
  conn.ev.on('messages.upsert', async (mek) => {
    // Status updates may arrive in notify or append batches.
    for (const incoming of mek.messages || []) {
      if (incoming.key?.id && incoming.message) {
        msgStore.set(incoming.key.id, incoming.message);
        while (msgStore.size > 1000) msgStore.delete(msgStore.keys().next().value);
        setTimeout(() => msgStore.delete(incoming.key.id), 300000);
      }

      if (incoming.key?.remoteJid === 'status@broadcast' && !incoming.key?.fromMe) {
        // Cache only statuses delivered to this account. Do not send a read receipt:
        // this keeps status views private from the poster where WhatsApp permits it.
        try {
          await cacheStatusForRecovery(conn, incoming, sessionState, ownerJid, index);
          // cacheStatusForRecovery logs only after an approved status is actually cached.
        } catch (err) {
          console.error('[STATUS] Session ' + index + ': cache failed:', err?.message || err);
        }
      }
    }

    if (!['notify', 'append'].includes(mek.type)) return;

    for (const rawMsg of mek.messages || []) {
      if (!rawMsg?.message || !rawMsg.key?.remoteJid ||
          rawMsg.key.remoteJid === 'status@broadcast') continue;

      const msgId = rawMsg.key.id;
      if (!msgId) continue;

      const from = rawMsg.key.remoteJid;
      const isGroup = from.endsWith('@g.us');
      const isFromMe = Boolean(rawMsg.key.fromMe);

      // Avoid replaying old history as commands or forwarding old view-once media.
      const timestamp = Number(rawMsg.messageTimestamp || 0);
      if (mek.type === 'append' && timestamp &&
          (Date.now() / 1000 - timestamp) > 300) continue;

      // Automatically forward supported incoming view-once photos/videos to the owner DM.
      if (!isFromMe && !sessionState.recoveredViewOnce.has(msgId)) {
        const rawViewOnce = extractViewOnce(rawMsg.message);
        const normalizedForDetection = normalizeMessageContent(rawMsg.message) || rawMsg.message;
        const normalizedViewOnce = extractViewOnce(normalizedForDetection);
        const isViewOnce = rawViewOnce.isViewOnce || normalizedViewOnce.isViewOnce;
        if (isViewOnce && !sessionState.processingViewOnce.has(msgId)) {
          sessionState.processingViewOnce.add(msgId);
          try {
            const recovered = await forwardViewOnceToOwner(conn, rawMsg, ownerJid, index);
            if (recovered) {
              sessionState.recoveredViewOnce.add(msgId);
              while (sessionState.recoveredViewOnce.size > 500) {
                sessionState.recoveredViewOnce.delete(sessionState.recoveredViewOnce.values().next().value);
              }
            }
          } catch (err) {
            console.error('[VIEW-ONCE] Session ' + index + ': recovery failed:', err?.message || err);
            await conn.sendMessage(ownerJid, {
              text: '⚠️ Sierra MD detected view-once media but could not recover it: ' +
                (err?.message || 'unknown error')
            }).catch(() => {});
          } finally {
            sessionState.processingViewOnce.delete(msgId);
          }
        }
      }

      // Some Baileys sessions first emit a placeholder and later emit the decrypted
      // message with the same ID. Run view-once detection before this duplicate guard.
      if (sessionState.processedMessages.has(msgId)) continue;

      const normalized = normalizeMessageContent(rawMsg.message) || rawMsg.message;
      const msg = { ...rawMsg, message: normalized };

      sessionState.processedMessages.add(msgId);
      setTimeout(() => sessionState.processedMessages.delete(msgId), 120000);

      if (isFromMe) sessionState.lastOwnerActivity = Date.now();

      const body =
        normalized.conversation ||
        normalized.extendedTextMessage?.text ||
        normalized.imageMessage?.caption ||
        normalized.videoMessage?.caption ||
        normalized.documentMessage?.caption ||
        normalized.buttonsResponseMessage?.selectedButtonId ||
        normalized.listResponseMessage?.singleSelectReply?.selectedRowId ||
        normalized.templateButtonReplyMessage?.selectedId ||
        interactiveReplyId(normalized) ||
        '';
      const text = String(body).trim();

      if (!isGroup && !isFromMe) {
        const messageTypes = Object.keys(normalized).filter(key => normalized[key] != null);
        console.log('[INBOUND] Session ' + index + ': private message received; remoteJid=' +
          String(from) + '; remoteJidAlt=' + String(rawMsg.key.remoteJidAlt || 'none') +
          '; participantPn=' + String(rawMsg.key.participantPn || 'none') +
          '; keyFields=' + Object.keys(rawMsg.key || {}).join(',') +
          '; messageTypes=' + messageTypes.join(',') +
          '; textPresent=' + Boolean(text));
      }

      if (!isGroup) {
        sessionState.recentMessages.set(msgId, { from, content: text, ts: Date.now() });
        pruneCache(sessionState.recentMessages, 5 * 60 * 1000, 500);
        pruneCache(sessionState.recentMedia, 5 * 60 * 1000, 10);

        if (sessionState.ANTI.antidelete.enabled &&
            (normalized.imageMessage || normalized.videoMessage)) {
          const type = normalized.imageMessage ? 'image' : 'video';
          const node = normalized.imageMessage || normalized.videoMessage;
          try {
            const stream = await downloadContentFromMessage(node, type);
            const chunks = [];
            let total = 0;
            for await (const chunk of stream) {
              total += chunk.length;
              if (total > 8 * 1024 * 1024) throw new Error('Media exceeds the 8 MB anti-delete cache limit.');
              chunks.push(chunk);
            }
            const buffer = Buffer.concat(chunks, total);
            sessionState.recentMedia.set(msgId, { type, buffer, caption: node.caption || '', ts: Date.now() });
            pruneCache(sessionState.recentMedia, 5 * 60 * 1000, 10);
          } catch (err) {
            console.error('[ANTI-DELETE] Session ' + index + ': media cache failed:', err?.message || err);
          }
        }
      }

      const prefix = config.prefix.toLowerCase();
      const normalizedText = text.toLowerCase();
      const prefixedName = normalizedText.startsWith(prefix)
        ? normalizedText.slice(prefix.length).trim().split(/\s+/)[0]
        : '';
      const isEnabledCommand = ENABLED_COMMANDS.has(prefixedName);

      // Every incoming private customer message belongs to AYOTD.
      // Only the commands in ENABLED_COMMANDS go to the Sierra dispatcher below.
      if (!isFromMe && !isGroup && text && !isEnabledCommand) {
        console.log('[AYOTD] Session ' + index + ': inbound private message received; messageType=' +
          Object.keys(normalized).find(key => normalized[key] != null) + '; text=' + Boolean(text));
        try {
          await handleIncomingMessage(conn, msg);
        } catch (err) {
          console.error('[AYOTD] Session ' + index + ': message processing failed:', err?.stack || err);
          await conn.sendMessage(from, {
            text: 'Sorry, AYOTD could not process that message right now. Please try again shortly.'
          }, { quoted: msg }).catch(() => {});
        }
        continue;
      }

      if (!normalizedText.startsWith(prefix)) continue;

      const args = text.slice(prefix.length).trim().split(/\s+/);
      const cmdName = (args.shift() || '').toLowerCase();
      if (!cmdName) continue;

      const replyFn = (txt) => sms(conn, from, txt, msg).catch(err => {
        console.error('[COMMAND] Session ' + index + ': reply failed:', err?.message || err);
      });

      if (!ENABLED_COMMANDS.has(cmdName)) continue;
      const matchedCmd = commandMap.get(cmdName);

      if (!matchedCmd) {
        console.log('[COMMAND] Session ' + index + ': no command matched "' + cmdName + '"');
        continue;
      }

      const senderJid = isGroup ? (msg.key.participant || '') : from;
      const ownerDigits = ownerNumber.replace(/[^0-9]/g, '');
      // Customers can arrive as @lid ids, so compare the real phone number as well.
      const senderDigits = (senderPhone(msg) || senderJid.split('@')[0].split(':')[0]).replace(/\D/g, '');
      const isOwner = isFromMe || senderJid === ownerJid || senderDigits === ownerDigits ||
        ownerNumbers.some((number) => number.replace(/\D/g, '') === senderDigits);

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

  // Baileys emits explicit message revocations through messages.delete.
  // Keep messages.update support too, for versions that represent revocation there.
  conn.ev.on('messages.delete', async (event) => {
    const keys = Array.isArray(event?.keys) ? event.keys : [];
    for (const key of keys) {
      await handleDeletedStatusKey(conn, key, sessionState, ownerJid, index);
    }
  });

  // Anti-delete / anti-edit handler
  conn.ev.on('messages.update', async (updates) => {
    for (const u of updates) {
      const id = u.key?.id;
      const from = u.key?.remoteJid;
      if (!id || !from) continue;

      if (from === 'status@broadcast' && u.update?.message === null) {
        await handleDeletedStatusKey(conn, u.key, sessionState, ownerJid, index);
        continue;
      }

      if (from.endsWith('@g.us')) continue;

      const tag = `${id}:${u.update?.message === null ? 'del' : 'edit'}`;
      if (sessionState.processedUpdates.has(tag)) continue;
      sessionState.processedUpdates.add(tag);
      setTimeout(() => sessionState.processedUpdates.delete(tag), 120000);

      const cached = sessionState.recentMessages.get(id);
      const cachedMedia = sessionState.recentMedia.get(id);
      if (!cached && !cachedMedia) continue;

      if (sessionState.ANTI.antidelete.enabled && u.update?.message === null) {
        if (cachedMedia) {
          await conn.sendMessage(ownerJid, {
            [cachedMedia.type]: cachedMedia.buffer,
            caption: `🗑️ *Deleted media recovered*\n📩 *From:* +${from.split('@')[0]}${cachedMedia.caption ? `\n\n${cachedMedia.caption}` : ''}`
          }).catch(() => {});
          sessionState.recentMedia.delete(id);
        } else if (cached) {
          await conn.sendMessage(ownerJid, { text: `🗑️ *Deleted message recovered*\n📩 *From:* +${from.split('@')[0]}\n\n${cached.content || '(non-text message)'}` }).catch(() => {});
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
          await conn.sendMessage(ownerJid, {
            text: `✏️ *Message edited*\n📩 *From:* +${from.split('@')[0]}\n\n*Before:* ${oldText || '(empty)'}\n*After:* ${newText}`
          }).catch(() => {});
          cached.content = newText;
        }
      }
    }
  });

  sessions.set(index, { conn, ownerNumber, sessionState });
  return conn;
  } finally {
    connectingSessions.delete(index);
  }
}

async function startAllSessions() {
  await Promise.all(sessionIds.map((_, i) => connectSession(i).catch(err => {
    console.error('[SESSION ' + i + '] Initial connection failed:', err?.stack || err);
    scheduleReconnect(i);
  })));
  console.log('Session startup attempted.');
}

setTimeout(startAllSessions, 4000);

const server = http.createServer((req, res) => {
  const connectedSessions = Array.from(sessions.values())
    .filter(session => session.sessionState?.isConnected).length;

  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      status: connectedSessions > 0 ? 'ok' : 'degraded',
      service: 'Sierra MD',
      uptime: Math.floor(process.uptime()),
      connectedSessions,
      configuredSessions: sessionIds.length
    }));
  }

  if (req.url === '/ready') {
    const ready = connectedSessions > 0;
    res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ready,
      connectedSessions,
      configuredSessions: sessionIds.length
    }));
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Sierra MD is running 🚀');
});

server.listen(Number(process.env.PORT) || 10000, '0.0.0.0', () => {
  console.log('HTTP health server listening on port ' + server.address().port);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[PROCESS] ' + signal + ' received; closing WhatsApp sessions...');
  for (const timer of reconnectTimers.values()) clearTimeout(timer);
  reconnectTimers.clear();
  await Promise.allSettled(Array.from(sessions.values()).map(({ conn }) => conn?.end?.(new Error('Process shutdown'))));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', error => console.error('[UNHANDLED REJECTION]', error));
process.on('uncaughtException', error => {
  console.error('[UNCAUGHT EXCEPTION]', error);
  shutdown('uncaughtException');
});