// plugins/anti.js
const { cmd } = require('../command');

// Note: No global.ANTI here; we use sessionState.ANTI passed in command execution

// ===== MENU =====
cmd({
  pattern: 'anti',
  desc: 'Anti-delete/edit status (DM only)',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { reply, sessionState }) => {
  await reply(
    `🛡️ Anti Controls (DM ONLY)\n\n` +
    `Anti-delete: ${sessionState.ANTI.antidelete.enabled ? 'ON' : 'OFF'}\n` +
    `Anti-edit: ${sessionState.ANTI.antiedit.enabled ? 'ON' : 'OFF'}\n\n` +
    `Commands:\n` +
    `.antidelete on|off\n` +
    `.antiedit on|off`
  );
});

// ===== ANTI DELETE =====
cmd({
  pattern: 'antidelete',
  alias: ['antid'],
  desc: 'Toggle anti-delete (DM only)',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antidelete on|off');
  }
  sessionState.ANTI.antidelete.enabled = state === 'on';
  await reply(`✅ Anti-delete ${state.toUpperCase()} (DM only)`);
});

// ===== ANTI EDIT =====
cmd({
  pattern: 'antiedit',
  alias: ['antie'],
  desc: 'Toggle anti-edit (DM only)',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antiedit on|off');
  }
  sessionState.ANTI.antiedit.enabled = state === 'on';
  await reply(`✅ Anti-edit ${state.toUpperCase()} (DM only)`);
});
