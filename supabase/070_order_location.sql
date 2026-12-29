-- QAVERA: Google Maps location on orders (admin page).
--   On the New order form, paste the customer's Google Maps pin: the admin page
--   asks the "route-km" Edge Function for the driving km from the shop, and
--   saves the link and the km on the order. The Rabban tab then uses that km
--   (unless Rabban's own km was typed in).
--   The location is also remembered with the customer's saved addresses.
-- Needs 064_rabban_cost.sql and 067_customer_addresses.sql first.
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

alter table public.orders add column if not exists location_link text;
alter table public.orders add column if not exists maps_km numeric;
alter table public.customer_addresses add column if not exists location_link text;
alter table public.customer_addresses add column if not exists maps_km numeric;

-- Admin page: save the pin and its Google Maps km on an order (empty link = remove).
create or replace function public.admin_set_order_location(p_order_id uuid, p_link text, p_km numeric)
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
    raise exception 'The distance must be between 0 and 300 km';
  end if;
  update public.orders
     set location_link = nullif(trim(coalesce(p_link, '')), ''),
         maps_km = case when nullif(trim(coalesce(p_link, '')), '') is null then null else p_km end
   where id = p_order_id;
  if not found then
    raise exception 'Order not found';
  end if;
end;
$function$;

revoke execute on function public.admin_set_order_location(uuid, text, numeric) from public, anon;
grant execute on function public.admin_set_order_location(uuid, text, numeric) to authenticated;

-- Saved addresses: also remember the pin (same as 067, plus location).
create or replace function public.qv_remember_order_address()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_key text;
  v_link text;
begin
  begin
    if new.fulfillment_type = 'delivery' and new.status <> 'cancelled'
       and nullif(trim(new.delivery_area), '') is not null then
      v_key := public.qv_phone_key(case when coalesce(new.is_gift, false) and nullif(trim(new.gift_recipient_phone), '') is not null
                                        then new.gift_recipient_phone else new.customer_phone end);
      v_link := nullif(trim(coalesce(new.location_link, '')), '');
      if length(v_key) >= 6 then
        insert into public.customer_addresses (phone_key, delivery_area, delivery_address, last_used_at, location_link, maps_km)
        values (v_key, trim(new.delivery_area), trim(coalesce(new.delivery_address, '')), coalesce(new.created_at, now()),
                v_link, case when v_link is null then null else new.maps_km end)
        on conflict (phone_key, addr_key) do update
          set last_used_at = greatest(public.customer_addresses.last_used_at, excluded.last_used_at),
              location_link = coalesce(excluded.location_link, public.customer_addresses.location_link),
              maps_km = case when excluded.location_link is not null then excluded.maps_km else public.customer_addresses.maps_km end;
      end if;
    end if;
  exception when others then
    null;
  end;
  return new;
end;
$function$;

drop trigger if exists qv_remember_order_address on public.orders;
create trigger qv_remember_order_address
  after insert or update of delivery_area, delivery_address, is_gift, gift_recipient_phone, customer_phone, fulfillment_type, location_link, maps_km
  on public.orders
  for each row execute function public.qv_remember_order_address();

-- A customer's saved addresses, now with the pin.
drop function if exists public.customer_addresses(text);
create function public.customer_addresses(p_phone text)
 returns table(id uuid, label text, delivery_area text, delivery_address text, last_used_at timestamptz, location_link text, maps_km numeric)
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
begin
  if not public.is_store_staff() then
    raise exception 'Only QAVERA staff can see saved addresses';
  end if;
  return query
  select a.id, a.label, a.delivery_area, a.delivery_address, a.last_used_at, a.location_link, a.maps_km
  from public.customer_addresses a
  where a.phone_key = public.qv_phone_key(p_phone) and length(public.qv_phone_key(p_phone)) >= 6
  order by a.last_used_at desc
  limit 20;
end;
$function$;

-- Save (or relabel) an address by hand, with its pin if there is one.
drop function if exists public.save_customer_address(text, text, text, text);
create or replace function public.save_customer_address(p_phone text, p_area text, p_address text, p_label text default null,
                                                        p_location text default null, p_km numeric default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_key text := public.qv_phone_key(p_phone);
  v_link text := nullif(trim(coalesce(p_location, '')), '');
  v_id uuid;
begin
  if not public.is_store_staff() then
    raise exception 'Only QAVERA staff can save addresses';
  end if;
  if length(v_key) < 6 then raise exception 'Type the phone number first'; end if;
  if nullif(trim(p_area), '') is null then raise exception 'Type the area first'; end if;
  insert into public.customer_addresses (phone_key, label, delivery_area, delivery_address, location_link, maps_km)
  values (v_key, nullif(trim(p_label), ''), trim(p_area), trim(coalesce(p_address, '')), v_link, case when v_link is null then null else p_km end)
  on conflict (phone_key, addr_key) do update
    set label = coalesce(nullif(trim(p_label), ''), public.customer_addresses.label), last_used_at = now(),
        location_link = coalesce(excluded.location_link, public.customer_addresses.location_link),
        maps_km = case when excluded.location_link is not null then excluded.maps_km else public.customer_addresses.maps_km end
  returning public.customer_addresses.id into v_id;
  return v_id;
end;
$function$;

revoke execute on function public.customer_addresses(text) from public, anon;
revoke execute on function public.save_customer_address(text, text, text, text, text, numeric) from public, anon;
grant execute on function public.customer_addresses(text) to authenticated;
grant execute on function public.save_customer_address(text, text, text, text, text, numeric) to authenticated;

commit;
