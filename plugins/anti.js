const { cmd } = require('../command');

cmd({
  pattern: 'anti',
  desc: 'Check anti-delete and anti-edit status (owner only)',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { reply, sessionState }) => {
  await reply(
    '🛡️ *SIERRA MD MESSAGE PROTECTION*\n\n' +
    '🗑️ Anti-delete: ' + (sessionState.ANTI.antidelete.enabled ? '🟢 ON' : '🔴 OFF') + '\n' +
    '✏️ Anti-edit: ' + (sessionState.ANTI.antiedit.enabled ? '🟢 ON' : '🔴 OFF') + '\n' +
    '👁️ View-once detection: 🟢 AUTOMATIC\n\n' +
    '⚙️ *Owner controls*\n' +
    '• .antidelete on/off\n' +
    '• .antiedit on/off\n\n' +
    '📩 Recovered messages are sent to your owner DM.'
  );
});

cmd({
  pattern: 'antidelete',
  alias: ['antid'],
  desc: 'Enable or disable automatic DM anti-delete',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('ℹ️ *Usage:* .antidelete on | off');
  }
  sessionState.ANTI.antidelete.enabled = state === 'on';
  await reply((state === 'on' ? '🟢' : '🔴') + ' *Anti-delete ' + state.toUpperCase() + '*\n📩 Recovered DMs will ' + (state === 'on' ? 'be forwarded to your owner DM.' : 'no longer be forwarded.'));
});

cmd({
  pattern: 'antiedit',
  alias: ['antie'],
  desc: 'Enable or disable automatic DM anti-edit',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('ℹ️ *Usage:* .antiedit on | off');
  }
  sessionState.ANTI.antiedit.enabled = state === 'on';
  await reply((state === 'on' ? '🟢' : '🔴') + ' *Anti-edit ' + state.toUpperCase() + '*\n📩 Message edits will ' + (state === 'on' ? 'be forwarded to your owner DM.' : 'no longer be forwarded.'));
});
