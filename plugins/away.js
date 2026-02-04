const { cmd } = require('../command');

if (!global.AWAY) {
  global.AWAY = {
    scope: 'both', // dm | group | both
    message: `Hey 👋
I’m offline right now — leave your message y te respondo pronto 😊`
  };
}

function parseScope(v) {
  return ['dm', 'group', 'both'].includes(v) ? v : 'both';
}

cmd({
  pattern: 'away',
  desc: 'Show away mode status (auto-managed)',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {

  if (args[0] === 'scope') {
    global.AWAY.scope = parseScope(args[1]);
    return reply(`✅ Away scope set to: ${global.AWAY.scope}`);
  }

  reply(
    `Away Mode 🧠📴 (AUTO)\n\n` +
    `• Enabled: automatically\n` +
    `• Scope: ${global.AWAY.scope}\n\n` +
    `Commands:\n.away scope dm|group|both`
  );
});
