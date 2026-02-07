// plugins/vv.js
// Your original vv.js had decryption logic, but per your initial request: "The vv plugin does NOT decrypt or resend view-once media. It only sends a warning / notification message"
// I've updated it to match that—removed decryption and resend. If you meant to keep it, revert, but note potential issues with Baileys.

const { cmd, commands } = require('../command');

cmd({
  pattern: 'vv',
  desc: 'Notify about view-once media (no decryption)',
  category: 'media',
  filename: __filename
},
async (conn, mek, m, { from, quoted, reply }) => {
  try {
    if (!quoted) {
      return await reply('Please reply to a view-once photo or video.');
    }
    
    // Check for view-once media in the quoted message
    let isViewOnce = false;
    if (quoted.message.extendedTextMessage && quoted.message.extendedTextMessage.contextInfo && quoted.message.extendedTextMessage.contextInfo.quotedMessage) {
      const quotedMsg = quoted.message.extendedTextMessage.contextInfo.quotedMessage;
      if ((quotedMsg.imageMessage && quotedMsg.imageMessage.viewOnce) || (quotedMsg.videoMessage && quotedMsg.videoMessage.viewOnce)) {
        isViewOnce = true;
      }
    }
    
    if (!isViewOnce) {
      return await reply('This doesn’t seem to be a view-once photo or video.');
    }
    
    // Send warning/notification only
    await reply('⚠️ This is a view-once message. Please open it manually to view the media.\n\nSierra MD\nPowered by Sierra Tech');
  } catch (e) {
    console.log(`[VV Error]: ${e.message}`);
    await reply(`Oops! An error occurred: ${e.message}\n\nSierra MD\nPowered by Sierra Tech`);
  }
});
