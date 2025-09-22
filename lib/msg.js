const fs = require('fs');

// Send a text message
async function sms(conn, to, text, quoted = {}) {
  await conn.sendMessage(to, { text }, { quoted });
}

module.exports = { sms };