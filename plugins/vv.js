const { cmd, commands } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

cmd({
  pattern: 'vv',
  desc: 'Decrypt a view-once photo or video and send it normally',
  category: 'media',
  filename: __filename
},
async (conn, mek, m, { from, quoted, reply }) => {
  try {
    if (!quoted) {
      return await reply('Please reply to a view-once photo or video to decrypt it.');
    }

    // Debug: Log the quoted message structure
    console.log('[VV Debug] Quoted Message:', JSON.stringify(quoted.message, null, 2));

    // Check for view-once media in the quoted message (reply context)
    let mediaType, media;
    if (quoted.message.extendedTextMessage && quoted.message.extendedTextMessage.contextInfo && quoted.message.extendedTextMessage.contextInfo.quotedMessage) {
      const quotedMsg = quoted.message.extendedTextMessage.contextInfo.quotedMessage;
      if (quotedMsg.imageMessage && quotedMsg.imageMessage.viewOnce) {
        mediaType = 'image';
        media = quotedMsg.imageMessage;
      } else if (quotedMsg.videoMessage && quotedMsg.videoMessage.viewOnce) {
        mediaType = 'video';
        media = quotedMsg.videoMessage;
      }
    }

    if (!media) {
      return await reply('This doesn’t seem to be a view-once photo or video.');
    }

    // Debug: Log the media details
    console.log(`[VV Debug] Media Type: ${mediaType}, Media URL: ${media.url}`);

    // Extract the message content for decryption
    const messageContent = mediaType === 'image' ? quoted.message.extendedTextMessage.contextInfo.quotedMessage.imageMessage : quoted.message.extendedTextMessage.contextInfo.quotedMessage.videoMessage;

    // Download and decrypt the media content
    const stream = await downloadContentFromMessage(messageContent, mediaType);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, chunk]);
    }

    // Send the media without view-once restriction, with the message and credits as caption
    await conn.sendMessage(from, { 
      [mediaType]: buffer,
      caption: 'Media decrypted and sent normally!\n\nSierra MD\nPowered by Sierra Tech'
    }, { quoted: mek });
  } catch (e) {
    console.log(`[VV Error] Shit hit the fan: ${e.message}`);
    await reply(`Oops! An error occurred: ${e.message}\n\nSierra MD\nPowered by Sierra Tech`);
  }
});
