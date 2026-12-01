create table if not exists public.restaurants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text,
  address text,
  whatsapp_number text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.branches (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists branches_restaurant_id_idx
  on public.branches (restaurant_id);

create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  phone_number text not null unique,
  name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  branch_id uuid not null references public.branches(id),
  customer_id uuid references public.customers(id) on delete set null,
  customer_name text,
  customer_phone text,
  order_type text not null,
  table_number text,
  delivery_address text,
  items jsonb not null default '[]'::jsonb,
  total_price numeric(12, 2) not null default 0,
  status text not null default 'pending',
  payment_status text not null default 'pending',
  payment_method text,
  channel text not null default 'guest',
  whatsapp_payload text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists orders_branch_created_idx
  on public.orders (branch_id, created_at desc);

alter table public.orders
  add column if not exists customer_name text,
  add column if not exists customer_phone text,
  add column if not exists fulfillment text,
  add column if not exists table_id text,
  add column if not exists delivery_address text,
  add column if not exists total numeric(12, 2),
  add column if not exists status text not null default 'pending',
  add column if not exists served_at timestamptz,
  add column if not exists payment_status text not null default 'pending',
  add column if not exists payment_method text,
  add column if not exists channel text not null default 'guest',
  add column if not exists idempotency_key text,
  add column if not exists whatsapp_payload text,
  add column if not exists updated_at timestamptz not null default now();

update public.orders
set fulfillment = coalesce(fulfillment, order_type),
    total = coalesce(total, total_price)
where fulfillment is null or total is null;

create unique index if not exists orders_branch_idempotency_key_uidx
  on public.orders (branch_id, idempotency_key)
  where idempotency_key is not null;
create index if not exists orders_branch_status_created_idx
  on public.orders (branch_id, status, created_at desc);

create table if not exists public.staff_profiles (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  email text not null,
  password_hash text not null,
  display_name text not null,
  role text not null check (role in ('manager', 'cashier', 'kitchen')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.staff_profiles
  add column if not exists password_hash text;
do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'staff_profiles'
      and column_name = 'auth_user_id'
  ) then
    alter table public.staff_profiles alter column auth_user_id drop not null;
  end if;
end
$$;
create unique index if not exists staff_profiles_email_lower_uidx
  on public.staff_profiles (lower(email));
create index if not exists staff_profiles_restaurant_active_idx
  on public.staff_profiles (restaurant_id, active);

create table if not exists public.promotions (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  title text not null,
  description text,
  image_url text,
  active boolean not null default true,
  starts_at timestamptz,
  ends_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (starts_at is null or ends_at is null or ends_at > starts_at)
);
create index if not exists promotions_public_active_idx
  on public.promotions (active, starts_at, ends_at, created_at desc);
create index if not exists promotions_restaurant_idx
  on public.promotions (restaurant_id, created_at desc);

create table if not exists public.manual_payment_records (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  branch_id uuid not null references public.branches(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  actor_staff_id uuid not null references public.staff_profiles(id),
  method text not null check (method in ('cash', 'manual_mpesa')),
  receipt_reference text,
  amount numeric(12, 2) not null check (amount >= 0),
  created_at timestamptz not null default now()
);
create index if not exists manual_payment_records_restaurant_created_idx
  on public.manual_payment_records (restaurant_id, created_at desc);
create index if not exists manual_payment_records_order_idx
  on public.manual_payment_records (order_id);

create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  actor_staff_id uuid references public.staff_profiles(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_logs_restaurant_created_idx
  on public.audit_logs (restaurant_id, created_at desc);

alter table public.restaurants enable row level security;
alter table public.branches enable row level security;
alter table public.customers enable row level security;
alter table public.orders enable row level security;
alter table public.staff_profiles enable row level security;
alter table public.promotions enable row level security;
alter table public.manual_payment_records enable row level security;
alter table public.audit_logs enable row level security;
