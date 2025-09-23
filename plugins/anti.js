const { cmd } = require('../command');

// In-memory global settings (default: disabled)
if (!global.ANTI) {
  global.ANTI = {
    antidelete: { enabled: false, scope: 'both' }, // dm | group | both
    antiedit: { enabled: false, scope: 'both' }
  };
}

function setScope(value) {
  const v = String(value || '').toLowerCase();
  return v === 'dm' || v === 'group' ? v : 'both';
}

cmd({
  pattern: 'anti',
  desc: 'Anti-delete/edit menu and status',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { from, reply }) => {
  const d = global.ANTI.antidelete;
  const e = global.ANTI.antiedit;
  const msg = `Anti Controls\n\nAnti-delete: ${d.enabled ? 'ON' : 'OFF'} (scope: ${d.scope})\nAnti-edit: ${e.enabled ? 'ON' : 'OFF'} (scope: ${e.scope})\n\nCommands:\n.antidelete on|off [dm|group|both]\n.antiedit on|off [dm|group|both]`;
  await reply(msg);
});

cmd({
  pattern: 'antidelete',
  alias: ['antid'],
  desc: 'Toggle anti-delete and scope',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antidelete on|off [dm|group|both]');
  }
  const scope = setScope(args[1] || 'both');
  global.ANTI.antidelete.enabled = state === 'on';
  global.ANTI.antidelete.scope = scope;
  await reply(`Anti-delete ${state.toUpperCase()} (scope: ${scope})`);
});

cmd({
  pattern: 'antiedit',
  alias: ['antie'],
  desc: 'Toggle anti-edit and scope',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antiedit on|off [dm|group|both]');
  }
  const scope = setScope(args[1] || 'both');
  global.ANTI.antiedit.enabled = state === 'on';
  global.ANTI.antiedit.scope = scope;
  await reply(`Anti-edit ${state.toUpperCase()} (scope: ${scope})`);
});


