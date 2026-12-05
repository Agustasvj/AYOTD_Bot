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

function cartSummary(state, fee = 0) {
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
  lines.push('Add more items by sending their menu numbers/names.');
  lines.push('Change a quantity with *qty 1 3*, or remove an item with *remove 1*.');
  lines.push('Type *done* when you are ready to check out.');
  return lines.join('\n');
}

function parseSelections(text, menu) {
  const selections = new Map();
  const input = text.toLowerCase();

  // Numbered menu selections: #2, 2, 2x #2, 2*2
  const numberedSelection = /(\d+)\s*(?:x|\*)\s*#?(\d+)\b|#(\d+)\b|(?:^|[,;\s])(\d+)(?=$|[,;\s])/gi;
  let match;
  while ((match = numberedSelection.exec(text)) !== null) {
    const quantity = match[1] ? Number(match[1]) : 1;
    const number = Number(match[2] || match[3] || match[4]);
    if (number >= 1 && number <= menu.length && quantity >= 1 && quantity <= MAX_QUANTITY) {
      const item = menu[number - 1];
      const previous = selections.get(item.id)?.quantity || 0;
      selections.set(item.id, { item, quantity: Math.min(MAX_QUANTITY, previous + quantity) });
    }
  }

  // Exact product-name mentions, optionally prefixed with a quantity.
  for (const item of menu) {
    const escaped = item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const expression = new RegExp(`(?:^|[,;]|\\b)(\\d+)\\s*(?:x|\\*)?\\s*${escaped}\\b|${escaped}\\b`, 'i');
    if (expression.test(input) && !selections.has(item.id)) {
      const prefix = input.match(new RegExp(`(\\d+)\\s*(?:x|\\*)?\\s*${escaped}\\b`, 'i'));
      selections.set(item.id, { item, quantity: Math.min(MAX_QUANTITY, Number(prefix?.[1] || 1)) });
    }
  }

  return [...selections.values()];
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
    throw new Error('One or more items in your basket are no longer available. Type *menu* to refresh your basket.');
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
    return reply(socket, jid, match
      ? 'I could not find that order under this WhatsApp number. Please check the order code.'
      : 'No recent orders were found for this WhatsApp number. Type *menu* to order.', quoted);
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

// The welcome message is plain text. WhatsApp accepts legacy interactive button
// messages from Baileys without error but never shows them, so "hi" looked silent
// while every plain-text command (menu, basket, track, help) worked.
async function showWelcomeMenu(socket, jid, quoted) {
  return reply(socket, jid,
    '👋 *Welcome to AYOTD!* 🍽️\n\n' +
    'What would you like to do today? Just reply with one of these:\n\n' +
    '🍽️ *menu* — browse the food\n' +
    '🧺 *basket* — view your basket\n' +
    '📦 *track* — track your order\n' +
    '❓ *help* — see everything I can do',
    quoted
  );
}

async function showMenu(socket, jid, quoted) {
  try {
    const menu = await getLiveMenu();
    return reply(socket, jid, menuMessage(menu), quoted);
  } catch (error) {
    console.error('[AYOTD] Menu lookup failed:', error.message);
    return reply(socket, jid, 'I cannot reach the live menu right now. Please try again shortly. No sample or outdated menu is being shown.', quoted);
  }
}

async function handleIncomingMessage(socket, message) {
  const jid = message.key?.remoteJid;
  const id = message.key?.id;
  const phone = senderPhone(message);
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

  const input = text.trim();
  const lower = input.toLowerCase();
  const quoted = message;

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
    if (!conversations.has(phone)) conversations.set(phone, newConversation());
    return showWelcomeMenu(socket, jid, quoted);
  }
  if (['menu', 'ayotd_menu', 'browse_menu'].includes(lower)) return showMenu(socket, jid, quoted);
  if (['ayotd_basket', 'view basket', 'view_basket'].includes(lower)) {
    const state = conversations.get(phone) || newConversation();
    if (!state.items.size) return reply(socket, jid, 'Your basket is empty. Choose *Browse Menu* to add something tasty. 🍽️', quoted);
    return reply(socket, jid, cartSummary(state, config.deliveryFee), quoted);
  }
  if (lower === 'help') {
    return reply(socket, jid, '*AYOTD WhatsApp Help*\n\n• *menu* — browse food\n• *cart* — view basket\n• *done* — checkout\n• *track* — track recent order\n• *cancel* — clear your current basket\n\nAdd several items at once, e.g. *2x #1, #3*. Set a quantity with *qty 1 3* or remove an item with *remove 1*. Checkout collects your name, delivery address and payment.', quoted);
  }
  if (lower === 'track' || lower === 'ayotd_track' || lower.startsWith('track ')) {
    return trackOrder(socket, jid, phone, input, quoted);
  }
  if (lower === 'cancel' || lower.startsWith('cancel ')) {
    if (conversations.has(phone) && lower === 'cancel') {
      conversations.delete(phone);
      return reply(socket, jid, 'Your current basket has been cleared. Type *menu* to start again.', quoted);
    }
    return cancelOrder(socket, jid, phone, input, quoted);
  }
  if (lower === 'menu') return showMenu(socket, jid, quoted);

  let state = conversations.get(phone);
  if (!state) state = newConversation();

  if (lower === 'cart' || lower === 'basket' || lower === 'view basket') {
    if (!state.items.size) return reply(socket, jid, 'Your basket is empty. Type *menu* to browse available food.', quoted);
    return reply(socket, jid, cartSummary(state, config.deliveryFee), quoted);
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
      conversations.set(phone, state);
      return reply(socket, jid, cartSummary(state, config.deliveryFee), quoted);
    } catch (error) {
      console.error('[AYOTD] Basket update failed:', error.message);
      return reply(socket, jid, 'I could not update your basket just now. Please try again.', quoted);
    }
  }

  if (state.step === 'name') {
    if (input.length < 2 || input.length > 80) return reply(socket, jid, 'Please send your name (2–80 characters).', quoted);
    state.customerName = input;
    state.step = 'address';
    conversations.set(phone, state);
    return reply(socket, jid, '📍 Where should we deliver your order? Send your building/hostel, room number and any useful directions.', quoted);
  }

  if (state.step === 'address') {
    if (input.length < 4 || input.length > 200) return reply(socket, jid, 'Please send a more complete delivery location (up to 200 characters).', quoted);
    state.address = input;
    state.step = 'notes';
    conversations.set(phone, state);
    return reply(socket, jid, 'Any special instructions? Reply with them, or type *skip*.', quoted);
  }

  if (state.step === 'notes') {
    state.notes = lower === 'skip' || lower === 'none' ? '' : input.slice(0, 500);
    state.step = 'payment';
    conversations.set(phone, state);
    return reply(socket, jid, 'How would you like to pay? Reply *1* for M-Pesa or *2* for Cash.', quoted);
  }

  if (state.step === 'payment') {
    if (/^(1|mpesa|m-pesa)$/i.test(input)) state.payment = 'MPESA';
    else if (/^(2|cash)$/i.test(input)) state.payment = 'CASH';
    else return reply(socket, jid, 'Please reply *1* for M-Pesa or *2* for Cash.', quoted);
    state.step = 'confirm';
    conversations.set(phone, state);

    const subtotal = [...state.items.values()].reduce((sum, item) => sum + item.price * item.quantity, 0);
    const delivery = config.deliveryFee;
    const lines = [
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
      `*TOTAL: ${money(subtotal + delivery)}*`,
      '',
      'Reply *CONFIRM* to place the order or *CANCEL* to clear the basket.'
    ].filter(Boolean);
    return reply(socket, jid, lines.join('\n'), quoted);
  }

  if (state.step === 'confirm') {
    if (!/^(confirm|yes|place order)$/i.test(lower)) {
      if (/^(no|edit|back)$/i.test(lower)) {
        state.step = 'payment';
        conversations.set(phone, state);
        return reply(socket, jid, 'No problem. Choose *1* for M-Pesa or *2* for Cash, or type *cancel*.', quoted);
      }
      return reply(socket, jid, 'Please reply *CONFIRM* to place the order, or *CANCEL* to clear it.', quoted);
    }

    try {
      const order = await createOrder(phone, state);
      conversations.delete(phone);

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
      return reply(socket, jid,
        `✅ *ORDER RECEIVED — AYOTD*\n\nOrder: *${order.orderNumber}*\nTotal: *${money(order.total)}*\nStatus: Pending kitchen confirmation\n\n${paymentLine}${trackUrl}\n\nThanks for ordering with AYOTD! 🍽️`, quoted);
    } catch (error) {
      console.error('Order creation failed:', error?.stack || error);
      return reply(socket, jid, `I could not place the order: ${error.message}\n\nYour basket is still here. Type *menu* to refresh or *confirm* to try again.`, quoted);
    }
  }

  if (/^(done|checkout)$/i.test(lower)) {
    if (!state.items.size) return reply(socket, jid, 'Your basket is empty. Type *menu* to browse available food.', quoted);
    state.step = 'name';
    conversations.set(phone, state);
    return reply(socket, jid, 'Great! What name should we put on the order?', quoted);
  }

  if (/^(cart|basket)$/i.test(lower)) {
    if (!state.items.size) return reply(socket, jid, 'Your basket is empty. Type *menu* to browse available food.', quoted);
    return reply(socket, jid, cartSummary(state, config.deliveryFee), quoted);
  }

  if (state.step === 'cart') {
    try {
      const menu = await getLiveMenu();
      if (!menu.length) return reply(socket, jid, 'There are no available menu items at the moment. Please try again later.', quoted);
      const selections = parseSelections(input, menu);
      if (!selections.length) {
        if (GREETING_PATTERN.test(lower)) return showMenu(socket, jid, quoted);
        return reply(socket, jid, 'I did not recognise those menu items. Type *menu* to see the live menu, or send selections like *2x #1, #3*. ', quoted);
      }
      addSelections(state, selections);
      conversations.set(phone, state);
      return reply(socket, jid, cartSummary(state, config.deliveryFee), quoted);
    } catch (error) {
      console.error('Menu lookup failed:', error.message);
      return reply(socket, jid, 'I cannot check the live menu right now. Please try again shortly.', quoted);
    }
  }

  return reply(socket, jid, 'I am not sure what you mean. Type *menu* to browse food or *help* to see what I can do.', quoted);
}

module.exports = { handleIncomingMessage, getLiveMenu };
