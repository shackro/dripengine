alter table public.staff_profiles
  drop constraint if exists staff_profiles_role_check;

alter table public.staff_profiles
  add constraint staff_profiles_role_check
  check (role in ('owner', 'manager', 'admin', 'cashier', 'kitchen'));

alter table public.staff_profiles
  drop constraint if exists staff_profiles_work_screens_check;

alter table public.staff_profiles
  add constraint staff_profiles_work_screens_check
  check (
    cardinality(work_screens) > 0
    and work_screens <@ array['admin', 'staff', 'kitchen']::text[]
    and (
      (role in ('owner', 'manager') and work_screens @> array['admin', 'staff', 'kitchen']::text[])
      or (
        role = 'admin'
        and cardinality(work_screens) = 1
        and 'admin' = any(work_screens)
      )
      or (role in ('cashier', 'kitchen') and not ('admin' = any(work_screens)))
    )
  );
