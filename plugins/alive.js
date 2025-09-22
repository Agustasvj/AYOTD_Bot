const { cmd } = require('../command');
const config = require('../config');

cmd({
  pattern: 'alive',
  desc: 'Check if the bot is online',
  category: 'main',
  filename: __filename
},
async (conn, mek, m, { from, reply }) => {
  try {
    const message = config.ALIVE_MSG || '✅ Bot is online';
    if (config.ALIVE_IMG) {
      await conn.sendMessage(from, { image: { url: config.ALIVE_IMG }, caption: message }, { quoted: mek });
    } else {
      await reply(message);
    }
  } catch (e) {
    await reply(`Error: ${e.message}`);
  }
});


