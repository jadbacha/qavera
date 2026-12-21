-- QAVERA: what each delivery costs us with Rabban, for the monthly report.
--   Rabban's price (by Google Maps distance from the shop):
--     up to 15 km QAR 15 · up to 25 km 18 · up to 35 km 23 · up to 50 km 30
--     up to 70 km 35 · over 70 km 40   (exactly 15 km counts as QAR 15)
--   By default the admin page uses the distance saved for the order's area.
--   When Rabban's km is different, the admin page saves it on the order here.
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

alter table public.orders add column if not exists courier_km numeric;

-- Rabban's price for a distance.
create or replace function public.rabban_price(p_km numeric)
 returns numeric
 language sql
 immutable
as $function$
  select case
    when p_km is null then null
    when p_km <= 15 then 15
    when p_km <= 25 then 18
    when p_km <= 35 then 23
    when p_km <= 50 then 30
    when p_km <= 70 then 35
    else 40
  end::numeric;
$function$;

-- Admin page: save Rabban's km on an order (empty = back to the area's distance).
create or replace function public.admin_set_courier_km(p_order_id uuid, p_km numeric)
 returns void
 language plpgsql
 security definer
 set search_path = public
as $function$
begin
  if not public.is_admin() then
    raise exception 'Only QAVERA staff can do this';
  end if;
  if p_km is not null and (p_km <= 0 or p_km > 300) then
    raise exception 'Please enter the distance in km (1 to 300)';
  end if;
  update public.orders set courier_km = p_km where id = p_order_id;
  if not found then
    raise exception 'Order not found';
  end if;
end;
$function$;

revoke execute on function public.admin_set_courier_km(uuid, numeric) from public, anon;
grant execute on function public.admin_set_courier_km(uuid, numeric) to authenticated;
grant execute on function public.rabban_price(numeric) to authenticated;

commit;

-- Check: 15, 18, 23, 30, 35, 40, 40
select public.rabban_price(15) as "15 km", public.rabban_price(15.1) as "15.1 km", public.rabban_price(30) as "30 km",
       public.rabban_price(50) as "50 km", public.rabban_price(60) as "60 km", public.rabban_price(100) as "100 km",
       public.rabban_price(139) as "139 km";
