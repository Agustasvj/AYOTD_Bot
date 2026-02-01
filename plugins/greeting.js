// plugins/greeting.js

// ===== CONFIG =====
const ENABLE_IN_DMS = true;      // 👈 keep TRUE for testing with yourself
const ENABLE_IN_GROUPS = false; // 👈 change to true later if you want
const COOLDOWN_MINUTES = 10;    // rate-limit per user

// Greeting triggers
const greetingTriggers = ['hi', 'hello', 'hey', 'yooh', 'wassup', 'semaje'];

// Track last greeting per user
const greetingCooldown = new Map();

// Time-based greeting helper
function getTimeGreeting() {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 18) return 'afternoon';
  return 'night';
}

// Reply templates (English + Spanish mix)
const replies = {
  hi: {
    morning: name => `Morning ${name} 👋🌅\n¡Buenos días!`,
    afternoon: name => `Hey ${name} 😄\n¡Buenas tardes!`,
    night: name => `Yo ${name} 🌙✨\n¡Buenas noches!`
  },
  hello: {
    morning: name => `Hello ${name} 👋😊\n¡Buenos días!`,
    afternoon: name => `Hello ${name} 😎\n¿Qué tal tu día?`,
    night: name => `Hello ${name} 🌌\n¿Todo bien esta noche?`
  },
  hey: {
    morning: name => `Hey ${name} 👋\nReady for the day? ☀️`,
    afternoon: name => `Hey ${name} 😁\n¿Cómo vas?`,
    night: name => `Hey ${name} 🌙\nRelax time 😌`
  },
  yooh: {
    morning: name => `Yooh ${name} 😄☀️\nBuen día!`,
    afternoon: name => `Yooh ${name} 🔥\nTodo bien?`,
    night: name => `Yooh ${name} 🌙😎\nTranquilo o qué?`
  },
  wassup: {
    morning: name => `Wassup ${name} 👋☀️`,
    afternoon: name => `Wassup ${name} 😎🔥`,
    night: name => `Wassup ${name} 🌙✨`
  },
  semaje: {
    morning: name => `Semaje ${name} 😄☀️\nUko aje?`,
    afternoon: name => `Semaje ${name} 🔥😎`,
    night: name => `Semaje ${name} 🌙\nPoa?`
  }
};

module.exports = async (conn, msg) => {
  try {
    if (!msg.message) return;
    if (msg.key.fromMe) return;

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');

    // Respect DM / Group settings
    if (isGroup && !ENABLE_IN_GROUPS) return;
    if (!isGroup && !ENABLE_IN_DMS) return;

    const sender =
      msg.key.participant || msg.key.remoteJid;
    const senderId = sender.split('@')[0];
    const pushname = msg.pushName || 'there';

    const text =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      '';

    if (!text) return;

    const body = text.toLowerCase().trim();

    // Only trigger on exact greeting
    if (!greetingTriggers.includes(body)) return;

    // Rate limit check
    const now = Date.now();
    const lastTime = greetingCooldown.get(senderId);
    if (lastTime && now - lastTime < COOLDOWN_MINUTES * 60 * 1000) {
      return;
    }

    greetingCooldown.set(senderId, now);

    const timeOfDay = getTimeGreeting();
    const replyText =
      replies[body]?.[timeOfDay]?.(pushname);

    if (!replyText) return;

    await conn.sendMessage(from, {
      text: replyText,
      mentions: [sender]
    });

  } catch (e) {
    // greetings should NEVER crash the bot
  }
};
