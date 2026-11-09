const { cmd } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { Sticker, StickerTypes } = require('wa-sticker-formatter');
const fluentFfmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');

if (ffmpegStatic) fluentFfmpeg.setFfmpegPath(ffmpegStatic);

const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 10;

function findMedia(message) {
  if (!message) return null;
  if (message.imageMessage) return { type: 'image', content: message.imageMessage };
  if (message.videoMessage) return { type: 'video', content: message.videoMessage };
  return null;
}

async function downloadMedia(content, type) {
  const stream = await downloadContentFromMessage(content, type);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('Media is too large. Please use a file under 20 MB.');
    chunks.push(chunk);
  }
  if (!total) throw new Error('The media download was empty.');
  return Buffer.concat(chunks, total);
}

function makeSticker(buffer) {
  return new Sticker(buffer, {
    pack: 'Sierra MD',
    author: 'Powered by Sierra Tech',
    type: StickerTypes.FULL,
    categories: ['🤖', '💖'],
    quality: 80,
  }).toMessage();
}

cmd({
  pattern: 'sticker',
  alias: ['s', 'stick'],
  desc: 'Convert an image or short video/GIF into a sticker',
  category: 'media',
  filename: __filename
},
async (conn, mek, m, { from, reply }) => {
  let tempDir;
  try {
    const message = mek?.message || {};
    const context =
      message.extendedTextMessage?.contextInfo ||
      message.imageMessage?.contextInfo ||
      message.videoMessage?.contextInfo ||
      message.documentMessage?.contextInfo;

    // Prefer replied-to media; fall back to media attached to the command itself.
    const media = findMedia(context?.quotedMessage) || findMedia(message);
    if (!media) {
      return await reply('📌 Send an image/video/GIF with .sticker in the caption, or reply to ordinary media with .sticker.');
    }
    if (media.type === 'video' && media.content.seconds > MAX_VIDEO_SECONDS) {
      return await reply('❌ Animated stickers are limited to 10 seconds. Trim the video and try again.');
    }

    const buffer = await downloadMedia(media.content, media.type);
    let stickerMessage;
    if (media.type === 'image') {
      stickerMessage = await makeSticker(buffer);
    } else {
      if (!ffmpegStatic) throw new Error('FFmpeg is unavailable on this host.');
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sierra-sticker-'));
      const inputPath = path.join(tempDir, 'input-media');
      const outputPath = path.join(tempDir, 'sticker.webp');
      await fs.writeFile(inputPath, buffer);

      await new Promise((resolve, reject) => {
        fluentFfmpeg(inputPath)
          .inputOptions(['-fflags', '+genpts'])
          .outputOptions([
            '-t', String(MAX_VIDEO_SECONDS),
            '-vf', 'fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
            '-loop', '0',
            '-q:v', '60',
            '-an',
            '-vsync', '0'
          ])
          .format('webp')
          .output(outputPath)
          .on('end', resolve)
          .on('error', reject)
          .run();
      });

      const stickerBuffer = await fs.readFile(outputPath);
      if (stickerBuffer.length < 1000) {
        throw new Error('Sticker conversion produced an empty file. Try a different video.');
      }
      stickerMessage = await makeSticker(stickerBuffer);
    }

    await conn.sendMessage(from, stickerMessage, { quoted: mek });
  } catch (error) {
    console.error('[Sticker Error]', error?.stack || error);
    await reply('❌ Sticker creation failed: ' + (error?.message || 'unknown error'));
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});
