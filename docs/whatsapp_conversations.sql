-- Run this ONCE in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- It lets the WhatsApp bot remember each customer's basket and checkout progress,
-- so a bot restart or redeploy no longer wipes a half-finished order.
-- Safe to run more than once. It does not touch menu_items, categories or orders.

create table if not exists public.whatsapp_conversations (
  phone      text primary key,
  state      jsonb not null,
  updated_at timestamptz not null default now()
);

-- Customer addresses live in this table, so lock it down. The bot uses the
-- service role key, which bypasses row-level security; the public website key cannot read it.
alter table public.whatsapp_conversations enable row level security;
