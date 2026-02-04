const { cmd } = require('../command');

// Global Away State (like Anti)
if (!global.AWAY) {
  global.AWAY = {
    enabled: false,
    scope: 'both', // dm | group | both
    message: `Hey 👋
I’m offline right now — leave your message y te respondo pronto 😊`
  };
}

function parseScope(v) {
  const s = String(v || '').toLowerCase();
  return ['dm', 'group', 'both'].includes(s) ? s : 'both';
}

cmd({
  pattern: 'away',
  desc: 'Toggle away / offline auto-reply',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {

  // .away off
  if (args[0] === 'off') {
    global.AWAY.enabled = false;
    return reply('❌ Away mode disabled');
  }

  // .away on [dm|group|both]
  if (args[0] === 'on') {
    global.AWAY.enabled = true;
    global.AWAY.scope = parseScope(args[1] || 'both');
    return reply(`✅ Away mode enabled (scope: ${global.AWAY.scope})`);
  }

  // status / help
  reply(
    `Away Mode 📴\n\n` +
    `Status: ${global.AWAY.enabled ? 'ON' : 'OFF'}\n` +
    `Scope: ${global.AWAY.scope}\n\n` +
    `Usage:\n` +
    `.away on dm|group|both\n` +
    `.away off`
  );
});
