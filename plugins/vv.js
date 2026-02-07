const { cmd } = require('../command');

cmd({
  pattern: 'vv',
  desc: 'Check if the replied message is view-once (shows warning only)',
  category: 'media',
  filename: __filename
}, async (conn, mek, m, { from, quoted, reply }) => {
  try {
    if (!quoted) {
      return await reply('Reply to a message with .vv to check if it is view-once.');
    }

    // Debug (check Render logs)
    if (process.env.DEBUG_VV === 'true') {
      console.log('[VV DEBUG] Quoted message:', JSON.stringify(quoted.message, null, 2));
    }

    let isViewOnce = false;
    let mediaType = null;

    // Direct check
    if (quoted.message?.imageMessage?.viewOnce) {
      isViewOnce = true;
      mediaType = 'photo';
    } else if (quoted.message?.videoMessage?.viewOnce) {
      isViewOnce = true;
      mediaType = 'video';
    }

    // Nested in contextInfo (common when replying)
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

    // Deeper wrappers (WhatsApp sometimes uses these)
    if (quoted.message?.viewOnceMessage) {
      isViewOnce = true;
      const inner = quoted.message.viewOnceMessage.message || {};
      mediaType = inner.imageMessage ? 'photo' : (inner.videoMessage ? 'video' : 'media');
    } else if (quoted.message?.viewOnceMessageV2?.message) {
      isViewOnce = true;
      const inner = quoted.message.viewOnceMessageV2.message || {};
      mediaType = inner.imageMessage ? 'photo' : (inner.videoMessage ? 'video' : 'media');
    }

    if (!isViewOnce) {
      return await reply('The replied message is not detected as view-once.');
    }

    await reply(
      `⚠️ View-once ${mediaType || 'media'} detected.\n` +
      `Do not screenshot, forward or share.\n` +
      `View it manually in WhatsApp.\n\n` +
      `Sierra MD`
    );
  } catch (e) {
    console.error('[VV ERROR]', e.message);
    await reply(`Error checking view-once: ${e.message || 'unknown'}`);
  }
});
