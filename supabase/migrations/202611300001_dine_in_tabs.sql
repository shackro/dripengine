alter table public.orders
  add column if not exists tab_status text
    check (tab_status is null or tab_status in ('open', 'payment_requested', 'settled'));

create unique index if not exists orders_one_open_dine_in_tab_per_table_uidx
  on public.orders (branch_id, upper(table_id))
  where fulfillment = 'dine_in'
    and table_id is not null
    and tab_status in ('open', 'payment_requested');

create table if not exists public.dine_in_tab_rounds (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  round_number integer not null check (round_number > 0),
  idempotency_key text not null,
  items jsonb not null,
  amount numeric(12, 2) not null check (amount >= 0),
  created_at timestamptz not null default now(),
  unique (order_id, round_number),
  unique (order_id, idempotency_key)
);

create index if not exists dine_in_tab_rounds_order_created_idx
  on public.dine_in_tab_rounds (order_id, created_at);

alter table public.dine_in_tab_rounds enable row level security;
