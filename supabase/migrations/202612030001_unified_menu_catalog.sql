create table if not exists public.menu_media (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  filename text not null,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  byte_length integer not null check (byte_length > 0 and byte_length <= 8388608),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  file_bytes bytea not null,
  alternative_text text not null default '',
  created_by_staff_id uuid references public.staff_profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists menu_media_restaurant_created_idx
  on public.menu_media (restaurant_id, created_at desc);

create table if not exists public.menu_categories (
  id uuid primary key default gen_random_uuid(),
  document_id text not null unique,
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  name text not null,
  icon_emoji text not null default '🍽️',
  sort_order integer not null default 0,
  is_published boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by_staff_id uuid references public.staff_profiles(id) on delete set null
);
create unique index if not exists menu_categories_restaurant_name_uidx
  on public.menu_categories (restaurant_id, lower(name));
create index if not exists menu_categories_public_sort_idx
  on public.menu_categories (restaurant_id, is_published, sort_order, name);

create table if not exists public.menu_items (
  id uuid primary key default gen_random_uuid(),
  document_id text not null unique,
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  category_id uuid references public.menu_categories(id) on delete set null,
  name text not null,
  description text not null default '',
  price numeric(12, 2) not null check (price >= 0),
  is_available boolean not null default true,
  is_published boolean not null default true,
  stock_quantity integer check (stock_quantity is null or stock_quantity >= 0),
  par_level integer check (par_level is null or par_level >= 0),
  station text check (station is null or station in ('grill', 'cold_bar')),
  status_badge text not null default 'none'
    check (status_badge in ('none', 'best_seller', 'chefs_choice')),
  spice_level text check (spice_level is null or spice_level in ('mild', 'medium', 'hot')),
  is_halal boolean not null default false,
  is_vegetarian boolean not null default false,
  is_vegan boolean not null default false,
  inclusions jsonb not null default '[]'::jsonb
    check (jsonb_typeof(inclusions) = 'array'),
  primary_image_id uuid references public.menu_media(id) on delete set null,
  legacy_image_url text,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by_staff_id uuid references public.staff_profiles(id) on delete set null
);
create index if not exists menu_items_restaurant_category_sort_idx
  on public.menu_items (restaurant_id, is_published, category_id, sort_order, name);
create index if not exists menu_items_restaurant_available_idx
  on public.menu_items (restaurant_id, is_available, is_published);

create table if not exists public.menu_item_gallery (
  menu_item_id uuid not null references public.menu_items(id) on delete cascade,
  media_id uuid not null references public.menu_media(id) on delete restrict,
  sort_order integer not null default 0,
  primary key (menu_item_id, media_id),
  unique (menu_item_id, sort_order)
);

create table if not exists public.menu_item_addons (
  menu_item_id uuid not null references public.menu_items(id) on delete cascade,
  addon_item_id uuid not null references public.menu_items(id) on delete cascade,
  sort_order integer not null default 0,
  primary key (menu_item_id, addon_item_id),
  check (menu_item_id <> addon_item_id)
);

create table if not exists public.showcase_slides (
  id uuid primary key default gen_random_uuid(),
  document_id text not null unique,
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  tab_label text not null default '',
  badge text not null default '',
  headline text not null,
  highlight_word text not null default '',
  description text not null default '',
  price_or_tag text not null default '',
  cta_label text not null default '',
  button_link text not null default '/menu',
  scroll_target_id text not null default '',
  visual_type text not null default 'image' check (visual_type in ('image', 'video')),
  accent_color text not null default 'amber'
    check (accent_color in ('amber', 'pink', 'lime', 'sky')),
  height_preset text not null default 'standard'
    check (height_preset in ('compact', 'standard', 'tall')),
  media_id uuid references public.menu_media(id) on delete set null,
  media_url text not null default '',
  autoplay_seconds integer not null default 7 check (autoplay_seconds between 3 and 30),
  pause_on_hover boolean not null default true,
  is_active boolean not null default true,
  sort_order integer not null default 0,
  layout text not null default 'media-left' check (layout in ('media-left', 'media-right')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by_staff_id uuid references public.staff_profiles(id) on delete set null
);
create index if not exists showcase_slides_restaurant_active_sort_idx
  on public.showcase_slides (restaurant_id, is_active, sort_order);

create table if not exists public.menu_catalog_imports (
  source text not null,
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  category_count integer not null check (category_count >= 0),
  item_count integer not null check (item_count >= 0),
  showcase_slide_count integer not null check (showcase_slide_count >= 0),
  imported_at timestamptz not null default now(),
  primary key (source, restaurant_id)
);

alter table public.menu_media enable row level security;
alter table public.menu_categories enable row level security;
alter table public.menu_items enable row level security;
alter table public.menu_item_gallery enable row level security;
alter table public.menu_item_addons enable row level security;
alter table public.showcase_slides enable row level security;
alter table public.menu_catalog_imports enable row level security;
