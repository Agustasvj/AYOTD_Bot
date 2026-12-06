const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const config = require('../config');

const supabase = createClient(config.supabaseUrl, config.supabaseServiceKey, {
  auth: { autoRefreshToken: false, persistSession: false }
});

const conversations = new Map();
const processedMessageIds = new Set();
const MAX_QUANTITY = 30;
const MAX_CART_LINES = 20;

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function senderPhone(message) {
  const candidates = [
    message.key?.senderPn,
    message.key?.participantPn,
    message.key?.remoteJidAlt,
    message.key?.participantAlt,
    message.key?.participant,
    message.key?.remoteJid
  ].filter(Boolean);
  const jid = candidates.find((value) => /@(s\.whatsapp\.net|c\.us)$/.test(String(value)));
  return jid ? digits(String(jid).split('@')[0].split(':')[0]) : '';
}

// Customers are identified by phone number. Newer WhatsApp accounts arrive as @lid ids; remember
// which phone number each @lid belongs to so a message that lacks it is still the same customer.
const lidToPhone = new Map();
async function resolveSender(socket, message) {
  const direct = senderPhone(message);
  const jid = message.key?.remoteJid;
  const isLid = typeof jid === 'string' && /@lid$/.test(jid);
  if (direct) {
    if (isLid) lidToPhone.set(jid, direct);
    return direct;
  }
  if (!isLid) return '';
  if (lidToPhone.has(jid)) return lidToPhone.get(jid);
  try {
    const pn = await socket?.signalRepository?.lidMapping?.getPNForLID?.(jid);
    const resolved = digits(String(pn || '').split('@')[0].split(':')[0]);
    if (resolved) {
      lidToPhone.set(jid, resolved);
      return resolved;
    }
  } catch (error) {
    // mapping not available in this Baileys build
  }
  return '';
}

// A tapped button arrives as an interactive response carrying the id we gave the button.
function interactiveReplyId(content) {
  const response = content?.interactiveResponseMessage;
  const flow = response?.nativeFlowResponseMessage;
  if (flow?.paramsJson) {
    try {
      const params = JSON.parse(flow.paramsJson);
      const id = String(params.id || params.selectedId || params.row_id || params.title || params.display_text || '').trim();
      if (id) return id;
    } catch (error) {
      // fall through to the visible text
    }
  }
  return String(response?.body?.text || '').trim();
}

function messageText(message) {
  const content = message.message || {};
  return String(
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedId ||
    interactiveReplyId(content) ||
    ''
  ).trim();
}

function money(value) {
  return `KSh ${Number(value).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function reply(socket, jid, text, quoted) {
  return socket.sendMessage(jid, { text }, quoted ? { quoted } : {});
}

async function getLiveMenu() {
  const { data, error } = await supabase
    .from('menu_items')
    .select('id, name, description, price, category_id, categories(name)')
    .eq('is_active', true)
    .eq('is_available', true)
    .order('name', { ascending: true });

  if (error) throw new Error(`Could not load the live AYOTD menu: ${error.message}`);
  return (data || []).map((item) => ({
    ...item,
    price: Number(item.price),
    category: item.categories?.name || 'Meals'
  }));
}

function menuMessage(items) {
  if (!items.length) {
    return '🍽️ *AYOTD Menu*\n\nThere are no items available right now. Please check again shortly.';
  }

  const groups = new Map();
  items.forEach((item, index) => {
    const category = item.category || 'Meals';
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push({ ...item, number: index + 1 });
  });

  const lines = ['🍽️ *AYOTD MENU*', '_Freshly updated from our kitchen_', ''];
  for (const [category, entries] of groups) {
    lines.push(`*— ${category} —*`);
    for (const item of entries) {
      lines.push(`*#${item.number} ${item.name}* — ${money(item.price)}`);
      if (item.description) lines.push(`  _${item.description}_`);
    }
    lines.push('');
  }
  lines.push('Choose several items in one message, e.g. *2x #1, #3*.');
  lines.push('To change a quantity, send *qty 1 3* (menu item #1, quantity 3).');
  lines.push('Type *cart* to review your basket or *done* to continue.');
  return lines.join('\n');
}

function newConversation() {
  return {
    items: new Map(),
    step: 'cart',
    customerName: '',
    fulfilment: 'DELIVERY',
    address: '',
    notes: '',
    payment: ''
  };
}

// ---------------------------------------------------------------------------
// Conversation state
// A customer's basket and checkout progress are kept in memory AND saved to the
// shared Supabase database, so a bot restart or redeploy no longer throws away a
// half-finished order. If the table does not exist yet, the bot keeps working
// exactly as before (in memory only) and logs one warning.
// ---------------------------------------------------------------------------
const CONVERSATION_TABLE = 'whatsapp_conversations';
const CONVERSATION_TTL_MS = 12 * 60 * 60 * 1000; // forget baskets idle for 12 hours
const CONVERSATION_STEPS = ['cart', 'name', 'address', 'notes', 'payment', 'confirm'];
let persistenceDisabled = false;

function serializeState(state) {
  return { ...state, items: [...state.items.entries()] };
}

function deserializeState(raw, updatedAt) {
  if (!raw || typeof raw !== 'object') return null;
  const items = new Map();
  for (const entry of Array.isArray(raw.items) ? raw.items : []) {
    const line = Array.isArray(entry) ? entry[1] : null;
    if (line && line.id && Number.isFinite(Number(line.price)) && Number(line.quantity) >= 1) {
      items.set(line.id, { id: line.id, name: String(line.name || ''), price: Number(line.price), quantity: Number(line.quantity) });
    }
  }
  return {
    ...newConversation(),
    ...raw,
    items,
    step: CONVERSATION_STEPS.includes(raw.step) ? raw.step : 'cart',
    updatedAt
  };
}

function isTransientError(error) {
  const message = (error && error.message) || String(error);
  return /fetch failed|network|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|\b50[234]\b/i.test(message);
}

// Returns 'transient' for a temporary hiccup (try again) or 'permanent' when saving cannot work
// (table missing, no permission...). Permanent problems switch saving off and keep the bot running
// in memory only, with one clear warning.
function persistenceProblem(action, error) {
  const message = (error && error.message) || String(error);
  if (isTransientError(error)) {
    console.warn('[AYOTD] Conversation ' + action + ' failed (temporary): ' + message);
    return 'transient';
  }
  if (!persistenceDisabled) {
    persistenceDisabled = true;
    console.warn('[AYOTD] Conversation saving is OFF (' + action + ': ' + message + '). ' +
      'Baskets will be lost when the bot restarts. If the table is missing, run docs/whatsapp_conversations.sql in Supabase.');
  }
  return 'permanent';
}

async function verifyConversationStore() {
  try {
    const { error } = await supabase.from(CONVERSATION_TABLE).select('phone').limit(1);
    if (error) { persistenceProblem('check', error); return; }
    console.log('[AYOTD] Conversation saving: ON (baskets survive restarts)');
  } catch (error) {
    persistenceProblem('check', error);
  }
}

async function loadConversation(phone) {
  const cached = conversations.get(phone);
  if (cached) {
    if (Date.now() - (cached.updatedAt || 0) <= CONVERSATION_TTL_MS) return cached;
    await clearConversation(phone);
    return null;
  }
  if (persistenceDisabled) return null;
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const { data, error } = await supabase
        .from(CONVERSATION_TABLE)
        .select('state, updated_at')
        .eq('phone', phone)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const updatedAt = new Date(data.updated_at).getTime();
      if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > CONVERSATION_TTL_MS) {
        await clearConversation(phone);
        return null;
      }
      const state = deserializeState(data.state, updatedAt);
      if (state) conversations.set(phone, state);
      return state;
    } catch (error) {
      lastError = error;
      if (persistenceProblem('load', error) === 'permanent') return null;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  // A temporary database problem must never be mistaken for "no basket" - that would silently
  // empty the customer's basket. Ask them to try again instead.
  throw new Error('Conversation store temporarily unavailable: ' + ((lastError && lastError.message) || 'unknown'));
}

async function saveConversation(phone, state) {
  state.updatedAt = Date.now();
  conversations.set(phone, state);
  if (persistenceDisabled) return;
  try {
    const { error } = await supabase.from(CONVERSATION_TABLE).upsert(
      { phone, state: serializeState(state), updated_at: new Date(state.updatedAt).toISOString() },
      { onConflict: 'phone' }
    );
    if (error) persistenceProblem('save', error);
  } catch (error) {
    persistenceProblem('save', error);
  }
}

async function clearConversation(phone) {
  conversations.delete(phone);
  if (persistenceDisabled) return;
  try {
    const { error } = await supabase.from(CONVERSATION_TABLE).delete().eq('phone', phone);
    if (error) persistenceProblem('clear', error);
  } catch (error) {
    persistenceProblem('clear', error);
  }
}

// Handle one customer's messages strictly one after another. Without this, a quick
// "1" followed by "done" could be processed side by side and "done" would see an
// empty basket while the menu was still loading.
const phoneQueues = new Map();
function runForPhone(phone, task) {
  const previous = phoneQueues.get(phone) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  phoneQueues.set(phone, next);
  next.catch(() => {}).then(() => {
    if (phoneQueues.get(phone) === next) phoneQueues.delete(phone);
  });
  return next;
}

// Words that are commands, never a real name or address.
const RESERVED_ANSWERS = new Set(['done', 'checkout', 'confirm', 'back', 'skip', 'none', 'yes', 'no', 'edit', 'cart', 'basket', 'menu', 'help', 'track', 'cancel']);

// Plain hello-style greetings only (used to recognise "hi" in the middle of checkout).
const CORE_GREETING_PATTERN = /^(?:h+i+|he+y+|he+l+o+|ha+l+o+)[\s!.?]*$/i;

// True when a message is made up only of menu choices, e.g. "2x #1, #3", "1 and 3",
// "option 2" or "I want 1 please". Free text with other words is not a selection.
const SELECTION_FILLER = /\b(?:i|want|would|like|to|order|add|get|give|me|please|pls|plz|and|with|also|the|a|some|number|no|option|options|item|items|choice|meal|meals|of)\b/gi;
function looksLikeSelection(text) {
  return text.toLowerCase().replace(SELECTION_FILLER, ' ').replace(/[\d#*,;&+.\sx-]/g, '').length === 0;
}

function cartSummary(state, fee = 0, withHints = true) {
  const lines = ['🧺 *YOUR BASKET*', ''];
  let subtotal = 0;
  for (const line of state.items.values()) {
    const amount = line.price * line.quantity;
    subtotal += amount;
    lines.push(`• ${line.quantity} × ${line.name} — ${money(amount)}`);
  }
  const deliveryFee = fee;
  lines.push('', `Subtotal: ${money(subtotal)}`);
  lines.push(`Delivery: ${money(deliveryFee)}`);
  lines.push(`*Estimated total: ${money(subtotal + deliveryFee)}*`, '');
  if (withHints) {
    lines.push('Add more items by sending their menu numbers/names.');
    lines.push('Change a quantity with *qty 1 3*, or remove an item with *remove 1*.');
    lines.push('Type *done* when you are ready to check out.');
  }
  return lines.join('\n').trimEnd();
}

// Tidy up how customers type: "1." / "2)" -> 1 / 2, keycap emoji 1️⃣ -> 1, invisible characters removed.
function normalizeSelectionText(text) {
  return String(text || '')
    .replace(/[\u200B-\u200F\uFEFF]/g, '')
    .replace(/(\d)\uFE0F?\u20E3/g, '$1')
    .replace(/(\d+)[.)](?=\s|,|;|$)/g, '$1');
}

function parseSelections(rawText, menu) {
  const text = normalizeSelectionText(rawText);
  const selections = new Map();
  const input = text.toLowerCase();
  const SEPARATORS = /[,;\n&+]|\band\b/;
  const escapeName = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // 1) Exact product-name mentions, optionally prefixed with a quantity.
  let residue = input;
  for (const item of menu) {
    const escaped = escapeName(item.name.toLowerCase());
    const expression = new RegExp(`(?:^|[,;]|\\b)(\\d+)\\s*(?:x|\\*)?\\s*${escaped}\\b|${escaped}\\b`, 'i');
    if (expression.test(input) && !selections.has(item.id)) {
      const prefix = input.match(new RegExp(`(\\d+)\\s*(?:x|\\*)?\\s*${escaped}\\b`, 'i'));
      selections.set(item.id, { item, quantity: Math.min(MAX_QUANTITY, Number(prefix?.[1] || 1)) });
    }
    residue = residue.replace(new RegExp(`(?:\\d+\\s*(?:x|\\*)?\\s*)?${escaped}\\b`, 'gi'), ' , ');
  }

  // 2) Numbered menu selections: #2, 2, 2x #2, 2*2. Bare numbers only count inside a part of the
  // message that is purely a selection ("2x #1", "option 3", "I want 1 please"). Free text such as an
  // address ("Hall 4, Room 218") must never be mistaken for menu items.
  const numberedSelection = /(\d+)\s*(?:x|\*)\s*#?(\d+)\b|#(\d+)\b|(?:^|[,;\s])(\d+)(?=$|[,;\s])/gi;
  for (const segment of residue.split(SEPARATORS)) {
    if (!segment.trim() || !looksLikeSelection(segment)) continue;
    for (const match of segment.matchAll(numberedSelection)) {
      const quantity = match[1] ? Number(match[1]) : 1;
      const number = Number(match[2] || match[3] || match[4]);
      if (number >= 1 && number <= menu.length && quantity >= 1 && quantity <= MAX_QUANTITY) {
        const item = menu[number - 1];
        const previous = selections.get(item.id)?.quantity || 0;
        selections.set(item.id, { item, quantity: Math.min(MAX_QUANTITY, previous + quantity) });
      }
    }
  }

  // 3) Partial names, e.g. "chapati" for "Chapati Madondo". If several dishes fit, ask which one
  // instead of guessing.
  const ambiguous = [];
  for (const raw of input.split(SEPARATORS)) {
    let segment = raw.trim();
    if (!segment) continue;
    let quantity = 1;
    const lead = segment.match(/^(\d+)\s*(?:x|\*)?\s*(.*)$/);
    const trail = segment.match(/^(.*?)\s*(?:x|\*)\s*(\d+)$/);
    if (lead && lead[2]) { quantity = Number(lead[1]); segment = lead[2]; }
    else if (trail && trail[1]) { quantity = Number(trail[2]); segment = trail[1]; }
    if (!(quantity >= 1 && quantity <= MAX_QUANTITY)) quantity = 1;
    const query = segment.replace(SELECTION_FILLER, ' ').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (query.length < 3 || /^\d+$/.test(query)) continue;
    const words = query.split(' ');
    const matches = menu.filter((item) => {
      const nameWords = item.name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      return words.every((word) => nameWords.some((nameWord) => nameWord.startsWith(word)));
    });
    if (matches.length === 1) {
      if (!selections.has(matches[0].id)) selections.set(matches[0].id, { item: matches[0], quantity });
    } else if (matches.length > 1 && !matches.some((item) => selections.has(item.id))) {
      ambiguous.push({ query, matches: matches.slice(0, 5) });
    }
  }

  const result = [...selections.values()];
  result.ambiguous = ambiguous;
  return result;
}

// Echo customer text safely inside a reply (no WhatsApp formatting characters, short).
function plainEcho(text) {
  return String(text).replace(/[*_~`]/g, '').trim().slice(0, 40);
}

function ambiguityMessage(ambiguous, menu) {
  const lines = [];
  for (const { query, matches } of ambiguous) {
    lines.push(`Which "${plainEcho(query)}" would you like?`);
    for (const item of matches) lines.push(`• *#${menu.indexOf(item) + 1}* ${item.name} — ${money(item.price)}`);
    lines.push('');
  }
  lines.push(`Reply with the number, for example *${menu.indexOf(ambiguous[0].matches[0]) + 1}*.`);
  return lines.join('\n');
}

function unrecognisedMessage(text, menu, state) {
  if (state.items.size) {
    return `🤔 I didn't catch that.\n\nYour basket has ${state.items.size} ${state.items.size === 1 ? 'item' : 'items'}. Reply *done* to check out, or send a menu number (1–${menu.length}) to add more. Type *menu* to see the list.`;
  }
  const example = menu[0] ? `*1* or *${menu[0].name}*` : '*1*';
  return `🤔 I couldn't match "${plainEcho(text)}" to a menu item.\n\nReply with a number from 1 to ${menu.length}, for example ${example}. Type *menu* to see the list.`;
}

function addSelections(state, selections) {
  for (const { item, quantity } of selections) {
    const existing = state.items.get(item.id);
    if (!existing && state.items.size >= MAX_CART_LINES) continue;
    state.items.set(item.id, {
      id: item.id,
      name: item.name,
      price: item.price,
      quantity: Math.min(MAX_QUANTITY, (existing?.quantity || 0) + quantity)
    });
  }
}

function orderCode() {
  return `AYOTD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

async function createOrder(phone, state) {
  const items = [...state.items.values()];
  if (!items.length) throw new Error('Your basket is empty.');

  // Re-read every selected product immediately before checkout. This prevents
  // stale prices or products that were disabled after the customer added them.
  const ids = items.map((item) => item.id);
  const { data: liveItems, error: menuError } = await supabase
    .from('menu_items')
    .select('id, name, price, is_active, is_available')
    .in('id', ids)
    .eq('is_active', true)
    .eq('is_available', true);

  if (menuError) throw new Error(`Could not verify the current menu: ${menuError.message}`);
  if (!liveItems || liveItems.length !== ids.length) {
    throw new Error('One or more items in your basket are no longer available.');
  }

  const currentById = new Map(liveItems.map((item) => [item.id, item]));
  let subtotal = 0;
  const orderLines = items.map((line) => {
    const current = currentById.get(line.id);
    if (!current) throw new Error(`${line.name} is no longer available.`);
    const unitPrice = Number(current.price);
    const lineSubtotal = unitPrice * line.quantity;
    subtotal += lineSubtotal;
    return {
      menu_item_id: current.id,
      item_name: current.name,
      quantity: line.quantity,
      unit_price: unitPrice,
      subtotal: lineSubtotal
    };
  });

  if (!state.address || state.address.trim().length < 4) {
    throw new Error('Please provide a delivery address before placing your order.');
  }
  const deliveryFee = config.deliveryFee;
  const total = subtotal + deliveryFee;
  const { data: customer, error: customerError } = await supabase
    .from('customers')
    .upsert({ phone, full_name: state.customerName }, { onConflict: 'phone' })
    .select('id')
    .single();

  if (customerError || !customer) {
    throw new Error(`Could not save customer details: ${customerError?.message || 'unknown database error'}`);
  }

  const orderNumber = orderCode();
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .insert({
      order_number: orderNumber,
      customer_id: customer.id,
      source: 'WHATSAPP_DM',
      status: 'PENDING',
      fulfilment_type: 'DELIVERY',
      delivery_address: state.address.trim(),
      instructions: state.notes || null,
      subtotal,
      delivery_fee: deliveryFee,
      total_amount: total,
      payment_status: 'PENDING'
    })
    .select('id, order_number')
    .single();

  if (orderError || !order) {
    throw new Error(`Could not create your order: ${orderError?.message || 'unknown database error'}`);
  }

  try {
    const { error: itemsError } = await supabase.from('order_items').insert(
      orderLines.map((line) => ({ ...line, order_id: order.id }))
    );
    if (itemsError) throw itemsError;

    const { error: historyError } = await supabase.from('order_status_history').insert({
      order_id: order.id,
      old_status: null,
      new_status: 'PENDING',
      note: 'Order placed through AYOTD WhatsApp bot'
    });
    if (historyError) throw historyError;

    if (total > 0) {
      const { error: paymentError } = await supabase.from('payments').insert({
        order_id: order.id,
        method: state.payment,
        amount: total,
        status: 'PENDING'
      });
      if (paymentError) throw paymentError;
    }
  } catch (error) {
    // Do not leave an order that has no items or payment record.
    await supabase.from('orders').delete().eq('id', order.id);
    throw new Error(`Order could not be completed and was rolled back: ${error.message}`);
  }

  return { orderNumber: order.order_number, subtotal, deliveryFee, total };
}

async function trackOrder(socket, jid, phone, text, quoted) {
  const match = text.match(/AYOTD-[A-Z0-9-]+/i);
  let query = supabase
    .from('orders')
    .select('id, order_number, status, payment_status, total_amount, fulfilment_type, delivery_address, created_at, customers!inner(phone), order_items(item_name, quantity)')
    .eq('customers.phone', phone)
    .order('created_at', { ascending: false })
    .limit(5);

  if (match) query = query.eq('order_number', match[0].toUpperCase());
  const { data, error } = await query;
  if (error) throw new Error(`Could not retrieve order status: ${error.message}`);
  if (!data?.length) {
    return say(socket, jid, phone, quoted, {
      text: match
        ? 'I could not find that order under this WhatsApp number. Please check the order code.'
        : 'No recent orders were found for this WhatsApp number yet. Tap below to order.',
      buttons: [btn('menu', '🍽️ Browse Menu')],
      plain: match
        ? 'I could not find that order under this WhatsApp number. Please check the order code.'
        : 'No recent orders were found for this WhatsApp number. Type *menu* to order.'
    });
  }

  const order = data[0];
  const labels = {
    PENDING: '⏳ Awaiting kitchen confirmation',
    ACCEPTED: '👨‍🍳 Accepted by the kitchen',
    PREPARING: '🔥 Being prepared',
    READY: '✅ Ready for collection',
    OUT_FOR_DELIVERY: '🛵 Out for delivery',
    COMPLETED: '🎉 Completed',
    CANCELLED: '❌ Cancelled',
    REJECTED: '❌ Rejected',
    DELIVERY_FAILED: '⚠️ Delivery issue'
  };
  const lines = [
    `📦 *ORDER ${order.order_number}*`,
    `Status: *${labels[order.status] || order.status}*`,
    `Payment: ${order.payment_status}`,
    `Total: *${money(order.total_amount)}*`,
    '',
    ...(order.order_items || []).map((item) => `• ${item.quantity} × ${item.item_name}`),
    order.delivery_address ? `\nDelivery: ${order.delivery_address}` : ''
  ].filter(Boolean);
  if (config.appUrl) lines.push('', `Track online: ${config.appUrl}/track?order=${encodeURIComponent(order.order_number)}`);
  return reply(socket, jid, lines.join('\n'), quoted);
}

async function cancelOrder(socket, jid, phone, text, quoted) {
  const match = text.match(/AYOTD-[A-Z0-9-]+/i);
  let query = supabase
    .from('orders')
    .select('id, order_number, status, customers!inner(phone)')
    .eq('customers.phone', phone)
    .eq('status', 'PENDING')
    .order('created_at', { ascending: false })
    .limit(1);
  if (match) query = query.eq('order_number', match[0].toUpperCase());

  const { data, error } = await query;
  if (error) throw new Error(`Could not check your order: ${error.message}`);
  const order = data?.[0];
  if (!order) {
    return reply(socket, jid, 'I could not find a pending order linked to this WhatsApp number. Orders already accepted by the kitchen must be cancelled by the team.', quoted);
  }

  const { data: updated, error: updateError } = await supabase
    .from('orders')
    .update({ status: 'CANCELLED', cancellation_reason: 'Customer cancellation via WhatsApp' })
    .eq('id', order.id)
    .eq('status', 'PENDING')
    .select('id')
    .maybeSingle();

  if (updateError || !updated) {
    throw new Error('That order could not be cancelled. It may already have been accepted by the kitchen.');
  }

  await supabase.from('order_status_history').insert({
    order_id: order.id,
    old_status: 'PENDING',
    new_status: 'CANCELLED',
    note: 'Cancelled by customer via WhatsApp'
  });
  return reply(socket, jid, `Order *${order.order_number}* has been cancelled.`, quoted);
}

// Greetings that open the welcome message. Stretched spellings are covered
// (hi, hii, hiii, hey, heey, heeey, hello, hallo, hellooo, yooo...), plus a few
// common Swahili/Sheng and chat greetings. Only the whole message may match, so
// ordinary sentences are never mistaken for a greeting.
const GREETING_PATTERN = new RegExp(
  '^(?:' + [
    'h+i+', 'hi+ya+', 'he+y+', 'he+l+o+', 'ha+l+o+', 'hu+l+o+', 'hola', 'howdy', 'yo+',
    'wa+[sz]+u+p+', 'what[\'’]?s\\s?up', 'sup', 'whatsup',
    'habari', 'jambo', 'hujambo', 'mambo', 'niaje', 'sasa', 'vipi', 'poa',
    'good\\s(?:morning|afternoon|evening)', 'start', 'food', 'order'
  ].join('|') + ')[\\s!.?]*$',
  'i'
);

// ---------------------------------------------------------------------------
// Tap-to-answer buttons
// For a customer whose phone shows buttons, every step is a short message with buttons underneath and
// nothing telling them to type (typing numbers or words still works quietly). Only when buttons are
// switched off (AYOTD_BUTTONS=off), fail to send, or turn out to be invisible on that customer's phone
// does the bot fall back to the plain-text version with typed instructions.
// Button ids carry BUTTON_PREFIX (default "ayotd:") so they can never be mistaken for another bot's.
// ---------------------------------------------------------------------------
const BUTTONS_ENABLED = String(process.env.AYOTD_BUTTONS || 'on').toLowerCase() !== 'off';
const BUTTON_PREFIX = config.buttonPrefix || 'ayotd:';
const BUTTON_TIMEOUT_MS = 8000;
const BUTTONS_BROKEN_MS = 24 * 60 * 60 * 1000;
const HIDDEN_WINDOW_MS = 3 * 60 * 1000;
const MENU_CHUNK = 3;              // WhatsApp allows at most three buttons per message
const MAX_MENU_BUTTON_ITEMS = 45;  // keeps a very long menu from flooding the chat
const buttonTaps = new Set();      // customers whose phones answered a button
const buttonsSentAt = new Map();   // customer -> when we last sent them buttons
const buttonsBroken = new Map();   // customer -> time until which only plain text is used

// Ids from earlier versions of the bot (old chat bubbles can still be tapped).
const LEGACY_BUTTON_IDS = new Set(['menu', 'basket', 'track', 'done', 'cancel', 'confirm', 'skip', 'back', '1', '2', 'mpesa', 'cash',
  'ayotd_menu', 'ayotd_basket', 'ayotd_track', 'browse_menu', 'view_basket']);
const COMMAND_WORDS = new Set(['menu', 'basket', 'cart', 'track', 'done', 'checkout', 'help', 'cancel', 'confirm', 'skip', 'back', '1', '2', 'mpesa', 'm-pesa', 'cash']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function btn(action, label) {
  return { id: BUTTON_PREFIX + action, label };
}

function buttonsAllowed(phone) {
  if (!BUTTONS_ENABLED || !phone) return false;
  const until = buttonsBroken.get(phone);
  if (until && until > Date.now()) return false;
  if (until) buttonsBroken.delete(phone);
  return true;
}

// Short button text (WhatsApp shows about 20 characters).
function shortLabel(prefix, name) {
  const room = 20 - [...prefix].length;
  const clean = String(name).trim();
  return prefix + ([...clean].length > room ? [...clean].slice(0, room - 1).join('').trimEnd() + '…' : clean);
}

async function sendButtonMessage(socket, jid, text, buttons, phone) {
  let timer;
  try {
    const send = socket.sendMessage(jid, {
      text,
      footer: 'AYOTD • Fresh food, easy ordering',
      interactiveButtons: buttons.map((button) => ({
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({ display_text: shortLabel('', button.label), id: button.id })
      }))
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out after ' + BUTTON_TIMEOUT_MS / 1000 + ' seconds')), BUTTON_TIMEOUT_MS);
    });
    await Promise.race([send, timeout]);
    if (phone) buttonsSentAt.set(phone, Date.now());
    return true;
  } catch (error) {
    console.warn('[AYOTD] Button message not sent (' + (error && error.message) + ')');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// One message. `text` + `buttons` for customers who see buttons; `plain` (the typed-instructions
// version) for everyone else and whenever the buttons cannot be sent.
async function say(socket, jid, phone, quoted, { text, buttons, plain }) {
  if (buttons && buttons.length && buttonsAllowed(phone)) {
    if (await sendButtonMessage(socket, jid, text, buttons, phone)) return true;
  } else if (!(buttons && buttons.length) && buttonsAllowed(phone)) {
    // A plain message in button mode (no buttons needed): use the button-mode wording.
    await reply(socket, jid, text, quoted);
    return false;
  }
  await reply(socket, jid, plain || text, quoted);
  return false;
}

// A customer who has never tapped a button but types a command-like word soon after we sent buttons
// most likely cannot see them, so they switch to the plain-text version.
function checkButtonsHidden(phone, lower, isTap) {
  if (isTap || !buttonsAllowed(phone) || buttonTaps.has(phone)) return;
  const sentAt = buttonsSentAt.get(phone);
  if (!sentAt || Date.now() - sentAt > HIDDEN_WINDOW_MS) return;
  if (GREETING_PATTERN.test(lower) || COMMAND_WORDS.has(lower)) {
    buttonsBroken.set(phone, Date.now() + BUTTONS_BROKEN_MS);
    buttonsSentAt.delete(phone);
    console.warn('[AYOTD] Buttons seem hidden for customer ...' + String(phone).slice(-4) + '; using plain text for them.');
  }
}

const welcomeButtons = () => [btn('menu', '🍽️ Browse Menu'), btn('basket', '🧺 My Basket'), btn('track', '📦 Track Order')];

async function showWelcomeMenu(socket, jid, quoted, phone) {
  return say(socket, jid, phone, quoted, {
    text: '👋 *Welcome to AYOTD!* 🍽️\n\nWhat would you like to do today? Tap a button below.',
    buttons: welcomeButtons(),
    plain:
      '👋 *Welcome to AYOTD!* 🍽️\n\n' +
      'What would you like to do today? Just reply with one of these:\n\n' +
      '🍽️ *menu* — browse the food\n' +
      '🧺 *basket* — view your basket\n' +
      '📦 *track* — track your order\n' +
      '❓ *help* — see everything I can do'
  });
}

// "Add" buttons for dishes, three to a message.
async function sendAddButtons(socket, jid, phone, items, heading) {
  for (let index = 0; index < items.length; index += MENU_CHUNK) {
    const chunk = items.slice(index, index + MENU_CHUNK);
    const body = [];
    if (index === 0 && heading) body.push(heading, '');
    for (const item of chunk) {
      body.push(`• *${item.name}* — ${money(item.price)}`);
      if (item.description) body.push(`  _${String(item.description).slice(0, 90)}_`);
    }
    const sent = await sendButtonMessage(socket, jid, body.join('\n'),
      chunk.map((item) => btn('add:' + item.id, shortLabel('➕ ', item.name))), phone);
    if (!sent) return false;
    await sleep(250);
  }
  return true;
}

async function showMenu(socket, jid, quoted, phone) {
  let menu;
  try {
    menu = await getLiveMenu();
  } catch (error) {
    console.error('[AYOTD] Menu lookup failed:', error.message);
    return reply(socket, jid, 'I cannot reach the live menu right now. Please try again shortly. No sample or outdated menu is being shown.', quoted);
  }
  if (!menu.length || !buttonsAllowed(phone)) return reply(socket, jid, menuMessage(menu), quoted);

  // Button menu: one message per three dishes, grouped by category, a ➕ button under each dish.
  const shown = menu.slice(0, MAX_MENU_BUTTON_ITEMS);
  const groups = new Map();
  for (const item of shown) {
    const category = item.category || 'Meals';
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push(item);
  }
  let first = true;
  for (const [category, entries] of groups) {
    for (let index = 0; index < entries.length; index += MENU_CHUNK) {
      const chunk = entries.slice(index, index + MENU_CHUNK);
      const heading = (first ? '🍽️ *AYOTD MENU*\nTap ➕ under a dish to add it. Tap again to add one more.\n\n' : '') +
        `*— ${category}${index ? ' (more)' : ''} —*`;
      first = false;
      if (!(await sendAddButtons(socket, jid, phone, chunk, heading))) {
        // Buttons failed part-way: send the complete plain-text menu so nobody is left without one.
        return reply(socket, jid, menuMessage(menu), quoted);
      }
    }
  }
  const more = menu.length > shown.length ? `\n_Showing the first ${shown.length} dishes._` : '';
  await sendButtonMessage(socket, jid, '🧺 Done choosing? Tap below.' + more, [btn('basket', '🧺 View Basket'), btn('done', '✅ Done')], phone);
}

const BASKET_HINT = 'Type *done* to check out, *menu* to add more, or *qty 1 3* / *remove 1* to change an item.';

// The basket, with what-to-do-next buttons.
async function sendBasket(socket, jid, phone, state, quoted, extra = '') {
  const summary = cartSummary(state, config.deliveryFee, false);
  const body = extra ? `${summary}\n\n${extra}` : summary;
  return say(socket, jid, phone, quoted, {
    text: body,
    buttons: [btn('done', '✅ Done'), btn('menu', '🍽️ Menu'), btn('edititems', '✏️ Edit items')],
    plain: `${body}\n\n${BASKET_HINT}`
  });
}

function emptyBasket(socket, jid, phone, quoted) {
  return say(socket, jid, phone, quoted, {
    text: 'Your basket is empty. Tap below to pick something tasty.',
    buttons: [btn('menu', '🍽️ Browse Menu')],
    plain: 'Your basket is empty. Type *menu* to browse available food.'
  });
}

// One basket line with + / − buttons.
function sendEditLine(socket, jid, phone, state, line) {
  const subtotal = [...state.items.values()].reduce((sum, item) => sum + item.price * item.quantity, 0);
  return sendButtonMessage(socket, jid,
    `*${line.name}* × ${line.quantity} — ${money(line.price * line.quantity)}\n🧺 Basket total: ${money(subtotal)}`,
    [btn('dec:' + line.id, '➖ One less'), btn('inc:' + line.id, '➕ One more'), btn('done', '✅ Done')], phone);
}

function confirmSummary(phone, state) {
  const subtotal = [...state.items.values()].reduce((sum, item) => sum + item.price * item.quantity, 0);
  const delivery = config.deliveryFee;
  return [
    '🧾 *PLEASE CONFIRM YOUR ORDER*',
    '',
    ...[...state.items.values()].map((item) => `• ${item.quantity} × ${item.name} — ${money(item.price * item.quantity)}`),
    '',
    `Name: ${state.customerName}`,
    `WhatsApp: +${phone}`,
    `Delivery address: ${state.address}`,
    state.notes ? `Notes: ${state.notes}` : '',
    `Payment: ${state.payment}`,
    `Subtotal: ${money(subtotal)}`,
    `Delivery: ${money(delivery)}`,
    `*TOTAL: ${money(subtotal + delivery)}*`
  ].filter(Boolean).join('\n');
}

// Asks the question for whatever checkout step the customer is on.
async function promptStep(socket, jid, phone, quoted, state) {
  switch (state.step) {
    case 'name':
      return reply(socket, jid, 'What name should we put on the order?', quoted);
    case 'address':
      return reply(socket, jid, '📍 Where should we deliver your order? Send your building/hostel, room number and any useful directions.', quoted);
    case 'notes':
      return say(socket, jid, phone, quoted, {
        text: 'Any special instructions for your order? Type them below, or tap Skip.',
        buttons: [btn('skip', '⏭️ Skip')],
        plain: 'Any special instructions? Reply with them, or type *skip*.'
      });
    case 'payment':
      return say(socket, jid, phone, quoted, {
        text: 'How would you like to pay?',
        buttons: [btn('mpesa', '📱 M-Pesa'), btn('cash', '💵 Cash')],
        plain: 'How would you like to pay? Reply *1* for M-Pesa or *2* for Cash.'
      });
    case 'confirm': {
      const summary = confirmSummary(phone, state);
      return say(socket, jid, phone, quoted, {
        text: summary + '\n\nReady to place your order?',
        buttons: [btn('confirm', '✅ Confirm order'), btn('back', '⬅️ Back'), btn('cancel', '❌ Cancel')],
        plain: summary + '\n\nReply *CONFIRM* to place the order or *CANCEL* to clear the basket.'
      });
    }
    default:
      return say(socket, jid, phone, quoted, {
        text: 'Tap below to start.',
        buttons: [btn('menu', '🍽️ Browse Menu')],
        plain: 'Type *menu* to browse the food.'
      });
  }
}

// Which dish did they mean? (typed partial names only)
async function askWhichDish(socket, jid, phone, quoted, ambiguous, menu) {
  if (buttonsAllowed(phone)) {
    let ok = true;
    for (const { query, matches } of ambiguous) {
      ok = (await sendAddButtons(socket, jid, phone, matches, `Which *${plainEcho(query)}* would you like?`)) && ok;
    }
    if (ok) return;
  }
  return reply(socket, jid, ambiguityMessage(ambiguous, menu), quoted);
}

async function processIncomingMessage(socket, message) {
  const jid = message.key?.remoteJid;
  const id = message.key?.id;
  const phone = await resolveSender(socket, message);
  const text = messageText(message);
  if (!jid || !id || !text) return;
  if (!phone) {
    console.warn('[AYOTD] Could not resolve a phone-number JID for inbound customer message; remoteJid=' +
      String(jid) + '; keyFields=' + Object.keys(message.key || {}).join(','));
    return;
  }

  if (processedMessageIds.has(id)) return;
  processedMessageIds.add(id);
  if (processedMessageIds.size > 5000) processedMessageIds.delete(processedMessageIds.values().next().value);

  // A tap on one of our buttons arrives as the button's id. Ours start with BUTTON_PREFIX; anything
  // else belongs to another bot and is ignored.
  const content = message.message || {};
  const isTap = Boolean(content.interactiveResponseMessage || content.buttonsResponseMessage || content.listResponseMessage || content.templateButtonReplyMessage);
  let input = text.trim();
  if (isTap) {
    if (input.toLowerCase().startsWith(BUTTON_PREFIX.toLowerCase())) input = input.slice(BUTTON_PREFIX.length).trim();
    else if (!LEGACY_BUTTON_IDS.has(input.toLowerCase())) return;
    buttonTaps.add(phone);
    buttonsBroken.delete(phone);
    buttonsSentAt.delete(phone);
  }
  const lower = input.toLowerCase();
  const quoted = message;
  checkButtonsHidden(phone, lower, isTap);

  // Persist a lightweight inbound audit record. Duplicate IDs are ignored.
  await supabase.from('whatsapp_messages').upsert({
    external_message_id: id,
    sender_phone: phone,
    message_body: input,
    message_type: 'text',
    processing_status: 'PROCESSED',
    processed_at: new Date().toISOString()
  }, { onConflict: 'external_message_id', ignoreDuplicates: true }).then(({ error }) => {
    if (error) console.warn('WhatsApp audit log insert failed:', error.message);
  });

  if (GREETING_PATTERN.test(lower)) {
    const existing = await loadConversation(phone);
    if (!existing || existing.step === 'cart') {
      if (!existing) await saveConversation(phone, newConversation());
      return showWelcomeMenu(socket, jid, quoted, phone);
    }
    if (CORE_GREETING_PATTERN.test(lower)) {
      // Halfway through checkout: do not treat "hi" as a name or address, just carry on.
      await reply(socket, jid, '👋 Welcome back! We are in the middle of your order.', quoted);
      return promptStep(socket, jid, phone, quoted, existing);
    }
    // Anything else (for example a name like "Sasa") is the answer to the current question.
  }
  if (['menu', 'ayotd_menu', 'browse_menu'].includes(lower)) return showMenu(socket, jid, quoted, phone);
  if (['ayotd_basket', 'view basket', 'view_basket'].includes(lower)) {
    const state = (await loadConversation(phone)) || newConversation();
    if (!state.items.size) return emptyBasket(socket, jid, phone, quoted);
    return sendBasket(socket, jid, phone, state, quoted);
  }
  if (lower === 'help') {
    return say(socket, jid, phone, quoted, {
      text: '🍽️ I can help you order food, check your basket or track an order. Tap a button:',
      buttons: welcomeButtons(),
      plain: '*AYOTD WhatsApp Help*\n\n• *menu* — browse food\n• *cart* — view basket\n• *done* — checkout\n• *track* — track recent order\n• *cancel* — clear your current basket\n\nAdd several items at once, e.g. *2x #1, #3*. Set a quantity with *qty 1 3* or remove an item with *remove 1*. Checkout collects your name, delivery address and payment.'
    });
  }
  if (lower === 'track' || lower === 'ayotd_track' || lower.startsWith('track ')) {
    return trackOrder(socket, jid, phone, input, quoted);
  }
  if (lower === 'cancel' || lower.startsWith('cancel ')) {
    if (lower === 'cancel' && await loadConversation(phone)) {
      await clearConversation(phone);
      return say(socket, jid, phone, quoted, {
        text: 'Your basket has been cleared.',
        buttons: [btn('menu', '🍽️ Browse Menu')],
        plain: 'Your current basket has been cleared. Type *menu* to start again.'
      });
    }
    return cancelOrder(socket, jid, phone, input, quoted);
  }
  if (lower === 'menu') return showMenu(socket, jid, quoted, phone);

  const existingState = await loadConversation(phone);
  const resumed = Boolean(existingState);
  console.log('[AYOTD] customer ...' + String(phone).slice(-4) + ': "' + plainEcho(lower) + '" step=' + (existingState ? existingState.step : 'new') +
    ' basket=' + (existingState ? existingState.items.size : 0) + ' saving=' + (persistenceDisabled ? 'off' : 'on') +
    ' buttons=' + (buttonsAllowed(phone) ? 'on' : 'off'));
  let state = existingState || newConversation();

  // Taps on the per-dish and per-line buttons (never accepted as typed text).
  const rowTap = isTap ? input.match(/^(add|inc|dec):(.+)$/i) : null;
  if (rowTap) {
    const action = rowTap[1].toLowerCase();
    const itemId = rowTap[2].trim().toLowerCase();
    if (action === 'add') {
      let menu;
      try { menu = await getLiveMenu(); } catch (error) {
        console.error('[AYOTD] Menu lookup failed:', error.message);
        return reply(socket, jid, 'I could not reach the menu just now. Please tap the button again in a moment.', quoted);
      }
      const item = menu.find((entry) => String(entry.id).toLowerCase() === itemId);
      if (!item) {
        return say(socket, jid, phone, quoted, {
          text: 'Sorry, that dish is no longer available. Tap below to see the latest menu.',
          buttons: [btn('menu', '🍽️ Browse Menu')],
          plain: 'Sorry, that dish is no longer available. Type *menu* to see the latest menu.'
        });
      }
      if (!state.items.has(item.id) && state.items.size >= MAX_CART_LINES) {
        return reply(socket, jid, `Your basket already has ${MAX_CART_LINES} different dishes, which is the most I can take in one order.`, quoted);
      }
      addSelections(state, [{ item, quantity: 1 }]);
      await saveConversation(phone, state);
      const line = state.items.get(item.id);
      const subtotal = [...state.items.values()].reduce((sum, entry) => sum + entry.price * entry.quantity, 0);
      return say(socket, jid, phone, quoted, {
        text: `✅ *${item.name}* added — ${line.quantity} in your basket.\n🧺 ${state.items.size} ${state.items.size === 1 ? 'dish' : 'dishes'} • ${money(subtotal)}\n\nTap ➕ on any dish above to add more.`,
        buttons: [btn('done', '✅ Done'), btn('basket', '🧺 View Basket'), btn('menu', '🍽️ Menu')],
        plain: cartSummary(state, config.deliveryFee, false) + '\n\n' + BASKET_HINT
      });
    }
    // inc / dec on a basket line
    const line = [...state.items.values()].find((entry) => String(entry.id).toLowerCase() === itemId);
    if (!line) {
      return say(socket, jid, phone, quoted, {
        text: 'That dish is not in your basket any more.',
        buttons: [btn('basket', '🧺 View Basket'), btn('menu', '🍽️ Menu')],
        plain: 'That dish is not in your basket any more. Type *cart* to see your basket.'
      });
    }
    if (action === 'inc') {
      if (line.quantity >= MAX_QUANTITY) {
        await reply(socket, jid, `The most you can order of one dish is ${MAX_QUANTITY}.`, quoted);
      } else {
        line.quantity += 1;
      }
    } else if (line.quantity <= 1) {
      state.items.delete(line.id);
    } else {
      line.quantity -= 1;
    }
    await saveConversation(phone, state);
    if (!state.items.has(line.id)) {
      if (!state.items.size) return emptyBasket(socket, jid, phone, quoted);
      return say(socket, jid, phone, quoted, {
        text: `Removed *${line.name}* from your basket.`,
        buttons: [btn('done', '✅ Done'), btn('basket', '🧺 View Basket'), btn('menu', '🍽️ Menu')],
        plain: `Removed ${line.name}.`
      });
    }
    await sendEditLine(socket, jid, phone, state, line);
    return;
  }

  if (isTap && lower === 'edititems') {
    if (!state.items.size) return emptyBasket(socket, jid, phone, quoted);
    await reply(socket, jid, '✏️ Tap ➖ or ➕ to change how many of each you want. Tapping ➖ on the last one removes it.', quoted);
    for (const line of state.items.values()) {
      await sendEditLine(socket, jid, phone, state, line);
      await sleep(250);
    }
    return;
  }

  if (lower === 'cart' || lower === 'basket' || lower === 'view basket') {
    if (!state.items.size) return emptyBasket(socket, jid, phone, quoted);
    return sendBasket(socket, jid, phone, state, quoted);
  }

  const quantityMatch = lower.match(/^(?:qty|quantity|set)\s+#?(\d+)\s+(\d+)$/);
  const removeMatch = lower.match(/^(?:remove|delete)\s+#?(\d+)$/);
  if (quantityMatch || removeMatch) {
    const menuNumber = Number((quantityMatch || removeMatch)[1]);
    const menuQuantity = quantityMatch ? Number(quantityMatch[2]) : null;
    if (quantityMatch && (!Number.isInteger(menuQuantity) || menuQuantity < 1 || menuQuantity > MAX_QUANTITY)) {
      return reply(socket, jid, `Please choose a quantity between 1 and ${MAX_QUANTITY}.`, quoted);
    }
    try {
      const menu = await getLiveMenu();
      const item = menu[menuNumber - 1];
      if (!item) return reply(socket, jid, 'That menu number is not available. Type *menu* to see the current menu.', quoted);
      const existing = state.items.get(item.id);
      if (!existing) return reply(socket, jid, `${item.name} is not in your basket yet. Add it from the menu first.`, quoted);
      if (removeMatch) {
        state.items.delete(item.id);
      } else {
        state.items.set(item.id, { ...existing, quantity: menuQuantity });
      }
      await saveConversation(phone, state);
      return sendBasket(socket, jid, phone, state, quoted);
    } catch (error) {
      console.error('[AYOTD] Basket update failed:', error.message);
      return reply(socket, jid, 'I could not update your basket just now. Please try again.', quoted);
    }
  }

  if (state.step === 'name') {
    if (RESERVED_ANSWERS.has(lower)) return reply(socket, jid, 'Please type your name for the order.', quoted);
    if (input.length < 2 || input.length > 80) return reply(socket, jid, 'Please send your name (2–80 characters).', quoted);
    state.customerName = input;
    state.step = 'address';
    await saveConversation(phone, state);
    return promptStep(socket, jid, phone, quoted, state);
  }

  if (state.step === 'address') {
    if (RESERVED_ANSWERS.has(lower)) return reply(socket, jid, 'Please type your delivery location (building/hostel and room number).', quoted);
    if (input.length < 4 || input.length > 200) return reply(socket, jid, 'Please send a more complete delivery location (up to 200 characters).', quoted);
    state.address = input;
    state.step = 'notes';
    await saveConversation(phone, state);
    return promptStep(socket, jid, phone, quoted, state);
  }

  if (state.step === 'notes') {
    state.notes = lower === 'skip' || lower === 'none' ? '' : input.slice(0, 500);
    state.step = 'payment';
    await saveConversation(phone, state);
    return promptStep(socket, jid, phone, quoted, state);
  }

  if (state.step === 'payment') {
    if (/^(1|mpesa|m-pesa)$/i.test(input)) state.payment = 'MPESA';
    else if (/^(2|cash)$/i.test(input)) state.payment = 'CASH';
    else {
      await say(socket, jid, phone, quoted, { text: 'Please tap one of the buttons to choose how to pay.', plain: 'Please reply *1* for M-Pesa or *2* for Cash.' });
      return promptStep(socket, jid, phone, quoted, state).then(() => undefined);
    }
    state.step = 'confirm';
    await saveConversation(phone, state);
    return promptStep(socket, jid, phone, quoted, state);
  }

  if (state.step === 'confirm') {
    if (!/^(confirm|yes|place order)$/i.test(lower)) {
      if (/^(no|edit|back)$/i.test(lower)) {
        state.step = 'payment';
        await saveConversation(phone, state);
        return promptStep(socket, jid, phone, quoted, state);
      }
      await say(socket, jid, phone, quoted, { text: 'Please tap *Confirm order* to place it, or *Cancel* to clear your basket.', plain: 'Please reply *CONFIRM* to place the order, or *CANCEL* to clear it.' });
      return promptStep(socket, jid, phone, quoted, state).then(() => undefined);
    }

    try {
      const order = await createOrder(phone, state);
      await clearConversation(phone);

      // Notify the configured AYOTD owner/admin after the order is safely saved.
      const ownerJid = config.ownerNumbers[0] ? `${config.ownerNumbers[0]}@s.whatsapp.net` : null;
      if (ownerJid) {
        const ownerText = [
          '🛎️ *NEW AYOTD WHATSAPP ORDER*',
          `Order: *${order.orderNumber}*`,
          `Customer: ${state.customerName}`,
          `Phone: +${phone}`,
          `Delivery address: ${state.address}`,
          '',
          ...[...state.items.values()].map((item) => `• ${item.quantity} × ${item.name}`),
          `Total: *${money(order.total)}*`,
          `Payment: ${state.payment} (pending)`
        ].filter(Boolean).join('\n');
        await socket.sendMessage(ownerJid, { text: ownerText }).catch((error) => {
          console.warn('Could not send new-order notification to OWNER_NUMBERS:', error.message);
        });
      }

      const trackUrl = config.appUrl ? `\nTrack online: ${config.appUrl}/track?order=${encodeURIComponent(order.orderNumber)}` : '';
      const paymentLine = state.payment === 'MPESA'
        ? 'M-Pesa selected. The kitchen/team will follow up with payment instructions; no payment has been marked as received.'
        : 'Please pay cash to the delivery team.';
      const receipt = `✅ *ORDER RECEIVED — AYOTD*\n\nOrder: *${order.orderNumber}*\nTotal: *${money(order.total)}*\nStatus: Pending kitchen confirmation\n\n${paymentLine}${trackUrl}\n\nThanks for ordering with AYOTD! 🍽️`;
      await say(socket, jid, phone, quoted, { text: receipt, buttons: [btn('track', '📦 Track Order')], plain: receipt });
      return;
    } catch (error) {
      console.error('Order creation failed:', error?.stack || error);
      return say(socket, jid, phone, quoted, {
        text: `I could not place the order: ${error.message}\n\nYour basket is still here. Tap *Confirm order* to try again, or *Menu* to refresh it.`,
        buttons: [btn('confirm', '✅ Confirm order'), btn('menu', '🍽️ Menu')],
        plain: `I could not place the order: ${error.message}\n\nYour basket is still here. Type *menu* to refresh or *confirm* to try again.`
      });
    }
  }

  if (/^(done|checkout|check out|proceed|continue|next|finish|finished|pay)$/i.test(lower)) {
    if (!state.items.size) return emptyBasket(socket, jid, phone, quoted);
    state.step = 'name';
    await saveConversation(phone, state);
    return reply(socket, jid, 'Great! What name should we put on the order?', quoted);
  }

  if (/^(cart|basket)$/i.test(lower)) {
    if (!state.items.size) return emptyBasket(socket, jid, phone, quoted);
    return sendBasket(socket, jid, phone, state, quoted);
  }

  if (state.step === 'cart') {
    try {
      const menu = await getLiveMenu();
      if (!menu.length) return reply(socket, jid, 'There are no available menu items at the moment. Please try again later.', quoted);
      const selections = parseSelections(input, menu);
      const ambiguous = selections.ambiguous || [];
      if (!selections.length) {
        if (GREETING_PATTERN.test(lower)) return showMenu(socket, jid, quoted, phone);
        if (ambiguous.length) return askWhichDish(socket, jid, phone, quoted, ambiguous, menu);
        console.warn('[AYOTD] Unrecognised cart input: "' + plainEcho(input) + '" (menu items=' + menu.length +
          ', basket lines=' + state.items.size + ', resumed=' + resumed + ', customer=...' + String(phone).slice(-4) + ')');
        if (!resumed) {
          return say(socket, jid, phone, quoted, {
            text: "👋 I couldn't find an order in progress. If you were halfway through ordering, I may have been restarted and lost your basket — sorry about that! Tap below to start again.",
            buttons: [btn('menu', '🍽️ Browse Menu')],
            plain: "👋 I couldn't find an order in progress. Type *menu* to see the food and start an order.\n\nIf you were halfway through ordering, I may have been restarted and lost your basket — sorry about that! It only takes a minute to pick again."
          });
        }
        return say(socket, jid, phone, quoted, {
          text: "🤔 Sorry, I didn't catch that. Tap a button below to carry on.",
          buttons: state.items.size
            ? [btn('done', '✅ Done'), btn('menu', '🍽️ Menu'), btn('basket', '🧺 View Basket')]
            : welcomeButtons(),
          plain: unrecognisedMessage(input, menu, state)
        });
      }
      addSelections(state, selections);
      await saveConversation(phone, state);
      await sendBasket(socket, jid, phone, state, quoted, buttonsAllowed(phone) ? '' : (ambiguous.length ? ambiguityMessage(ambiguous, menu) : ''));
      if (ambiguous.length && buttonsAllowed(phone)) await askWhichDish(socket, jid, phone, quoted, ambiguous, menu);
      return;
    } catch (error) {
      console.error('Menu lookup failed:', error.message);
      return reply(socket, jid, 'I cannot reach the live menu right now. Please try again shortly.', quoted);
    }
  }

  return say(socket, jid, phone, quoted, {
    text: "🤔 Sorry, I didn't catch that. Tap a button below to carry on.",
    buttons: welcomeButtons(),
    plain: 'I am not sure what you mean. Type *menu* to browse food or *help* to see what I can do.'
  });
}

async function handleIncomingMessage(socket, message) {
  const phone = await resolveSender(socket, message);
  if (!phone) return processIncomingMessage(socket, message);
  return runForPhone(phone, () => processIncomingMessage(socket, message));
}

verifyConversationStore();

module.exports = { handleIncomingMessage, getLiveMenu, senderPhone, interactiveReplyId };
