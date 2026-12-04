const { cmd } = require('../command');

cmd({
  pattern: 'status',
  alias: ['statusarchive'],
  desc: 'Check or toggle automatic WhatsApp status archiving (owner only)',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const action = (args[0] || '').toLowerCase();

  if (action === 'on') {
    sessionState.STATUS_ARCHIVE.enabled = true;
    return reply('🟢 *Status archive enabled*\\n📥 New statuses visible to this WhatsApp account will be forwarded to your owner DM.');
  }

  if (action === 'off') {
    sessionState.STATUS_ARCHIVE.enabled = false;
    return reply('🔴 *Status archive disabled*\\n📥 New statuses will no longer be archived or forwarded.');
  }

  return reply(
    '📸 *SIERRA MD STATUS SETTINGS*\\n\\n' +
    '📥 Automatic status archive: ' + (sessionState.STATUS_ARCHIVE.enabled ? '🟢 ON' : '🔴 OFF') + '\\n' +
    '🕶️ Status read receipts: not sent by Sierra MD\\n' +
    '⏳ Cache retention: up to 24 hours while the bot stays online\\n' +
    '📦 Media limit: 12 MB\\n\\n' +
    '⚙️ *Owner controls*\\n' +
    '• .status on\\n' +
    '• .status off\\n\\n' +
    '_Only statuses WhatsApp delivers to this account can be archived._'
  );
});
