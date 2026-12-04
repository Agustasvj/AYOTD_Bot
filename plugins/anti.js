const { cmd } = require('../command');

cmd({
  pattern: 'anti',
  desc: 'Check and control anti-delete / anti-edit (DM only)',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { reply, sessionState }) => {
  await reply(
    `🛡️ Anti Features Status (DM only)\n\n` +
    `Anti-delete: ${sessionState.ANTI.antidelete.enabled ? 'ON ✅' : 'OFF'}\n` +
    `Anti-edit:   ${sessionState.ANTI.antiedit.enabled ? 'ON ✅' : 'OFF'}\n\n` +
    `Commands:\n` +
    `.antidelete on|off\n` +
    `.antiedit on|off`
  );
});

cmd({
  pattern: 'antidelete',
  alias: ['antid'],
  desc: 'Toggle anti-delete (recovers deleted messages/media in DMs)',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antidelete on | off');
  }
  sessionState.ANTI.antidelete.enabled = state === 'on';
  await reply(`Anti-delete turned ${state.toUpperCase()} (DM only)`);
});

cmd({
  pattern: 'antiedit',
  alias: ['antie'],
  desc: 'Toggle anti-edit (shows changes in DMs)',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .antiedit on | off');
  }
  sessionState.ANTI.antiedit.enabled = state === 'on';
  await reply(`Anti-edit turned ${state.toUpperCase()} (DM only)`);
});
