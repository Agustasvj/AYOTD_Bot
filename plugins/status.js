const { cmd } = require('../command');
const fs = require('fs').promises;

function normalizeNumber(value) {
  const number = String(value || '').replace(/\D/g, '');
  return number.length >= 7 && number.length <= 15 ? number : null;
}

async function saveApprovedSenders(sessionState) {
  if (!sessionState.statusAllowlistPath) {
    throw new Error('Approved-contact storage is not ready yet. Try again shortly.');
  }
  const numbers = Array.from(sessionState.approvedStatusSenders).sort();
  await fs.writeFile(sessionState.statusAllowlistPath, JSON.stringify(numbers, null, 2), { mode: 0o600 });
}

cmd({
  pattern: 'status',
  alias: ['statusarchive'],
  desc: 'Manage approved contacts for deleted-status recovery (owner only)',
  category: 'owner',
  filename: __filename
}, async (conn, mek, m, { args, reply, sessionState }) => {
  const action = (args[0] || '').toLowerCase();

  if (action === 'add') {
    const number = normalizeNumber(args[1]);
    if (!number) return reply('⚠️ Usage: .status add 2547XXXXXXXX\nUse the full international number, 7–15 digits.');
    if (sessionState.approvedStatusSenders.has(number)) {
      return reply('ℹ️ +' + number + ' is already approved.');
    }
    sessionState.approvedStatusSenders.add(number);
    try {
      await saveApprovedSenders(sessionState);
    } catch (err) {
      sessionState.approvedStatusSenders.delete(number);
      return reply('❌ Could not save the approved list: ' + (err.message || 'storage error'));
    }
    return reply('✅ +' + number + ' added. Only statuses received from approved numbers are eligible for deleted-status recovery.');
  }

  if (action === 'remove' || action === 'delete') {
    const number = normalizeNumber(args[1]);
    if (!number) return reply('⚠️ Usage: .status remove 2547XXXXXXXX');
    if (!sessionState.approvedStatusSenders.has(number)) {
      return reply('ℹ️ +' + number + ' is not on your approved list.');
    }
    sessionState.approvedStatusSenders.delete(number);
    // Revoking approval also discards any still-cached statuses from that sender.
    for (const [statusId, cached] of sessionState.recentStatuses) {
      const jid = String(cached?.senderJid || '');
      if (/@(s\.whatsapp\.net|c\.us)$/.test(jid) &&
          jid.split('@')[0].split(':')[0].replace(/\D/g, '') === number) {
        sessionState.recentStatuses.delete(statusId);
      }
    }
    try {
      await saveApprovedSenders(sessionState);
    } catch (err) {
      sessionState.approvedStatusSenders.add(number);
      return reply('❌ Could not save the approved list: ' + (err.message || 'storage error'));
    }
    return reply('🗑️ +' + number + ' removed. New statuses from this number will be ignored.');
  }

  if (action === 'list') {
    const numbers = Array.from(sessionState.approvedStatusSenders).sort();
    return reply(numbers.length
      ? '🔐 *APPROVED STATUS CONTACTS*\n\n' + numbers.map((number, i) => (i + 1) + '. +' + number).join('\n')
      : '📭 No approved contacts yet. Add one with .status add 2547XXXXXXXX');
  }

  if (action === 'on') {
    sessionState.STATUS_ARCHIVE.enabled = true;
    return reply('🟢 *Deleted-status recovery enabled*\nOnly statuses from your approved contacts will be cached. A cached status is sent to your owner DM only if WhatsApp reports that its poster deleted it.');
  }

  if (action === 'off') {
    sessionState.STATUS_ARCHIVE.enabled = false;
    sessionState.recentStatuses.clear();
    return reply('🔴 *Deleted-status recovery disabled*\nStatus cache cleared; new statuses will not be cached.');
  }

  return reply(
    '📸 *SIERRA MD — STATUS RECOVERY*\n\n' +
    '🔐 Approved contacts: ' + sessionState.approvedStatusSenders.size + '\n' +
    '📥 Deleted-status recovery: ' + (sessionState.STATUS_ARCHIVE.enabled ? '🟢 ON' : '🔴 OFF') + '\n' +
    '🕶️ Status read receipts: not intentionally sent by Sierra MD\n' +
    '⏳ Cache retention: up to 24 hours while the bot stays online\n' +
    '📦 Media limit: 12 MB\n\n' +
    '*Owner controls*\n' +
    '• .status add 2547XXXXXXXX\n' +
    '• .status remove 2547XXXXXXXX\n' +
    '• .status list\n' +
    '• .status on\n' +
    '• .status off\n\n' +
    '_Only statuses delivered to this WhatsApp account from approved phone-number contacts can be cached. This does not bypass the poster’s audience/privacy settings._'
  );
});
