const { cmd } = require('../command');

// ===== GLOBAL STATE =====
if (!global.GREETING) {
  global.GREETING = {
    enabled: false,
    scope: 'both' // dm | group | both
  };
}

function parseScope(v) {
  const s = String(v || '').toLowerCase();
  return ['dm', 'group', 'both'].includes(s) ? s : 'both';
}

// ===== COMMAND =====
cmd({
  pattern: 'greeting',
  alias: ['greet'],
  desc: 'Toggle greeting',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {

  // .greeting off
  if (args[0] === 'off') {
    global.GREETING.enabled = false;
    return reply('❌ Greeting disabled');
  }

  // .greeting on dm|group|both
  if (args[0] === 'on') {
    const scope = parseScope(args[1]);
    global.GREETING.enabled = true;
    global.GREETING.scope = scope;
    return reply(`✅ Greeting enabled (scope: ${scope})`);
  }

  // help
  reply(
    `Greeting usage:\n\n` +
    `.greeting on dm\n` +
    `.greeting on group\n` +
    `.greeting on both\n` +
    `.greeting off\n\n` +
    `Current:\n` +
    `Status: ${global.GREETING.enabled ? 'ON' : 'OFF'}\n` +
    `Scope: ${global.GREETING.scope}`
  );
});
