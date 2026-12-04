# AYOTD WhatsApp Ordering Bot

Baileys-powered WhatsApp ordering for the AYOTD food ordering platform. The bot uses the same Supabase project as the AYOTD website.

## Features

- QR-code WhatsApp pairing (linked device)
- Automatic reconnect with exponential backoff
- Live menu from Supabase — unavailable or inactive products are never shown
- WhatsApp ordering by menu number or product name
- Basket, quantity changes, checkout and explicit order confirmation
- Pickup and delivery orders
- Order tracking and cancellation of pending orders
- Uses the AYOTD order tables and marks orders as `WHATSAPP_DM`

## Setup

1. Use Node.js 20 or newer.
2. Install dependencies:

   ```bash
   npm install
   ```

3. Copy `.env.example` to `.env` and fill in:
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `APP_URL`
   - `DELIVERY_FEE`

   Use the **same Supabase project** as the AYOTD website. Never expose the service-role key in frontend code or commit it.

4. Start the bot:

   ```bash
   npm start
   ```

5. Scan the QR code from WhatsApp → Linked devices → Link a device.

The WhatsApp account is selected by pairing the QR code. `WHATSAPP_SESSION_NAME` chooses which local auth folder is used; changing it creates a separate linked-device session. Changing an environment variable does not transfer an existing WhatsApp login to another number.

## Customer flow

- Send `hi` or `menu` to browse available food.
- Reply with menu numbers, e.g. `2x #1, #3`, or product names.
- Type `cart` to review the basket.
- Type `done` to check out.
- Follow the prompts for name, pickup/delivery, address and payment.
- Review the total and type `confirm` to place the order.

Other options: `track`, `track AYOTD-...`, `cancel`, `help`.

## Deployment notes

The WhatsApp auth folder must survive restarts. On Render, attach a persistent disk and set `AUTH_DIR` to a path on that disk. Run exactly one bot instance for a given session. Do not run the same auth folder on two workers at once.

The initial ordering flow stores unfinished baskets in process memory. A restart clears unfinished baskets, but confirmed orders are saved in Supabase. Durable cross-restart carts and M-Pesa STK Push are follow-up integration work.
