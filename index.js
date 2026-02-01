const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers
} = require('@whiskeysockets/baileys');

const fs = require('fs');
const http = require('http');
const P = require('pino');

const { sms } = require('./lib/msg');
const config = require('./config');
const { commands } = require('./command');

global.startTime = Date.now();

// ===== DEDUPE =====
const processedMessages = new Map();

// ===== LOAD PLUGINS =====
require('./plugins/vv');
require('./plugins/alive');
require('./plugins/anti');
require('./plugins/greeting');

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
    version,
    syncFullHistory: false
  });

  conn.ev.on('creds.update', saveCreds);

  conn.ev.on('connection.update', (u) => {
    if (u.connection === 'open') {
      console.log('📡 Connected to WhatsApp!');
    }

    if (u.connection === 'close') {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      console.log('❌ Connection closed:', code);
      if (code !== DisconnectReason.loggedOut) {
        process.exit(1); // let host restart
      }
    }
  });

  // ===== MESSAGE HANDLER =====
  conn.ev.on('messages.upsert', async (mek) => {
    const msg = mek.messages[0];
    if (!msg || !msg.message) return;

    // ===== STATUS VIEW =====
    if (msg.key.remoteJid === 'status@broadcast') {
      try {
        await conn.readMessages([msg.key]);
      } catch {}
      return;
    }

    // ===== DEDUPE =====
    const dedupeKey = `${msg.key.remoteJid}:${msg.key.id}`;
    if (processedMessages.has(dedupeKey)) return;
    processedMessages.set(dedupeKey, Date.now());
    setTimeout(() => processedMessages.delete(dedupeKey), 120_000);

    const body =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');

    // ===== GREETING (ANTI-STYLE) =====
    const isFromBot = msg.key.fromMe;
    const ownerJid = config.OWNER_NUMBER
      ? `${config.OWNER_NUMBER}@s.whatsapp.net`
      : null;
    const isOwnerDM = ownerJid && from === ownerJid;

    if (
      global.GREETING?.enabled &&
      (!isFromBot || isOwnerDM)
    ) {
      const scope = global.GREETING.scope;
      const allowed =
        (scope === 'dm' && !isGroup) ||
        (scope === 'group' && isGroup) ||
        scope === 'both';

        const triggers = ['hi', 'hello', 'hey', 'yooh', 'wassup', 'semaje'];
        const text = body.toLowerCase().trim();
        
        const matchedTrigger = triggers.find(t => t === text);
        if (allowed && matchedTrigger) {
          const jid = msg.key.participant || msg.key.remoteJid;
          const name =
            msg.pushName ||
            conn.contacts?.[jid]?.name ||
            conn.contacts?.[jid]?.notify ||
            jid.split('@')[0];
        
          // Capitalise trigger nicely
          const prettyTrigger =
            matchedTrigger.charAt(0).toUpperCase() + matchedTrigger.slice(1);
        
          await conn.sendMessage(from, {
            text: `${prettyTrigger} ${name}😄`
          });
        
          return;
        }


    // ===== COMMANDS =====
    if (!body.startsWith('.')) return;

    const args = body.trim().split(/ +/).slice(1);
    const command = body.slice(1).trim().split(/ +/)[0].toLowerCase();

    const reply = async (text) =>
      sms(conn, from, text, msg).catch(() => {});

    const matchedCmd = commands.find(
      c => c.pattern === command || c.alias?.includes(command)
    );
    if (!matchedCmd) return;

    try {
      await matchedCmd.function(conn, msg, msg, {
        from,
        body,
        args,
        command,
        reply,
        isGroup
      });
    } catch (e) {
      reply(`❌ Error: ${e.message}`);
    }
  });
}

setTimeout(connectToWA, 4000);

// ===== HEALTH SERVER =====
http.createServer((_, res) => {
  res.end('Sierra MD running');
}).listen(process.env.PORT || 10000, '0.0.0.0');
