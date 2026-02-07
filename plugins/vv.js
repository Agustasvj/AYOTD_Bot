const { cmd } = require('../command');

cmd({
  pattern: 'vv',
  desc: 'Check if replied message is view-once (no decryption, just warning)',
  category: 'media',
  filename: __filename
}, async (conn, mek, m, { from, quoted, reply }) => {
  try {
    if (!quoted) {
      return await reply('Reply to a view-once message with .vv to check it.');
    }

    // Debug: log the full quoted message structure (check Render logs)
    console.log('[VV DEBUG] Quoted message structure:', JSON.stringify(quoted.message, null, 2));

    let isViewOnce = false;
    let mediaType = null;

    // Direct media in quoted message
    if (quoted.message?.imageMessage?.viewOnce) {
      isViewOnce = true;
      mediaType = 'photo';
    } else if (quoted.message?.videoMessage?.viewOnce) {
      isViewOnce = true;
      mediaType = 'video';
    }

    // Nested in contextInfo (common case when replying to VV)
    const contextQuoted = quoted.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (contextQuoted) {
      if (contextQuoted.imageMessage?.viewOnce) {
        isViewOnce = true;
        mediaType = 'photo';
      } else if (contextQuoted.videoMessage?.viewOnce) {
        isViewOnce = true;
        mediaType = 'video';
      }
    }

    if (!isViewOnce) {
      return await reply('The replied message is not detected as a view-once message.');
    }

    await reply(
      `⚠️ View-once ${mediaType || 'media'} detected.\n` +
      `Do not screenshot or share.\n` +
      `Open it manually in WhatsApp to view.\n\n` +
      `Sierra MD`
    );
  } catch (e) {
    console.error('[VV ERROR]', e.message);
    await reply(`Error checking view-once: ${e.message || 'unknown error'}`);
  }
});
