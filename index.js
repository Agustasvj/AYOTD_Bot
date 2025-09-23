const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} = require('@whiskeysockets/baileys');
const fs = require('fs');
const path = require('path');
const http = require('http');
const P = require('pino');
const { readEnv } = require('./lib/database');
const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');

global.startTime = Date.now();

// In-memory cache for recent messages (by message ID)
const recentMessages = new Map(); // key.id -> { from, sender, content, ts }

// Load plugins
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');

if (!config.SESSION_ID) throw new Error('Please set your SESSION_ID in Heroku config vars.');
if (!config.OWNER_NUMBER) console.warn('WARNING: OWNER_NUMBER not set. Owner commands will fail.');
else console.log(`[Setup] OWNER_NUMBER: ${config.OWNER_NUMBER}`);

const sessionPath = './temp/auth';
if (!fs.existsSync(sessionPath)) {
  fs.mkdirSync(sessionPath, { recursive: true });
}

// Read and decode SESSION_ID
let sessionData;
try {
  const sessionDataJson = Buffer.from(config.SESSION_ID, 'base64').toString('utf-8');
  sessionData = JSON.parse(sessionDataJson);
  fs.writeFileSync(`${sessionPath}/creds.json`, JSON.stringify(sessionData, null, 2));
} catch (e) {
  console.error(`[Session Error] Failed to decode SESSION_ID: ${e.message}`);
  throw new Error('Invalid SESSION_ID format. Ensure it’s valid base64-encoded JSON.');
}

async function connectToWA() {
  const envConfig = await readEnv();
  const prefix = envConfig.PREFIX;
  const alwaysOnline = envConfig.ALWAYS_ONLINE;
  const autoLikeStatus = envConfig.AUTO_LIKE_STATUS;

  console.log(`[Setup] ALWAYS_ONLINE: ${alwaysOnline}`);
  console.log(`[Setup] AUTO_LIKE_STATUS: ${autoLikeStatus}`);

  console.log('Connecting MBUVI MD...');
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  const conn = makeWASocket({
    logger: P({ level: 'silent' }),
    printQRInTerminal: true,
    browser: Browsers.macOS('Chrome'),
    syncFullHistory: true,
    auth: state,
    version,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 30000,
  });

  conn.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    console.log(`Connection status: ${connection}`);

    if (connection === 'close') {
      console.log('Connection closed! Reconnecting...');
      if (lastDisconnect.error?.output.statusCode !== DisconnectReason.loggedOut) {
        connectToWA();
      }
    } else if (connection === 'open') {
      console.log('📡 Connected to WhatsApp!');

      // Send welcome message to owner
      if (config.OWNER_NUMBER) {
        const ownerJid = `${config.OWNER_NUMBER}@s.whatsapp.net`;
        const welcomeMessage = `
╔═══════════════════◇
║『 MBUVI MD CONNECTED』
║ ✨MBUVI-MD🔷
║ ✨Mbuvi Tech🔷
╚══════════════════╝
________________________
╔═════════════════════◇
║『 MBUVI MD ONLINE 』
║ ❍ Botname - MBUVI MD
║ ❍ Prefix  - ${prefix}
╚═══════════════════╝
 𒂀 MBUVI MD`;
        try {
          await conn.sendMessage(ownerJid, { text: welcomeMessage }, { timeout: 60000 });
        } catch (e) {
          console.error(`[Welcome Error] Failed: ${e.message}`);
        }
      }

      if (alwaysOnline) {
        setInterval(async () => {
          try {
            if (conn.user && conn.ws && conn.ws.readyState === 1) {
              await conn.sendPresenceUpdate('available');
            }
          } catch (e) {
            console.error(`[Always Online Error] ${e.message}`);
          }
        }, 10000);
      }
    }
  });

  conn.ev.on('creds.update', saveCreds);

  // Capture normal messages into cache for anti-delete/edit
  conn.ev.on('messages.upsert', async (mek) => {
    const msg = mek.messages[0];

    // Status auto-read and auto-like
    if (msg.key && msg.key.remoteJid === 'status@broadcast') {
      try {
        await conn.readMessages([msg.key]);

        if (autoLikeStatus && msg.key.participant) {
          const likeEmoji = process.env.AUTO_STATUS_LIKE_EMOJI || '❤️';
          try {
            await conn.sendMessage(
              'status@broadcast',
              {
                react: {
                  text: likeEmoji,
                  key: msg.key
                }
              },
              {
                statusJidList: [msg.key.participant, conn.user.id ? conn.user.id.split(':')[0] + '@s.whatsapp.net' : '']
              }
            );
          } catch (e) {
            // Silent failure
          }
        }
      } catch (e) {
        // Silent failure
      }
      return;
    }

    if (!msg.message || msg.key.remoteJid === 'status@broadcast') return;

    // Cache message content (plain text only for light footprint)
    const keyId = msg.key.id;
    if (keyId) {
      const body = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
      recentMessages.set(keyId, {
        from: msg.key.remoteJid,
        sender: msg.key.fromMe ? conn.user.id : msg.key.participant || msg.key.remoteJid,
        content: body,
        ts: Date.now(),
        isGroup: (msg.key.remoteJid || '').endsWith('@g.us')
      });
      // Keep cache small
      if (recentMessages.size > 500) {
        const firstKey = recentMessages.keys().next().value;
        recentMessages.delete(firstKey);
      }
    }

    const m = msg;
    const from = msg.key.remoteJid;
    const sender = msg.key.fromMe ? conn.user.id : msg.key.participant || msg.key.remoteJid;
    const senderNumber = sender.split('@')[0].split(':')[0];
    const botNumber = conn.user.id.split(':')[0];
    const botNumber2 = conn.user.id;
    const pushname = msg.pushName || 'unknown';
    const body = msg.message.conversation || msg.message.extendedTextMessage?.text || '';
    const args = body.trim().split(/ +/).slice(1);
    const command = body.slice(prefix.length).trim().split(/ +/).shift().toLowerCase();
    const isCmd = body.startsWith(prefix);
    const q = args.join(' ');

    const reply = async (text) => {
      try {
        await sms(conn, from, text, msg, { timeout: 60000 });
      } catch (e) {
        console.error(`[Reply Error] Failed: ${e.message}`);
      }
    };

    if (!isCmd) return;

    const matchedCmd = commands.find(cmd => cmd.pattern === command || (cmd.alias && cmd.alias.includes(command)));
    if (!matchedCmd) return;

    const isOwner = senderNumber === config.OWNER_NUMBER || senderNumber === botNumber;
    if (matchedCmd.category === 'owner' && !isOwner) {
      await reply('⚠️ This command is restricted to the bot owner only.');
      return;
    }

    try {
      await matchedCmd.function(conn, msg, m, {
        from, quoted: msg, body, isCmd, command, args, q, sender,
        senderNumber, botNumber2, botNumber, pushname, isOwner, reply
      });
    } catch (e) {
      console.error(`[Command Error] ${command}: ${e.message}`);
      await reply(`❌ Error: ${e.message}`);
    }
  });

  // Anti-delete: message deleted updates
  conn.ev.on('messages.update', (updates) => {
    for (const update of updates) {
      if (!update || !update.key || !update.key.id) continue;
      const cached = recentMessages.get(update.key.id);
      if (!cached) continue;

      const isGroup = cached.isGroup;
      const debugAnti = process.env.DEBUG_ANTI === 'true';
      if (debugAnti) {
        try { console.log('[ANTI DEBUG] messages.update raw:', JSON.stringify(update)); } catch {}
      }

      // Detect deletion (message becomes null)
      if (update.update && update.update.message === null) {
        const scope = global.ANTI?.antidelete?.scope || 'both';
        const enabled = !!global.ANTI?.antidelete?.enabled;
        if (enabled && !((scope === 'dm' && isGroup) || (scope === 'group' && !isGroup))) {
          const to = cached.from;
          const senderNum = (cached.sender || '').split('@')[0].split(':')[0];
          const text = `Recovered a deleted message\nFrom: ${senderNum}\nContent: ${cached.content || '(non-text or empty)'}`;
          conn.sendMessage(to, { text }).catch(() => {});
        }
      }

      // Detect edit (broader search for new text)
      const containers = [
        update.message,
        update.update && update.update.message,
        update.message && update.message.message,
        update.message && update.message.editedMessage && update.message.editedMessage.message,
        update.update && update.update.message && update.update.message.editedMessage && update.update.message.editedMessage.message
      ].filter(Boolean);

      let newBody = '';
      for (const c of containers) {
        const candidate = c.conversation || (c.extendedTextMessage && c.extendedTextMessage.text) || '';
        if (candidate && typeof candidate === 'string') {
          newBody = candidate;
          break;
        }
      }

      if (debugAnti) {
        console.log('[ANTI DEBUG] cached before:', cached.content, '| newBody:', newBody);
      }

      if (newBody && newBody !== cached.content) {
        const scope = global.ANTI?.antiedit?.scope || 'both';
        const enabled = !!global.ANTI?.antiedit?.enabled;
        if (enabled && !((scope === 'dm' && isGroup) || (scope === 'group' && !isGroup))) {
          const to = cached.from;
          const senderNum = (cached.sender || '').split('@')[0].split(':')[0];
          const text = `Edited message detected\nFrom: ${senderNum}\nBefore: ${cached.content || '(empty)'}\nAfter: ${newBody}`;
          conn.sendMessage(to, { text }).catch(() => {});
          cached.content = newBody; // update cache
        }
      }
    }
  });
}

setTimeout(() => connectToWA(), 4000);

// Minimal HTTP health server for Render Web Service
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('MBUVI MD running');
});

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => {
  console.log(`HTTP server listening on ${PORT}`);
});