create table if not exists public.cms_api_settings (
  restaurant_id uuid primary key references public.restaurants(id) on delete cascade,
  api_base_url text not null,
  api_token_encrypted text not null,
  updated_by uuid references public.staff_profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.cms_api_settings enable row level security;
