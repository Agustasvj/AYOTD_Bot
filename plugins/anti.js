const { cmd } = require('../command');

// ===== GLOBAL STATE =====
if (!global.ANTI) {
  global.ANTI = {
    antidelete: { enabled: false, scope: 'both' }, // dm | group | both
    antiedit: { enabled: false, scope: 'both' }
  };
}

function parseScope(value) {
  const v = String(value || '').toLowerCase();
  return ['dm', 'group', 'both'].includes(v) ? v : 'both';
}

// ===== MENU =====
cmd({
  pattern: 'anti',
  desc: 'Anti-delete/edit status & menu',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { reply }) => {
  const d = global.ANTI.antidelete;
  const e = global.ANTI.antiedit;

  await reply(
    `🛡️ Anti Controls\n\n` +
    `Anti-delete: ${d.enabled ? 'ON' : 'OFF'} (scope: ${d.scope})\n` +
    `Anti-edit: ${e.enabled ? 'ON' : 'OFF'} (scope: ${e.scope})\n\n` +
    `Commands:\n` +
    `.antidelete on|off [dm|group|both]\n` +
    `.antiedit on|off [dm|group|both]`
  );
});

// ===== ANTI DELETE =====
cmd({
  pattern: 'antidelete',
  alias: ['antid'],
  desc: 'Toggle anti-delete',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antidelete on|off [dm|group|both]');
  }

  const scope = parseScope(args[1] || 'both');
  global.ANTI.antidelete.enabled = state === 'on';
  global.ANTI.antidelete.scope = scope;

  await reply(`✅ Anti-delete ${state.toUpperCase()} (scope: ${scope})`);
});

// ===== ANTI EDIT =====
cmd({
  pattern: 'antiedit',
  alias: ['antie'],
  desc: 'Toggle anti-edit',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antiedit on|off [dm|group|both]');
  }

  const scope = parseScope(args[1] || 'both');
  global.ANTI.antiedit.enabled = state === 'on';
  global.ANTI.antiedit.scope = scope;

  await reply(`✅ Anti-edit ${state.toUpperCase()} (scope: ${scope})`);
});
