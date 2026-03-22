const { cmd } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

cmd({
  pattern: 'vv',
  desc: 'Decrypt a view-once photo or video and send it normally',
  category: 'media',
  filename: __filename
},
async (conn, mek, m, { from, reply }) => {
  try {
    const quotedMessage =
      m.message?.extendedTextMessage?.contextInfo?.quotedMessage ||
      m.quoted?.message ||
      null;

    if (!quotedMessage) {
      return await reply('Please reply to a view-once photo or video to decrypt it.');
    }

    // Debug: Log the quoted message structure
    console.log('[VV Debug] Quoted Message:', JSON.stringify(quotedMessage, null, 2));

    // Normalize view-once container to actual media payload
    const payload = quotedMessage.viewOnceMessage?.message || quotedMessage;

    let mediaType, media;
    if (payload.imageMessage) {
      mediaType = 'image';
      media = payload.imageMessage;
    } else if (payload.videoMessage) {
      mediaType = 'video';
      media = payload.videoMessage;
    }

    if (!media) {
      return await reply('This doesn’t seem to be a view-once photo or video.');
    }

    // Debug: Log the media details
    console.log(`[VV Debug] Media Type: ${mediaType}, Media URL: ${media.url || 'N/A'}`);

    // Download and decrypt the media content
    const stream = await downloadContentFromMessage(media, mediaType);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, chunk]);
    }

    // Send the media without view-once restriction, with the message and credits as caption
    await conn.sendMessage(from, { 
      [mediaType]: buffer,
      caption: 'Media decrypted and sent normally!\n\nSierra Md\nPowered by Sierra Tech'
    }, { quoted: mek });
  } catch (e) {
    console.log(`[VV Error] Shit hit the fan: ${e.message}`);
    await reply(`Oops! An error occurred: ${e.message}\n\nSierra Md\nPowered by Sierra Tech`);
  }
});
