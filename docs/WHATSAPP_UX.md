# WhatsApp customer experience

## Audience

AYOTD customers are students and everyday food customers, not necessarily technical users. The interface must feel like a helpful person taking an order, not a command-line bot.

## Main menu

Welcome to AYOTD 👋

What would you like to do?

- **Browse menu**
- **Track my order**
- **Talk to the team**

Keep the greeting short. If the WhatsApp number matches a known customer, greet them by their first name only when that information is already available and appropriate.

## Browse and add items

1. Show a small number of familiar categories in a WhatsApp list.
2. Show products with a short description, clear KSh price and availability.
3. Let the customer choose an item, then show a simple quantity picker.
4. Offer **Add to basket** and **Back to menu**.
5. After adding, confirm what was added and show **View basket** and **Continue shopping**.

If a menu item becomes unavailable, do not allow it to be ordered. If it disappears while the customer is checking out, explain this plainly and offer to update the basket.

## Basket

Always show:
- Item name
- Quantity
- Unit price
- Line total
- Subtotal
- Delivery fee, if applicable and known
- Final total, when calculable

Actions:
- **Add more items**
- **Change quantity**
- **Remove item**
- **Checkout**

Ask for confirmation before clearing the entire basket.

## Checkout

Collect one detail at a time, with a clear progress cue:
1. Name
2. Phone number (prefill from the WhatsApp sender number where possible; allow correction)
3. Delivery or pickup
4. Delivery address (only when delivery is selected)
5. Any useful delivery notes, optional
6. Payment method, using the same supported AYOTD options as the website

Show a complete order summary before placing the order. Do not create an order until the customer explicitly confirms.

## Confirmation

After the existing AYOTD order service successfully creates the order, show:
- A friendly confirmation
- Unique order tracking code
- Amount due / payment instructions as appropriate
- A clear **Track my order** action

Never show a success message before the database confirms order creation.

## Tracking

A customer can tap **Track my order** and provide their tracking code, or use the most recent order associated with their WhatsApp number after confirming it is theirs.

Show a plain-language status and a short explanation. Do not expose internal database values.

Suggested customer-facing labels:
- Received — We've got your order.
- Confirmed — The kitchen has accepted your order.
- Preparing — Your food is being prepared.
- Ready — Your order is ready.
- On the way — Your rider is on the way.
- Completed — Your order has been delivered / collected.
- Cancelled — This order has been cancelled.

Only show statuses that match the existing AYOTD workflow.

## Notifications

Send WhatsApp updates for website and WhatsApp orders only where the customer has opted in. Capture and store consent in the shared customer/order records or the existing notification-preference model. Provide a clear opt-out route.

Use approved WhatsApp templates where required. Avoid duplicate notifications when the kitchen or order status changes repeatedly.

## Recovery and usability

- Every step has an obvious Back or Cancel action.
- Keep the basket when navigating backwards.
- If an answer is unclear, explain what is needed and give an example.
- If a customer sends an unrelated message, show the current step and the available actions rather than resetting the order.
- Handle repeated button taps and webhook retries idempotently.
- If WhatsApp interactive messages fail, provide numbered plain-text choices as a fallback.
- Keep wording short, friendly and non-technical.
- Do not make the customer type a command or remember a special keyword.
