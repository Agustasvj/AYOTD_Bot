const { cmd } = require('../command');

// Global Away config (auto-managed)
if (!global.AWAY) {
  global.AWAY = {
    scope: 'both', // dm | group | both
    message: `Hey 👋{name}
I’m offline right now — leave your message y te respondo pronto 😊`
  };
}

function parseScope(v) {
  const s = String(v || '').toLowerCase();
  return ['dm', 'group', 'both'].includes(s) ? s : 'both';
}

cmd({
  pattern: 'away',
  desc: 'Show / configure auto-away mode',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  if (args[0] === 'scope') {
    global.AWAY.scope = parseScope(args[1]);
    return reply(`✅ Away scope set to: ${global.AWAY.scope}`);
  }

  reply(
    `Away Mode 🧠📴 (AUTO)\n\n` +
    `• Enabled: automatically (based on inactivity)\n` +
    `• Scope: ${global.AWAY.scope}\n\n` +
    `Command:\n.away scope dm|group|both`
  );
});
