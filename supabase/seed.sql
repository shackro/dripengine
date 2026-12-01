insert into public.restaurants (id, name)
values (
  '11111111-1111-4111-8111-111111111111',
  'Drip Burgers Local Dev'
)
on conflict (id) do nothing;

insert into public.branches (id, restaurant_id, name)
values (
  '22222222-2222-4222-8222-222222222222',
  '11111111-1111-4111-8111-111111111111',
  'Main Branch Local Dev'
)
on conflict (id) do nothing;
