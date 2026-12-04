const { cmd } = require('../command');

function formatDuration(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  return [days && days + 'd', hours && hours + 'h', minutes && minutes + 'm', secs + 's']
    .filter(Boolean).join(' ');
}

cmd({
  pattern: 'ping',
  alias: ['speed'],
  desc: 'Check bot response latency',
  category: 'utility',
  filename: __filename
}, async (conn, mek, m, { from }) => {
  const receivedAt = Number(mek.messageTimestamp || 0) * 1000;
  const latency = receivedAt > 0 ? Math.max(0, Date.now() - receivedAt) : 0;
  await conn.sendMessage(from, { text: '🏓 Pong! ' + latency + ' ms' }, { quoted: mek });
});

cmd({
  pattern: 'runtime',
  alias: ['uptime'],
  desc: 'Show how long the bot has been running',
  category: 'utility',
  filename: __filename
}, async (conn, mek, m, { reply }) => {
  await reply('⏱️ *Sierra MD Runtime*\n' + formatDuration(Math.floor(process.uptime())));
});

cmd({
  pattern: 'jid',
  desc: 'Show the WhatsApp chat and sender IDs',
  category: 'utility',
  filename: __filename
}, async (conn, mek, m, { from, isGroup, reply }) => {
  const sender = isGroup ? (mek.key.participant || 'Unknown') : from;
  await reply('🆔 *Chat ID:* ' + from + '\n👤 *Sender ID:* ' + sender);
});

cmd({
  pattern: 'owner',
  desc: 'Show the bot owner contact (owner only)',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { ownerNumber, reply }) => {
  await reply('👑 *Sierra MD Owner*\n📞 +' + ownerNumber.replace(/[^0-9]/g, ''));
});

cmd({
  pattern: 'repo',
  alias: ['source'],
  desc: 'Show the official source repository',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { reply }) => {
  await reply('💻 *Sierra MD source code*\nhttps://github.com/Agustasvj/sierra_bot');
});

cmd({
  pattern: 'poll',
  desc: 'Create a WhatsApp poll using question | option 1 | option 2',
  category: 'utility',
  filename: __filename
}, async (conn, mek, m, { from, args, reply }) => {
  const parts = args.join(' ').split('|').map(value => value.trim()).filter(Boolean);
  const question = parts.shift();
  const options = parts;
  if (!question || options.length < 2 || options.length > 12) {
    return reply('Usage: .poll Question | Option 1 | Option 2 (up to 12 options)');
  }
  if (question.length > 255 || options.some(option => option.length > 100)) {
    return reply('❌ Keep the question under 255 characters and each option under 100 characters.');
  }
  await conn.sendMessage(from, {
    poll: {
      name: question,
      values: options,
      selectableCount: 1
    }
  }, { quoted: mek });
});

module.exports = { formatDuration };
