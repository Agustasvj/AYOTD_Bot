const { cmd } = require('../command');

// ===== GLOBAL STATE (default OFF) =====
if (!global.GREETING) {
  global.GREETING = {
    enabled: false,
    scope: 'both' // dm | group | both
  };
}

function setScope(value) {
  const v = String(value || '').toLowerCase();
  return v === 'dm' || v === 'group' ? v : 'both';
}

// ===== MENU =====
cmd({
  pattern: 'greeting',
  alias: ['greet'],
  desc: 'Greeting controls',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { reply }) => {
  const g = global.GREETING;
  await reply(
    `Greeting Status\n\n` +
    `Status: ${g.enabled ? 'ON' : 'OFF'}\n` +
    `Scope: ${g.scope}\n\n` +
    `Commands:\n` +
    `.greeting on|off\n` +
    `.greeting scope dm|group|both`
  );
});

// ===== ON / OFF =====
cmd({
  pattern: 'greeting',
  desc: 'Toggle greeting',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  const state = (args[0] || '').toLowerCase();

  if (!['on', 'off'].includes(state)) return;

  global.GREETING.enabled = state === 'on';
  await reply(`Greeting ${state.toUpperCase()}`);
});

// ===== SCOPE =====
cmd({
  pattern: 'greetingscope',
  alias: ['gscope'],
  desc: 'Set greeting scope',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  const scope = setScope(args[0]);
  global.GREETING.scope = scope;
  await reply(`Greeting scope set to ${scope}`);
});
