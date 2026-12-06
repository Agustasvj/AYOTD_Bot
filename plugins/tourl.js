const { cmd } = require('../command');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { uploadMenuImage, MAX_BYTES } = require('../lib/storage');
const config = require('../config');

// Looks for a picture in the message itself (sent with .tourl as its caption) or in the message
// that was replied to. Returns { node, type } or null.
function findImage(message) {
  const content = message?.message || {};
  const unwrap = (value) => value?.ephemeralMessage?.message || value?.viewOnceMessage?.message ||
    value?.viewOnceMessageV2?.message || value?.documentWithCaptionMessage?.message || value || null;

  if (content.imageMessage) return { node: content.imageMessage, type: 'image' };

  const context = content.extendedTextMessage?.contextInfo || content.imageMessage?.contextInfo || null;
  const quoted = unwrap(context?.quotedMessage);
  if (quoted?.imageMessage) return { node: quoted.imageMessage, type: 'image' };
  if (quoted?.documentMessage && String(quoted.documentMessage.mimetype || '').startsWith('image/')) {
    return { node: quoted.documentMessage, type: 'document' };
  }
  return null;
}

async function readMedia(found, download) {
  const stream = await download(found.node, found.type);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > MAX_BYTES) throw new Error('That picture is larger than ' + MAX_BYTES / 1024 / 1024 + ' MB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function handleToUrl(message, reply, deps = {}) {
  const download = deps.download || downloadContentFromMessage;
  const upload = deps.upload || uploadMenuImage;

  const found = findImage(message);
  if (!found) {
    const command = `${config.prefix}tourl`;
    return reply(`📎 Reply to a picture with *${command}* and I will give you a link you can paste into a menu item.\n\nYou can also send a picture with *${command}* as its caption.`);
  }
  if (Number(found.node.fileLength) > MAX_BYTES) {
    return reply('⚠️ That picture is larger than ' + MAX_BYTES / 1024 / 1024 + ' MB. Please send a smaller one.');
  }

  await reply('⏳ Uploading your picture…');
  try {
    const buffer = await readMedia(found, download);
    const url = await upload(buffer, found.node.mimetype || 'image/jpeg');
    await reply('✅ Done! Paste this link into the *Image URL* box of the menu item:');
    return reply(url);
  } catch (error) {
    console.error('[TOURL] failed:', (error && error.stack) || error);
    return reply('❌ I could not make a link: ' + ((error && error.message) || 'unknown error'));
  }
}

cmd({
  pattern: 'tourl',
  desc: 'Reply to a picture to get a link for menu items',
  category: 'owner',
  filename: __filename
},
async (conn, mek, m, { reply }) => {
  await handleToUrl(mek, reply);
});

module.exports = { findImage, handleToUrl };
