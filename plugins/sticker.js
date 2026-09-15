const { cmd } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const Jimp = require('jimp');

cmd({
  pattern: 'sticker',
  alias: ['s', 'stick'],
  desc: 'Convert replied image to WhatsApp sticker',
  category: 'media',
  filename: __filename
}, async (conn, mek, m, { from, reply }) => {
  try {
    // Get the quoted message from contextInfo
    const contextInfo = mek.message?.extendedTextMessage?.contextInfo
      || mek.message?.imageMessage?.contextInfo
      || mek.message?.videoMessage?.contextInfo;

    const quotedMessage = contextInfo?.quotedMessage;

    let mediaType = null;
    let media = null;

    // Check the directly replied message first
    if (mek.message?.imageMessage) {
      mediaType = 'image';
      media = mek.message.imageMessage;
    } else if (quotedMessage?.imageMessage) {
      mediaType = 'image';
      media = quotedMessage.imageMessage;
    } else if (quotedMessage?.videoMessage) {
      mediaType = 'video';
      media = quotedMessage.videoMessage;
    }

    if (!media || !mediaType) {
      return await reply('❌ Reply to an image to make it a sticker.\n\n_(Video stickers require ffmpeg which is not available on this plan)_');
    }

    if (mediaType === 'video') {
      return await reply('⚠️ Video stickers are not supported on this deployment. Please reply to an image instead.');
    }

    await reply('⏳ Creating sticker...');

    // Download the image
    const stream = await downloadContentFromMessage(media, mediaType);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, chunk]);
    }

    // Process with Jimp - resize to 512x512 WebP
    const image = await Jimp.read(buffer);
    image.contain(512, 512); // fits within 512x512 preserving aspect ratio
    const webpBuffer = await image.getBufferAsync(Jimp.MIME_PNG); // Jimp doesn't support webp natively, use PNG then send as sticker

    // Send as sticker
    await conn.sendMessage(from, {
      sticker: webpBuffer,
      packname: 'Sierra MD',
      author: 'Powered by Sierra Tech'
    }, { quoted: mek });

  } catch (e) {
    console.error('[STICKER ERROR]', e.message || e);
    await reply(`❌ Error creating sticker: ${e.message || 'processing failed'}`);
  }
});
