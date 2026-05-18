const { cmd } = require('../command');

if (!global.AWAY) {
  global.AWAY = {
    scope: 'dm',
    message: `Hey {name} I'm away rn, please leave a message.`
  };
}

cmd({
  pattern: 'away',
  desc: 'Show auto-away status',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { reply }) => {
  await reply(
    `Away Mode 📴 (AUTO)\n\n` +
    `• Enabled automatically by inactivity\n` +
    `• Scope: DM only\n`
  );
});
