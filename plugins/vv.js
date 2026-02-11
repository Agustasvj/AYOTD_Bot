// plugins/vv.js
const { cmd } = require('../command');

cmd({
  pattern: 'vv',
  desc: 'Toggle auto view-once handler (DM only)',
  category: 'media',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();
  if (!['on', 'off'].includes(state)) {
    return reply('Usage: .vv on|off\n\nWhen on, view-once media in DMs is downloaded and forwarded to your private DM.');
  }
  sessionState.VV.enabled = state === 'on';
  await reply(`✅ View-once auto handler ${state.toUpperCase()} (DM only)`);
});
