const { cmd } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const sharp = require('sharp');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs').promises;
const path = require('path');
const { getRandom } = require('../lib/functions'); // Assuming you have this for random filenames; if not, use Date.now()

cmd({
  pattern: 'sticker',
  alias: ['s', 'stick'],
  desc: 'Convert replied image/video/GIF to WhatsApp sticker',
  category: 'media',
  filename: __filename
}, async (conn, mek, m, { from, quoted, reply }) => {
  try {
    if (!quoted) {
      return await reply('Reply to an image, short video, or GIF to make it a sticker.');
    }

    let mediaType = null;
    let media = null;

    // Direct quoted media
    if (quoted.message?.imageMessage) {
      mediaType = 'image';
      media = quoted.message.imageMessage;
    } else if (quoted.message?.videoMessage) {
      mediaType = 'video';
      media = quoted.message.videoMessage;
    } else if (quoted.message?.extendedTextMessage?.contextInfo?.quotedMessage) {
      const qMsg = quoted.message.extendedTextMessage.contextInfo.quotedMessage;
      if (qMsg.imageMessage) {
        mediaType = 'image';
        media = qMsg.imageMessage;
      } else if (qMsg.videoMessage) {
        mediaType = 'video';
        media = qMsg.videoMessage;
      }
    }

    if (!media || !mediaType) {
      return await reply('No supported media found in the replied message (image/video/GIF only).');
    }

    // Video/GIF duration check
    if (mediaType === 'video' && media.seconds > 15) {
      return await reply('Video/GIF too long! Max 15 seconds allowed for stickers.');
    }

    // Download media
    const stream = await downloadContentFromMessage(media, mediaType);
    let buffer = Buffer.from([]);
    for await (const chunk of stream) {
      buffer = Buffer.concat([buffer, chunk]);
    }

    let stickerBuffer;

    // Temp paths (use /tmp for Render compatibility)
    const timestamp = Date.now();
    const tempInput = path.join('/tmp', `input_${timestamp}.${mediaType === 'image' ? 'jpg' : 'mp4'}`);
    const tempOutput = path.join('/tmp', `sticker_${timestamp}.webp`);

    if (mediaType === 'image') {
      // Static sticker: resize, WebP, transparent padding
      stickerBuffer = await sharp(buffer)
        .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp({ quality: 75, effort: 6 })
        .toBuffer();

      // Extra compression if over 300KB
      if (stickerBuffer.length > 300000) {
        stickerBuffer = await sharp(stickerBuffer)
          .webp({ quality: 50, effort: 7 })
          .toBuffer();
      }
    } else {
      // Animated sticker (video or GIF)
      await fs.writeFile(tempInput, buffer);

      await new Promise((resolve, reject) => {
        ffmpeg(tempInput)
          .output(tempOutput)
          .complexFilter([
            'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2',
            'fps=12'  // 12 fps is good balance
          ])
          .outputOptions([
            '-loop 0',
            '-c:v libwebp',
            '-q:v 40',
            '-compression_level 6',
            '-preset picture'
          ])
          .format('webp')
          .on('end', resolve)
          .on('error', (err) => reject(new Error(`FFmpeg failed: ${err.message}`)))
          .run();
      });

      stickerBuffer = await fs.readFile(tempOutput);

      // Trim if too big (>300KB)
      if (stickerBuffer.length > 300000) {
        await fs.unlink(tempOutput).catch(() => {});
        await new Promise((resolve, reject) => {
          ffmpeg(tempInput)
            .seekInput(0)
            .duration(6)  // max 6s
            .output(tempOutput)
            .complexFilter([
              'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2',
              'fps=10'
            ])
            .outputOptions([
              '-loop 0',
              '-c:v libwebp',
              '-q:v 45',
              '-compression_level 6'
            ])
            .format('webp')
            .on('end', resolve)
            .on('error', reject)
            .run();
        });
        stickerBuffer = await fs.readFile(tempOutput);
      }

      // Cleanup
      await fs.unlink(tempInput).catch(() => {});
      await fs.unlink(tempOutput).catch(() => {});
    }

    // Optional: add pack/author metadata (WhatsApp shows it sometimes)
    const packName = 'Sierra MD Stickers';
    const author = 'Powered by Sticker';

    // Send sticker
    await conn.sendMessage(from, {
      sticker: stickerBuffer,
      packname: packName,
      author
    }, { quoted: mek });

    await reply('✅ Sticker created!\n\nSierra MD');
  } catch (e) {
    console.error('[STICKER ERROR]', e.message || e);
    await reply(`Error creating sticker: ${e.message || 'processing failed'}`);
  }
});
