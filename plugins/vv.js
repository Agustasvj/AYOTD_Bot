const { cmd } = require('../command');

cmd({
  pattern: 'vv',
  desc: 'Toggle auto forward of view-once media in DMs',
  category: 'media',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const state = (args[0] || '').toLowerCase();

  if (!['on', 'off'].includes(state)) {
    const status = sessionState.VV_AUTO_ENABLED ? 'ON' : 'OFF';
    return reply(
      `Auto view-once forward is currently ${status}\n\n` +
      `Usage:\n` +
      `.vv on   → enable auto forward to your DM\n` +
      `.vv off  → disable`
    );
  }

  sessionState.VV_AUTO_ENABLED = state === 'on';
  await reply(`Auto view-once forward turned ${state.toUpperCase()}`);
});
