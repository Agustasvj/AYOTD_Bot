const ENABLE_IN_DMS = true;
const ENABLE_IN_GROUPS = false;
const COOLDOWN_MINUTES = 10;

const triggers = ['hi', 'hello', 'hey', 'yooh', 'wassup', 'semaje'];
const cooldown = new Map();

function timeOfDay() {
  const h = new Date().getHours();
  if (h < 12) return 'morning';
  if (h < 18) return 'afternoon';
  return 'night';
}

const replies = {
  hi: {
    morning: n => `Morning ${n} 👋🌅\n¡Buenos días!`,
    afternoon: n => `Hey ${n} 😄\n¡Buenas tardes!`,
    night: n => `Yo ${n} 🌙\nBuenas noches`
  },
  hello: {
    morning: n => `Hello ${n} ☀️`,
    afternoon: n => `Hello ${n} 😎`,
    night: n => `Hello ${n} 🌙`
  },
  hey: {
    morning: n => `Hey ${n} 👋`,
    afternoon: n => `Hey ${n} 😁`,
    night: n => `Hey ${n} 🌙`
  },
  yooh: {
    morning: n => `Yooh ${n} 😄`,
    afternoon: n => `Yooh ${n} 🔥`,
    night: n => `Yooh ${n} 🌙`
  },
  wassup: {
    morning: n => `Wassup ${n} ☀️`,
    afternoon: n => `Wassup ${n} 😎`,
    night: n => `Wassup ${n} 🌙`
  },
  semaje: {
    morning: n => `Semaje ${n} ☀️`,
    afternoon: n => `Semaje ${n} 😄`,
    night: n => `Semaje ${n} 🌙`
  }
};

module.exports = async (conn, msg) => {
  if (!msg.message) return false;
  if (msg.key.fromMe) return false;

  const from = msg.key.remoteJid;
  const isGroup = from.endsWith('@g.us');
  if (isGroup && !ENABLE_IN_GROUPS) return false;
  if (!isGroup && !ENABLE_IN_DMS) return false;

  const text =
    msg.message.conversation ||
    msg.message.extendedTextMessage?.text ||
    '';

  const body = text.toLowerCase().trim();
  if (!triggers.includes(body)) return false;

  const sender = msg.key.participant || msg.key.remoteJid;
  const senderId = sender.split('@')[0];
  const now = Date.now();

  if (cooldown.has(senderId) && now - cooldown.get(senderId) < COOLDOWN_MINUTES * 60000) {
    return true; // already handled
  }

  cooldown.set(senderId, now);

  const name = msg.pushName || 'there';
  const reply = replies[body][timeOfDay()](name);

  await conn.sendMessage(from, {
    text: reply,
    mentions: [sender]
  });

  return true; // 🔥 IMPORTANT
};
