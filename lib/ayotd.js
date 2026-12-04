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
  lines.push('Reply with an item number or name, e.g. *2x #1, #3*.');
  lines.push('Type *cart* to view your basket or *done* to check out.');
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
    payment: '',
    menuItems: [],
    menuPage: 0,
    quantityPage: 0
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
  const deliveryFee = state.fulfilment === 'DELIVERY' ? fee : 0;
  lines.push('', `Subtotal: ${money(subtotal)}`);
  if (state.fulfilment === 'DELIVERY') lines.push(`Delivery: ${money(deliveryFee)}`);
  lines.push(`*Estimated total: ${money(subtotal + deliveryFee)}*`, '');
  lines.push('Add more items by sending their menu numbers/names.');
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
      delivery_address: state.address,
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

async function sendInteractiveWithFallback(socket, jid, payload, fallback, quoted, label) {
  let timeoutId;
  try {
    // Some WhatsApp/Baileys builds leave interactive sends pending instead of
    // rejecting them. Bound the wait so customers always receive a text reply.
    const send = socket.sendMessage(jid, payload, quoted ? { quoted } : {});
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('Interactive send timed out after 8 seconds')), 8000);
    });
    return await Promise.race([send, timeout]);
  } catch (error) {
    console.warn('[AYOTD] ' + label + ' unavailable; sending text fallback:', error.message);
    return reply(socket, jid, fallback || payload.text, quoted);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function sendInteractiveList(socket, jid, options, quoted) {
  const payload = {
    text: options.text,
    title: options.title || 'AYOTD',
    footer: options.footer || 'AYOTD • Fresh food, easy ordering',
    buttonText: options.buttonText || 'Choose an option',
    sections: options.sections || []
  };
  return sendInteractiveWithFallback(
    socket, jid, payload, options.fallback || options.text, quoted, 'Interactive list'
  );
}

async function sendInteractiveButtons(socket, jid, text, buttons, fallback, quoted) {
  const payload = {
    text,
    footer: 'AYOTD • Fresh food, easy ordering',
    buttons: buttons.map((button) => ({
      buttonId: button.id,
      buttonText: { displayText: button.label },
      type: 1
    })),
    headerType: 1
  };
  return sendInteractiveWithFallback(
    socket, jid, payload, fallback || text, quoted, 'Interactive buttons'
  );
}

function shortLabel(value, max = 24) {
  const text = String(value || '');
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

function subtotalFor(state) {
  return [...state.items.values()].reduce((sum, item) => sum + item.price * item.quantity, 0);
}

async function showWelcomeMenu(socket, jid, quoted) {
  return sendInteractiveButtons(
    socket, jid,
    '👋 *Welcome to AYOTD!* 🍽️\n\nGood food is just a few taps away. What would you like to do?',
    [
      { id: 'AYOTD_MENU', label: '🍽️ Browse menu' },
      { id: 'AYOTD_BASKET', label: '🧺 My basket' },
      { id: 'AYOTD_TRACK', label: '📦 Track order' }
    ],
    '👋 *Welcome to AYOTD!* 🍽️\n\nReply *menu* to browse food, *basket* to view your basket, or *track* to follow an order.',
    quoted
  );
}

async function showMenu(socket, jid, quoted, phone, requestedPage = 0) {
  try {
    const menu = await getLiveMenu();
    if (!menu.length) {
      return reply(socket, jid, '🍽️ *The menu is taking a little break.*\n\nThere are no available meals right now. Please check again shortly.', quoted);
    }
    const state = conversations.get(phone) || newConversation();
    state.menuItems = menu;
    const pageSize = 7;
    const pageCount = Math.max(1, Math.ceil(menu.length / pageSize));
    const page = Math.max(0, Math.min(Number(requestedPage) || 0, pageCount - 1));
    state.menuPage = page;
    state.step = 'cart';
    conversations.set(phone, state);

    const start = page * pageSize;
    const visible = menu.slice(start, start + pageSize);
    const rows = visible.map((item) => {
      const selected = state.items.has(item.id);
      return {
        title: (selected ? '✓ ' : '＋ ') + shortLabel(item.name, selected ? 21 : 22),
        description: shortLabel(money(item.price) + ' • ' + (item.category || 'Meals') + (selected ? ' • Added' : ''), 72),
        rowId: 'AYOTD_ITEM:' + item.id
      };
    });
    if (page > 0) rows.push({
      title: '← Previous meals',
      description: 'Page ' + page + ' of ' + pageCount,
      rowId: 'AYOTD_PAGE:' + (page - 1)
    });
    if (page < pageCount - 1) rows.push({
      title: 'More meals →',
      description: 'Page ' + (page + 2) + ' of ' + pageCount,
      rowId: 'AYOTD_PAGE:' + (page + 1)
    });
    rows.push({
      title: 'Continue (' + state.items.size + ' selected)',
      description: state.items.size ? 'Review and adjust your quantities' : 'Choose at least one meal first',
      rowId: 'AYOTD_CONTINUE'
    });

    const fallbackLines = [
      '🍽️ *AYOTD MENU*',
      'Page ' + (page + 1) + ' of ' + pageCount,
      '',
      ...visible.map((item, index) =>
        (state.items.has(item.id) ? '☑️' : '⬜') + ' ' + (start + index + 1) + '. *' + item.name + '* — ' + money(item.price)
      ),
      '',
      'Reply with a meal number to add it. Type *continue* when you are ready.',
      page < pageCount - 1 ? 'Type *next* for more meals.' : ''
    ].filter(Boolean).join('\n');

    return sendInteractiveList(socket, jid, {
      title: '🍽️ AYOTD Menu',
      buttonText: 'Choose meals',
      text: 'Pick your meals below. Tap a meal to add it; tap it again to remove it.\n\n' +
        state.items.size + ' selected • Page ' + (page + 1) + '/' + pageCount,
      sections: [{ title: 'Tap to add or remove', rows }],
      fallback: fallbackLines
    }, quoted);
  } catch (error) {
    console.error('[AYOTD] Menu lookup failed:', error.message);
    return reply(socket, jid, 'I cannot reach the live menu right now. Please try again shortly. No sample or outdated menu is being shown.', quoted);
  }
}

async function showQuantityEditor(socket, jid, phone, quoted, requestedPage = 0) {
  const state = conversations.get(phone) || newConversation();
  const items = [...state.items.values()];
  if (!items.length) {
    return sendInteractiveButtons(
      socket, jid, 'Your basket is empty for now. Let’s find something tasty! 🍽️',
      [{ id: 'AYOTD_MENU', label: 'Browse menu' }],
      'Your basket is empty. Type *menu* to browse meals.',
      quoted
    );
  }

  const pageSize = 3;
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const page = Math.max(0, Math.min(Number(requestedPage) || 0, pageCount - 1));
  state.quantityPage = page;
  conversations.set(phone, state);

  const visible = items.slice(page * pageSize, page * pageSize + pageSize);
  const rows = [];
  for (const item of visible) {
    rows.push({
      title: '＋ ' + shortLabel(item.name, 20),
      description: 'Now ' + item.quantity + ' • Tap to add one',
      rowId: 'AYOTD_QTY_UP:' + item.id
    });
    rows.push({
      title: '− ' + shortLabel(item.name, 20),
      description: item.quantity > 1 ? 'Now ' + item.quantity + ' • Tap to remove one' : 'Now 1 • Tap to remove this meal',
      rowId: 'AYOTD_QTY_DOWN:' + item.id
    });
  }
  if (page > 0) rows.push({
    title: '← Previous items',
    description: 'Page ' + page + ' of ' + pageCount,
    rowId: 'AYOTD_QPAGE:' + (page - 1)
  });
  if (page < pageCount - 1) rows.push({
    title: 'More items →',
    description: 'Page ' + (page + 2) + ' of ' + pageCount,
    rowId: 'AYOTD_QPAGE:' + (page + 1)
  });
  rows.push({
    title: 'Confirm selection ✓',
    description: 'Continue with ' + items.length + ' meal' + (items.length === 1 ? '' : 's'),
    rowId: 'AYOTD_QTY_CONFIRM'
  });

  const summary = items.map((item) =>
    '• ' + item.quantity + ' × ' + item.name + ' — ' + money(item.price * item.quantity)
  );
  const subtotal = subtotalFor(state);
  const fallback = [
    '🧺 *YOUR BASKET*',
    '',
    ...summary,
    '',
    '*Subtotal: ' + money(subtotal) + '*',
    'Type *+ meal name* to add one, *- meal name* to remove one, or *confirm* to continue.'
  ].join('\n');

  return sendInteractiveList(socket, jid, {
    title: '🧺 Adjust your basket',
    buttonText: 'Change quantities',
    text: 'Tap ＋ to add one or − to remove one.\n\n*Subtotal: ' + money(subtotal) + '* • Page ' + (page + 1) + '/' + pageCount,
    sections: [{ title: 'Your selected meals', rows }],
    fallback
  }, quoted);
}

async function showPaymentOptions(socket, jid, quoted) {
  return sendInteractiveList(socket, jid, {
    title: '💳 Payment method',
    buttonText: 'Choose payment',
    text: 'How would you like to pay?',
    sections: [{
      title: 'Choose one option',
      rows: [
        { title: 'M-Pesa', description: 'The team will follow up with payment instructions', rowId: 'AYOTD_PAY:MPESA' },
        { title: 'Cash', description: 'Pay when your order arrives', rowId: 'AYOTD_PAY:CASH' }
      ]
    }],
    fallback: 'How would you like to pay? Reply *1* for M-Pesa or *2* for Cash.'
  }, quoted);
}

async function showOrderConfirmation(socket, jid, phone, quoted) {
  const state = conversations.get(phone);
  const subtotal = subtotalFor(state);
  const delivery = config.deliveryFee;
  const lines = [
    '🧾 *YOUR ORDER SUMMARY*',
    '',
    ...[...state.items.values()].map((item) => '• ' + item.quantity + ' × ' + item.name + ' — ' + money(item.price * item.quantity)),
    '',
    'Name: ' + state.customerName,
    'WhatsApp: +' + phone,
    'Address: ' + state.address,
    'Special instructions: ' + (state.notes || 'None'),
    'Payment: ' + state.payment,
    'Food: ' + money(subtotal),
    'Delivery: ' + money(delivery),
    '*TOTAL: ' + money(subtotal + delivery) + '*',
    '',
    'Everything look right? Tap Confirm order to send it to the kitchen.'
  ];
  return sendInteractiveButtons(
    socket, jid, lines.join('\n'),
    [
      { id: 'AYOTD_CONFIRM', label: '✅ Confirm order' },
      { id: 'AYOTD_CANCEL', label: '✖ Cancel order' }
    ],
    lines.join('\n') + '\n\nReply *CONFIRM* to place the order or *CANCEL* to clear it.',
    quoted
  );
}

async function placeCustomerOrder(socket, jid, phone, state, quoted) {
  try {
    const order = await createOrder(phone, state);
    conversations.delete(phone);

    const ownerJid = config.ownerNumbers[0] ? config.ownerNumbers[0] + '@s.whatsapp.net' : null;
    if (ownerJid) {
      const ownerText = [
        '🛎️ *NEW AYOTD WHATSAPP ORDER*',
        'Order: *' + order.orderNumber + '*',
        'Customer: ' + state.customerName,
        'Phone: +' + phone,
        'Fulfilment: DELIVERY',
        'Address: ' + state.address,
        '',
        ...[...state.items.values()].map((item) => '• ' + item.quantity + ' × ' + item.name),
        'Total: *' + money(order.total) + '*',
        'Payment: ' + state.payment + ' (pending)'
      ].join('\n');
      await socket.sendMessage(ownerJid, { text: ownerText }).catch((error) => {
        console.warn('Could not send new-order notification to OWNER_NUMBERS:', error.message);
      });
    }

    const trackUrl = config.appUrl ? '\nTrack online: ' + config.appUrl + '/track?order=' + encodeURIComponent(order.orderNumber) : '';
    const paymentLine = state.payment === 'MPESA'
      ? 'M-Pesa selected. The kitchen/team will follow up with payment instructions; no payment has been marked as received.'
      : 'Please pay cash when your order arrives.';
    return reply(socket, jid,
      '🎉 *ORDER RECEIVED — AYOTD*\n\nOrder: *' + order.orderNumber + '*\nTotal: *' + money(order.total) +
      '*\nStatus: Pending kitchen confirmation\n\n' + paymentLine + trackUrl + '\n\nThanks for ordering with AYOTD! 🍽️', quoted);
  } catch (error) {
    console.error('Order creation failed:', error?.stack || error);
    state.step = 'confirm';
    conversations.set(phone, state);
    return reply(socket, jid, 'I could not place the order: ' + error.message +
      '\n\nYour basket is still safe. Tap Confirm order again when you are ready.', quoted);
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
  console.log('[AYOTD] Processing customer command:', JSON.stringify(lower.slice(0, 60)));

  // Audit logging is best-effort and must never block customer replies.
  // A stalled Supabase request here previously prevented commands from reaching
  // their handlers, even though the inbound message was successfully received.
  supabase.from('whatsapp_messages').upsert({
    external_message_id: id,
    sender_phone: phone,
    message_body: input,
    message_type: 'text',
    processing_status: 'PROCESSED',
    processed_at: new Date().toISOString()
  }, { onConflict: 'external_message_id', ignoreDuplicates: true })
    .then(({ error }) => {
      if (error) console.warn('[AYOTD] WhatsApp audit log insert failed:', error.message);
      else console.log('[AYOTD] WhatsApp audit log saved:', id);
    })
    .catch((error) => {
      console.warn('[AYOTD] WhatsApp audit log request failed:', error?.message || error);
    });

  let state = conversations.get(phone) || newConversation();
  if (!conversations.has(phone)) conversations.set(phone, state);

  if (/^(hi|hello|hey|habari|start|food|order)$/i.test(lower)) {
    return showWelcomeMenu(socket, jid, quoted);
  }
  if (['menu', 'ayotd_menu', 'browse_menu'].includes(lower)) {
    return showMenu(socket, jid, quoted, phone, 0);
  }
  if (['cart', 'basket', 'view basket', 'ayotd_basket', 'view_basket'].includes(lower)) {
    return showQuantityEditor(socket, jid, phone, quoted, 0);
  }
  if (lower === 'help') {
    return reply(socket, jid,
      '*AYOTD Help* 🍽️\n\n• Tap *Browse menu* to choose meals\n• Tap a meal to add it; tap again to remove it\n• Use ＋ and − to change quantities\n• Add your name, delivery address and any instructions\n• Track an order with *track*\n\nYou can type *menu*, *basket*, *track* or *cancel* at any time.', quoted);
  }
  if (lower === 'track' || lower === 'ayotd_track' || lower.startsWith('track ')) {
    return trackOrder(socket, jid, phone, input, quoted);
  }
  if (lower === 'cancel' || lower.startsWith('cancel ')) {
    if (lower === 'cancel' && conversations.has(phone)) {
      conversations.delete(phone);
      return sendInteractiveButtons(
        socket, jid, 'Your current basket has been cleared. No order was placed.',
        [{ id: 'AYOTD_MENU', label: 'Start a new order' }],
        'Your current basket has been cleared. Type *menu* to start again.',
        quoted
      );
    }
    return cancelOrder(socket, jid, phone, input, quoted);
  }

  if (lower.startsWith('ayotd_item:')) {
    const itemId = input.slice('AYOTD_ITEM:'.length);
    const item = state.menuItems.find((entry) => String(entry.id) === itemId);
    if (!item) return showMenu(socket, jid, quoted, phone, state.menuPage || 0);
    if (state.items.has(item.id)) state.items.delete(item.id);
    else if (state.items.size < MAX_CART_LINES) {
      state.items.set(item.id, { id: item.id, name: item.name, price: item.price, quantity: 1 });
    } else {
      return reply(socket, jid, 'You can select up to ' + MAX_CART_LINES + ' different meals. Remove one before adding another.', quoted);
    }
    conversations.set(phone, state);
    return showMenu(socket, jid, quoted, phone, state.menuPage || 0);
  }
  if (lower.startsWith('ayotd_page:')) {
    return showMenu(socket, jid, quoted, phone, Number(input.split(':')[1]) || 0);
  }
  if (lower === 'next' || lower === 'previous' || lower === 'back') {
    const direction = lower === 'next' ? 1 : -1;
    if (state.step === 'quantities') {
      return showQuantityEditor(socket, jid, phone, quoted, Math.max(0, (state.quantityPage || 0) + direction));
    }
    return showMenu(socket, jid, quoted, phone, Math.max(0, (state.menuPage || 0) + direction));
  }

  if (lower === 'ayotd_continue' || lower === 'continue' || lower === 'done' || lower === 'checkout') {
    if (!state.items.size) return showMenu(socket, jid, quoted, phone, state.menuPage || 0);
    state.step = 'quantities';
    conversations.set(phone, state);
    return showQuantityEditor(socket, jid, phone, quoted, 0);
  }
  if (lower.startsWith('ayotd_qty_up:') || lower.startsWith('ayotd_qty_down:')) {
    const isUp = lower.startsWith('ayotd_qty_up:');
    const itemId = input.slice(isUp ? 'AYOTD_QTY_UP:'.length : 'AYOTD_QTY_DOWN:'.length);
    const item = state.items.get(itemId);
    if (!item) return showQuantityEditor(socket, jid, phone, quoted, state.quantityPage || 0);
    if (isUp) {
      if (item.quantity < MAX_QUANTITY) item.quantity += 1;
    } else if (item.quantity <= 1) state.items.delete(itemId);
    else item.quantity -= 1;
    conversations.set(phone, state);
    const maxPage = Math.max(0, Math.ceil(state.items.size / 3) - 1);
    return showQuantityEditor(socket, jid, phone, quoted, Math.min(state.quantityPage || 0, maxPage));
  }
  if (lower.startsWith('ayotd_qpage:')) {
    return showQuantityEditor(socket, jid, phone, quoted, Number(input.split(':')[1]) || 0);
  }
  if (lower === 'ayotd_qty_confirm' || (lower === 'confirm' && state.step === 'quantities')) {
    if (!state.items.size) return showMenu(socket, jid, quoted, phone, 0);
    state.step = 'name';
    conversations.set(phone, state);
    return reply(socket, jid, 'Lovely choice! 😋\n\n*What name should we put on your order?*', quoted);
  }
  if (lower === 'ayotd_skip_notes') {
    state.notes = '';
    state.step = 'payment';
    conversations.set(phone, state);
    return showPaymentOptions(socket, jid, quoted);
  }
  if (lower.startsWith('ayotd_pay:')) {
    const method = input.split(':')[1]?.toUpperCase();
    if (!['MPESA', 'CASH'].includes(method)) return showPaymentOptions(socket, jid, quoted);
    state.payment = method;
    state.step = 'confirm';
    conversations.set(phone, state);
    return showOrderConfirmation(socket, jid, phone, quoted);
  }
  if (lower === 'ayotd_confirm') {
    return placeCustomerOrder(socket, jid, phone, state, quoted);
  }
  if (lower === 'ayotd_cancel') {
    conversations.delete(phone);
    return sendInteractiveButtons(
      socket, jid, 'No worries — your draft order has been cancelled.',
      [{ id: 'AYOTD_MENU', label: 'Browse menu' }],
      'Your draft order has been cancelled. Type *menu* to start again.',
      quoted
    );
  }

  if (state.step === 'quantities' && (lower.startsWith('+ ') || lower.startsWith('- '))) {
    const increase = lower.startsWith('+ ');
    const requestedName = input.slice(2).trim().toLowerCase();
    const item = [...state.items.values()].find((entry) => entry.name.toLowerCase() === requestedName);
    if (!item) {
      return reply(socket, jid, 'I could not find that meal in your basket. Use the ＋ and − controls, or type the exact meal name after + or -.', quoted);
    }
    if (increase && item.quantity < MAX_QUANTITY) item.quantity += 1;
    if (!increase && item.quantity <= 1) state.items.delete(item.id);
    else if (!increase) item.quantity -= 1;
    conversations.set(phone, state);
    return showQuantityEditor(socket, jid, phone, quoted, state.quantityPage || 0);
  }

  if (state.step === 'name') {
    if (input.length < 2 || input.length > 80) {
      return reply(socket, jid, 'Please enter a name between 2 and 80 characters.', quoted);
    }
    state.customerName = input;
    state.step = 'address';
    conversations.set(phone, state);
    return reply(socket, jid, '📍 *Where should we deliver your order?*\n\nEnter your building, hostel, room number and any helpful directions.', quoted);
  }
  if (state.step === 'address') {
    if (input.length < 4 || input.length > 200) {
      return reply(socket, jid, 'Please enter a more complete address (4–200 characters).', quoted);
    }
    state.address = input;
    state.step = 'notes';
    conversations.set(phone, state);
    return sendInteractiveButtons(
      socket, jid,
      '📝 *Any special instructions?*\n\nFor example: less spicy, no onions, or call when nearby. You can also skip this.',
      [{ id: 'AYOTD_SKIP_NOTES', label: 'Skip instructions' }],
      'Any special instructions? Type them here, or type *skip*.',
      quoted
    );
  }
  if (state.step === 'notes') {
    state.notes = /^(skip|none|no)$/i.test(lower) ? '' : input.slice(0, 500);
    state.step = 'payment';
    conversations.set(phone, state);
    return showPaymentOptions(socket, jid, quoted);
  }
  if (state.step === 'payment') {
    if (/^(1|mpesa|m-pesa)$/i.test(input)) state.payment = 'MPESA';
    else if (/^(2|cash)$/i.test(input)) state.payment = 'CASH';
    else return showPaymentOptions(socket, jid, quoted);
    state.step = 'confirm';
    conversations.set(phone, state);
    return showOrderConfirmation(socket, jid, phone, quoted);
  }
  if (state.step === 'confirm') {
    if (/^(confirm|yes|place order)$/i.test(lower)) {
      return placeCustomerOrder(socket, jid, phone, state, quoted);
    }
    if (/^(no|edit|back)$/i.test(lower)) {
      state.step = 'payment';
      conversations.set(phone, state);
      return showPaymentOptions(socket, jid, quoted);
    }
    return reply(socket, jid, 'Tap *Confirm order* to place it, or *Cancel order* to clear your basket.', quoted);
  }
  if (state.step === 'cart' || state.step === 'quantities') {
    try {
      const menu = state.menuItems.length ? state.menuItems : await getLiveMenu();
      if (!menu.length) return reply(socket, jid, 'There are no available meals right now. Please try again later.', quoted);
      const selections = parseSelections(input, menu);
      if (!selections.length) {
        return reply(socket, jid, 'No worries. Tap a meal in the menu to add it, or type *menu* to see the choices.', quoted);
      }
      addSelections(state, selections);
      conversations.set(phone, state);
      return showQuantityEditor(socket, jid, phone, quoted, 0);
    } catch (error) {
      console.error('[AYOTD] Menu lookup failed:', error.message);
      return reply(socket, jid, 'I cannot check the live menu right now. Please try again shortly.', quoted);
    }
  }
  return reply(socket, jid, 'I am not sure what you mean. Tap *Browse menu* or type *menu* to get started.', quoted);
}

module.exports = { handleIncomingMessage, getLiveMenu };
