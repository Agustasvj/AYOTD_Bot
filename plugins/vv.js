const { cmd } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

cmd({
  pattern: 'vv',
  desc: 'Decrypt a view-once photo or video and send it to your DM',
  category: 'media',
  filename: __filename
},
async (conn, mek, m, { from, reply, ownerJid }) => {
  try {
    // Get the quoted message from context info
    const contextInfo = mek.message?.extendedTextMessage?.contextInfo
      || mek.message?.imageMessage?.contextInfo
      || mek.message?.videoMessage?.contextInfo;

    const quotedMessage = contextInfo?.quotedMessage;

    if (!quotedMessage) {
      return await reply('Please *reply* to a view-once photo or video.');
    }

    // Handle all view-once formats (v1 and v2)
    const payload =
      quotedMessage.viewOnceMessage?.message ||
      quotedMessage.viewOnceMessageV2?.message ||
      quotedMessage.viewOnceMessageV2Extension?.message ||
      quotedMessage;

    let mediaType, media;
    if (payload.imageMessage) {
      mediaType = 'image';
      media = payload.imageMessage;
    } else if (payload.videoMessage) {
      mediaType = 'video';
      media = payload.videoMessage;
    }

    if (!media) {
      return await reply("❌ That doesn't seem to be a view-once photo or video.");
    }

    await reply('⏳ Downloading...');

    const stream = await downloadContentFromMessage(media, mediaType);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, chunk]);
    }

    // Send to owner's DM, not back to the original chat
    const destination = ownerJid || from;
    await conn.sendMessage(destination, {
      [mediaType]: buffer,
      caption: '👁️ *View-once media recovered!*\n\n*Sierra MD* | Powered by Sierra Tech'
    }, { quoted: mek });

    // If it was triggered from a group or different chat, acknowledge there too
    if (destination !== from) {
      await reply('✅ Sent to your DM!');
    }

  } catch (e) {
    console.error('[VV Error]', e.message);
    await reply(`❌ Error: ${e.message}`);
  }
});
