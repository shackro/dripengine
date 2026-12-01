alter table public.orders
  add column if not exists payment_reference text,
  add column if not exists payment_phone text,
  add column if not exists daraja_merchant_request_id text,
  add column if not exists daraja_checkout_request_id text,
  add column if not exists tracking_token_hash text,
  add column if not exists rider_name text,
  add column if not exists rider_phone text;

create unique index if not exists orders_daraja_checkout_request_uidx
  on public.orders (daraja_checkout_request_id)
  where daraja_checkout_request_id is not null;

create unique index if not exists manual_payment_records_stk_order_uidx
  on public.manual_payment_records (order_id)
  where method = 'stk_push';

create index if not exists orders_tracking_token_hash_idx
  on public.orders (tracking_token_hash)
  where tracking_token_hash is not null;

alter table public.manual_payment_records
  alter column actor_staff_id drop not null;

alter table public.manual_payment_records
  drop constraint if exists manual_payment_records_method_check;

alter table public.manual_payment_records
  add constraint manual_payment_records_method_check
  check (method in ('cash', 'manual_mpesa', 'stk_push'));

create table if not exists public.daraja_settings (
  restaurant_id uuid primary key references public.restaurants(id) on delete cascade,
  credentials_encrypted text not null,
  shortcode text not null,
  account_type text not null check (account_type in ('paybill', 'till')),
  environment text not null check (environment in ('sandbox', 'production')),
  callback_url text not null,
  updated_by uuid references public.staff_profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.daraja_settings enable row level security;
