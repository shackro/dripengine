alter table public.staff_profiles
  add column if not exists work_screens text[] not null default array[]::text[];

update public.staff_profiles
set work_screens = case role
  when 'manager' then array['admin', 'staff', 'kitchen']::text[]
  when 'kitchen' then array['kitchen']::text[]
  else array['staff']::text[]
end
where cardinality(work_screens) = 0;

alter table public.staff_profiles
  alter column work_screens set default array['staff']::text[];

alter table public.staff_profiles
  add constraint staff_profiles_work_screens_check
  check (
    cardinality(work_screens) > 0
    and work_screens <@ array['admin', 'staff', 'kitchen']::text[]
    and (
      (role = 'manager' and work_screens @> array['admin', 'staff', 'kitchen']::text[])
      or (role <> 'manager' and not ('admin' = any(work_screens)))
    )
  );
