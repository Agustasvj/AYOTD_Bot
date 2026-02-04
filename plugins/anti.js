const { cmd } = require('../command');

// ===== GLOBAL STATE (DM ONLY) =====
if (!global.ANTI) {
  global.ANTI = {
    antidelete: { enabled: false },
    antiedit: { enabled: false }
  };
}

// ===== MENU =====
cmd({
  pattern: 'anti',
  desc: 'Anti-delete/edit status (DM only)',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { reply }) => {
  await reply(
    `🛡️ Anti Controls (DM ONLY)\n\n` +
    `Anti-delete: ${global.ANTI.antidelete.enabled ? 'ON' : 'OFF'}\n` +
    `Anti-edit: ${global.ANTI.antiedit.enabled ? 'ON' : 'OFF'}\n\n` +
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
}, async (conn, mek, m, { args, reply }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antidelete on|off');
  }

  global.ANTI.antidelete.enabled = state === 'on';
  await reply(`✅ Anti-delete ${state.toUpperCase()} (DM only)`);
});

// ===== ANTI EDIT =====
cmd({
  pattern: 'antiedit',
  alias: ['antie'],
  desc: 'Toggle anti-edit (DM only)',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { args, reply }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antiedit on|off');
  }

  global.ANTI.antiedit.enabled = state === 'on';
  await reply(`✅ Anti-edit ${state.toUpperCase()} (DM only)`);
});
