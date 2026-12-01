create or replace function public.notify_order_change()
returns trigger
language plpgsql
as $$
declare
  target_branch_id uuid;
  target_order_id uuid;
  target_restaurant_id uuid;
begin
  if tg_op = 'DELETE' then
    target_branch_id := old.branch_id;
    target_order_id := old.id;
  else
    target_branch_id := new.branch_id;
    target_order_id := new.id;
  end if;

  select restaurant_id
    into target_restaurant_id
    from public.branches
    where id = target_branch_id;

  if target_restaurant_id is not null then
    perform pg_notify(
      'operations_order_changes',
      json_build_object(
        'restaurantId', target_restaurant_id,
        'orderId', target_order_id,
        'operation', tg_op
      )::text
    );
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists orders_notify_changes on public.orders;
create trigger orders_notify_changes
  after insert or update or delete on public.orders
  for each row execute function public.notify_order_change();
