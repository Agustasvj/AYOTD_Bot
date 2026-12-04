# AYOTD WhatsApp Ordering Bot

A customer-friendly WhatsApp ordering assistant for AYOTD. It lets students browse the live AYOTD menu, build a basket, check out, track orders and receive updates without needing to visit the website.

## Product principles

- **Made for everyone:** no commands, technical language or complicated menus.
- **One clear step at a time:** short messages, obvious choices and simple prompts.
- **Same AYOTD platform:** website and WhatsApp use the same menu, prices, availability, customers, orders and order statuses.
- **No duplicate order system:** WhatsApp orders enter the existing AYOTD order and kitchen workflow.
- **Respectful notifications:** customers opt in to WhatsApp updates and can opt out.

## Customer journey

1. Customer opens the chat and taps **Start ordering**.
2. They browse familiar food categories and menu items.
3. Each item shows its name, price, useful description and availability.
4. They choose a quantity and add it to their basket.
5. The basket shows items, quantities, subtotal and delivery charges where applicable.
6. Checkout collects name, phone number, delivery address and fulfilment choice.
7. Customer reviews the full order and taps **Confirm order**.
8. AYOTD creates the order in its shared database and returns a unique tracking code.
9. The customer can track the order or receive progress updates in WhatsApp.

A customer should always be able to go **Back**, **View basket**, **Remove an item**, **Start again** or **Cancel** without needing to know a command.

## WhatsApp interface rules

- Use WhatsApp interactive reply buttons for short choices and list messages for longer category/product selections.
- Keep each message focused on one decision.
- Never rely on emojis alone to explain an action; pair icons with clear labels.
- Show prices in KSh and make the selected quantity obvious.
- Confirm destructive actions such as clearing a basket.
- Validate phone numbers and addresses with friendly examples.
- Preserve the basket if a customer makes a mistake or returns to an earlier step.
- Provide a plain-text fallback when interactive messages are unavailable.
- Avoid exposing database IDs, internal status names or technical errors to customers.

## Shared platform and integrations

The bot must use the existing AYOTD Supabase data model and order lifecycle. It must not maintain a separate menu or a separate kitchen queue.

Preferred production transport: Meta WhatsApp Cloud API, reusing AYOTD's existing WhatsApp integration and credentials. Keep all secrets server-side. Reuse existing AYOTD server-side order and menu services where possible rather than creating parallel business logic.

Website orders and WhatsApp orders must both be eligible for WhatsApp status notifications when the customer has consented and their number is a WhatsApp-capable number. Use approved WhatsApp message templates when required outside the customer-service window.

## Scope

Included:
- Live menu browsing and availability
- Basket and quantity management
- Customer details and checkout
- Order creation and unique tracking code
- Kitchen hand-off through the existing AYOTD workflow
- Order tracking
- Opt-in WhatsApp order notifications for both ordering channels
- Friendly error handling, retry and duplicate-message protection

Excluded:
- Sierra MD anti-delete / anti-edit features
- View-once forwarding
- Status viewing, archiving or recovery
- Sticker tools, entertainment and general-purpose commands
- Any unrelated owner-only or multi-session bot features

## Development

The implementation will be built in small, testable stages. Do not deploy with production credentials until webhook verification, order integrity, duplicate handling, notification consent and end-to-end checkout have been tested.

See [docs/WHATSAPP_UX.md](docs/WHATSAPP_UX.md) for the customer interaction specification.
