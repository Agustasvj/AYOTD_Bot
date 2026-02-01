const TRIGGERS = ['hi', 'hello', 'hey', 'yooh', 'wassup', 'semaje'];

module.exports = async (conn, msg) => {
  if (!msg.message) return false;
  if (msg.key.fromMe) return false;

  const cfg = global.RUNTIME.GREETING;
  if (!cfg?.enabled) return false;

  const from = msg.key.remoteJid;
  const isGroup = from.endsWith('@g.us');

  const allowed =
    (cfg.scope === 'dm' && !isGroup) ||
    (cfg.scope === 'group' && isGroup) ||
    cfg.scope === 'both';

  if (!allowed) return false;

  const text =
    msg.message.conversation ||
    msg.message.extendedTextMessage?.text ||
    '';

  const body = text.toLowerCase().trim();
  if (!TRIGGERS.includes(body)) return false;

  const name = msg.pushName || 'there';

  const hour = new Date().getHours();
  const timeGreeting =
    hour < 12 ? 'Buenos días' :
    hour < 18 ? 'Buenas tardes' :
    'Buenas noches';

  console.log('[GREETING] replying to', name);

  await conn.sendMessage(from, {
    text: `Hey ${name} 👋😄\n${timeGreeting}!`
  });

  return true;
};
