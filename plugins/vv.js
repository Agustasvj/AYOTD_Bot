const { cmd } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');

const MAX_VIEW_ONCE_BYTES = 12 * 1024 * 1024;

cmd({
  pattern: 'vv',
  desc: 'Forward supported view-once media to the owner (owner only)',
  category: 'owner',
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

    const stream = await downloadContentFromMessage(media, mediaType);
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > MAX_VIEW_ONCE_BYTES) {
        throw new Error('Media exceeds the 12 MB recovery limit.');
      }
      chunks.push(chunk);
    }
    if (!total) throw new Error('The media download was empty.');
    const buffer = Buffer.concat(chunks, total);

    // Send to owner's DM, not back to the original chat
    const destination = ownerJid || from;
    await conn.sendMessage(destination, {
      [mediaType]: buffer,
      caption: '👁️ *View-once media recovered!*\n\n*Sierra MD* | Powered by Sierra Tech'
    }, { quoted: mek });

  } catch (e) {
    console.error('[VV Error]', e.message);
    await reply(`❌ Error: ${e.message}`);
  }
});
