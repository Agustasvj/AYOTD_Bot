const { cmd } = require('../command');

cmd({
  pattern: 'vv',
  desc: 'Check if replied message is view-once (warning only, no decryption)',
  category: 'media',
  filename: __filename
}, async (conn, mek, m, { from, quoted, reply }) => {
  try {
    if (!quoted) {
      return await reply(
        'Reply to the view-once photo/video with .vv\n\n' +
        '(Direct detection is limited by WhatsApp — reply usually works better)'
      );
    }

    // Debug logging if enabled (add DEBUG_VV=true in Render env vars to see structure)
    if (process.env.DEBUG_VV === 'true') {
      console.log('[VV DEBUG] Full quoted.message:', JSON.stringify(quoted.message, null, 2));
      if (quoted.message?.extendedTextMessage?.contextInfo?.quotedMessage) {
        console.log(
          '[VV DEBUG] Nested quotedMessage:',
          JSON.stringify(quoted.message.extendedTextMessage.contextInfo.quotedMessage, null, 2)
        );
      }
    }

    let isViewOnce = false;
    let mediaType = 'media';

    // Helper to check for viewOnce in any message object
    const hasViewOnce = (msgObj) => {
      if (!msgObj) return false;
      if (msgObj.viewOnce) return true;
      if (msgObj.imageMessage?.viewOnce) {
        mediaType = 'photo';
        return true;
      }
      if (msgObj.videoMessage?.viewOnce) {
        mediaType = 'video';
        return true;
      }
      return false;
    };

    // 1. Direct quoted message
    if (hasViewOnce(quoted.message)) {
      isViewOnce = true;
    }

    // 2. Nested in contextInfo (most common when replying to VV)
    const contextQuoted = quoted.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    if (contextQuoted && hasViewOnce(contextQuoted)) {
      isViewOnce = true;
    }

    // 3. ViewOnce wrappers (v2 / future-proof / extension)
    if (quoted.message?.viewOnceMessage) {
      isViewOnce = true;
      const inner = quoted.message.viewOnceMessage.message || {};
      if (inner.imageMessage) mediaType = 'photo';
      else if (inner.videoMessage) mediaType = 'video';
    } else if (quoted.message?.viewOnceMessageV2?.message) {
      isViewOnce = true;
      const inner = quoted.message.viewOnceMessageV2.message || {};
      if (inner.imageMessage) mediaType = 'photo';
      else if (inner.videoMessage) mediaType = 'video';
    } else if (quoted.message?.viewOnceMessageV2Extension) {
      isViewOnce = true;
      mediaType = 'extended media';
    }

    if (!isViewOnce) {
      return await reply(
        'Could not detect view-once in the replied message.\n\n' +
        'WhatsApp often hides view-once content from bots/linked devices.\n' +
        'Try replying directly to the original view-once message.'
      );
    }

    // Success case: warning only
    await reply(
      `⚠️ View-once ${mediaType} detected in the replied message.\n\n` +
      `• Do NOT screenshot, forward or share.\n` +
      `• Open it manually in WhatsApp to view (it will disappear after opening).\n\n` +
      `Sierra MD – notification only (no media extraction)`
    );
  } catch (e) {
    console.error('[VV ERROR]', e.message || e);
    await reply(
      `Error while checking: ${e.message || 'unknown issue'}\n` +
      'View-once detection is unreliable due to WhatsApp restrictions.'
    );
  }
});
