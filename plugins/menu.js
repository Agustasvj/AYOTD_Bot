const { cmd, commands } = require('../command');
const config = require('../config');

const CATEGORY_ORDER = ['main', 'media', 'group', 'utility', 'owner', 'misc'];
const CATEGORY_ICONS = {
  main: '🏠',
  media: '🎨',
  group: '👥',
  utility: '🛠️',
  owner: '👑',
  misc: '📦'
};

cmd({
  pattern: 'menu',
  alias: ['commands', 'cmdlist'],
  desc: 'Show all available Sierra MD commands',
  category: 'main',
  filename: __filename
}, async (conn, mek, m, { from, reply }) => {
  try {
    const prefix = config.PREFIX || '.';
    const visible = commands.filter(command =>
      command.pattern && !command.dontAddCommandList
    );
    const grouped = new Map();

    for (const command of visible) {
      const category = String(command.category || 'misc').toLowerCase();
      if (!grouped.has(category)) grouped.set(category, []);
      grouped.get(category).push(command);
    }

    const categories = [
      ...CATEGORY_ORDER.filter(category => grouped.has(category)),
      ...[...grouped.keys()].filter(category => !CATEGORY_ORDER.includes(category)).sort()
    ];

    const lines = [
      '╭━━━━━━━━━━━━━━━━━━━━━━╮',
      '┃ 🤖 *SIERRA MD*',
      '┃ ⚡ Status: ONLINE',
      '┃ 🔖 Prefix: ' + prefix,
      '┃ 📚 Commands: ' + visible.length,
      '╰━━━━━━━━━━━━━━━━━━━━━━╯',
      '',
      '👋 _Welcome! Here are your commands:_',
      ''
    ];

    for (const category of categories) {
      const entries = grouped.get(category).sort((a, b) =>
        a.pattern.localeCompare(b.pattern)
      );
      lines.push('╭─〔 ' + (CATEGORY_ICONS[category] || '📦') + ' *' + category.toUpperCase() + '* 〕');
      for (const entry of entries) {
        lines.push('│ ▫️ *' + prefix + entry.pattern + '*');
        if (entry.desc) lines.push('│   _' + entry.desc + '_');
      }
      lines.push('╰────────────────────');
      lines.push('');
    }

    lines.push('💡 _Tip: use ' + prefix + 'help or ' + prefix + 'menu to explore commands._');
    lines.push('🚀 _Powered by Sierra Tech_');

    // Split only between lines so WhatsApp never receives a truncated menu.
    const chunks = [];
    let chunk = '';
    for (const line of lines) {
      if (chunk.length + line.length + 1 > 3200 && chunk) {
        chunks.push(chunk);
        chunk = '';
      }
      chunk += (chunk ? '\n' : '') + line;
    }
    if (chunk) chunks.push(chunk);

    for (const part of chunks) {
      await conn.sendMessage(from, { text: part }, { quoted: mek });
    }
  } catch (error) {
    console.error('[Menu Error]', error?.stack || error);
    await reply('❌ Could not build the menu: ' + (error?.message || 'unknown error'));
  }
});
