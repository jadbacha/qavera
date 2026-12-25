-- QAVERA: several saved delivery addresses per customer (admin page).
--   Every delivery order saves its address automatically:
--     a normal order  -> under the customer's phone
--     a gift order    -> under the gift receiver's phone (not the sender's)
--   Past orders are added once now. Addresses can also be saved by hand
--   with a label (Home, Office…) and removed on the New order form.
--   The customer search now shows the customer's own last address, never a
--   gift receiver's.
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

-- Same person whether the phone was typed +974 5555 5555 or 55555555.
create or replace function public.qv_phone_key(p_phone text)
 returns text
 language sql
 immutable
as $function$
  select case when regexp_replace(coalesce(p_phone, ''), '\D', '', 'g') ~ '^974[0-9]{8}$'
              then substr(regexp_replace(p_phone, '\D', '', 'g'), 4)
              else regexp_replace(coalesce(p_phone, ''), '\D', '', 'g') end
$function$;

create table if not exists public.customer_addresses (
  id uuid primary key default gen_random_uuid(),
  phone_key text not null,
  label text,
  delivery_area text not null,
  delivery_address text not null default '',
  addr_key text generated always as
    (lower(trim(delivery_area)) || '|' || lower(regexp_replace(trim(delivery_address), '\s+', ' ', 'g'))) stored,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  unique (phone_key, addr_key)
);
alter table public.customer_addresses enable row level security;  -- only through the functions below
revoke all on public.customer_addresses from anon, authenticated;

-- Saves an order's delivery address (receiver's phone for gifts). Never blocks the order.
create or replace function public.qv_remember_order_address()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_key text;
begin
  begin
    if new.fulfillment_type = 'delivery' and new.status <> 'cancelled'
       and nullif(trim(new.delivery_area), '') is not null then
      v_key := public.qv_phone_key(case when coalesce(new.is_gift, false) and nullif(trim(new.gift_recipient_phone), '') is not null
                                        then new.gift_recipient_phone else new.customer_phone end);
      if length(v_key) >= 6 then
        insert into public.customer_addresses (phone_key, delivery_area, delivery_address, last_used_at)
        values (v_key, trim(new.delivery_area), trim(coalesce(new.delivery_address, '')), coalesce(new.created_at, now()))
        on conflict (phone_key, addr_key) do update
          set last_used_at = greatest(public.customer_addresses.last_used_at, excluded.last_used_at);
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
  after insert or update of delivery_area, delivery_address, is_gift, gift_recipient_phone, customer_phone, fulfillment_type
  on public.orders
  for each row execute function public.qv_remember_order_address();

-- Past orders, once (the newest spelling of each address).
insert into public.customer_addresses (phone_key, delivery_area, delivery_address, last_used_at)
select distinct on (k, akey) k, area, addr, last_used
from (
  select k, area, addr, created_at,
         lower(area) || '|' || lower(regexp_replace(addr, '\s+', ' ', 'g')) as akey,
         max(created_at) over (partition by k, lower(area) || '|' || lower(regexp_replace(addr, '\s+', ' ', 'g'))) as last_used
  from (
    select public.qv_phone_key(case when coalesce(o.is_gift, false) and nullif(trim(o.gift_recipient_phone), '') is not null
                                    then o.gift_recipient_phone else o.customer_phone end) as k,
           trim(o.delivery_area) as area, trim(coalesce(o.delivery_address, '')) as addr, o.created_at
    from public.orders o
    where o.fulfillment_type = 'delivery' and o.status <> 'cancelled' and nullif(trim(o.delivery_area), '') is not null
  ) x
  where length(k) >= 6
) y
order by k, akey, created_at desc
on conflict (phone_key, addr_key) do update
  set last_used_at = greatest(public.customer_addresses.last_used_at, excluded.last_used_at);

-- A customer's saved addresses, last used first.
create or replace function public.customer_addresses(p_phone text)
 returns table(id uuid, label text, delivery_area text, delivery_address text, last_used_at timestamptz)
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
  select a.id, a.label, a.delivery_area, a.delivery_address, a.last_used_at
  from public.customer_addresses a
  where a.phone_key = public.qv_phone_key(p_phone) and length(public.qv_phone_key(p_phone)) >= 6
  order by a.last_used_at desc
  limit 20;
end;
$function$;

-- Save (or relabel) an address by hand.
create or replace function public.save_customer_address(p_phone text, p_area text, p_address text, p_label text default null)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_key text := public.qv_phone_key(p_phone);
  v_id uuid;
begin
  if not public.is_store_staff() then
    raise exception 'Only QAVERA staff can save addresses';
  end if;
  if length(v_key) < 6 then raise exception 'Type the phone number first'; end if;
  if nullif(trim(p_area), '') is null then raise exception 'Type the area first'; end if;
  insert into public.customer_addresses (phone_key, label, delivery_area, delivery_address)
  values (v_key, nullif(trim(p_label), ''), trim(p_area), trim(coalesce(p_address, '')))
  on conflict (phone_key, addr_key) do update
    set label = coalesce(nullif(trim(p_label), ''), public.customer_addresses.label), last_used_at = now()
  returning public.customer_addresses.id into v_id;
  return v_id;
end;
$function$;

create or replace function public.delete_customer_address(p_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  if not public.is_store_staff() then
    raise exception 'Only QAVERA staff can remove addresses';
  end if;
  delete from public.customer_addresses where id = p_id;
end;
$function$;

revoke execute on function public.customer_addresses(text) from public, anon;
revoke execute on function public.save_customer_address(text, text, text, text) from public, anon;
revoke execute on function public.delete_customer_address(uuid) from public, anon;
grant execute on function public.customer_addresses(text) to authenticated;
grant execute on function public.save_customer_address(text, text, text, text) to authenticated;
grant execute on function public.delete_customer_address(uuid) to authenticated;

-- Customer search: the customer's own last address (not a gift receiver's).
create or replace function public.find_customers(p_query text, p_limit integer default 8)
 returns table(customer_name text, customer_phone text, delivery_area text, delivery_address text, last_order timestamptz, order_count integer)
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_query text := trim(coalesce(p_query, ''));
  v_digits text := regexp_replace(coalesce(p_query, ''), '\D', '', 'g');
begin
  if not public.is_store_staff() then
    raise exception 'Only QAVERA staff can look up customers';
  end if;
  if length(v_digits) < 3 and length(v_query) < 2 then
    return;
  end if;

  return query
  with o as (
    select o.customer_name, o.customer_phone, o.fulfillment_type, o.delivery_area, o.delivery_address, o.created_at,
           coalesce(o.is_gift, false) as is_gift, public.qv_phone_key(o.customer_phone) as phone_key
    from public.orders o
    where o.status <> 'cancelled'
      and length(regexp_replace(coalesce(o.customer_phone, ''), '\D', '', 'g')) >= 6
      and nullif(trim(o.customer_name), '') is not null
      and lower(trim(o.customer_name)) <> 'walk-in customer'
  ),
  matched as (
    select distinct o.phone_key from o
    where (length(v_digits) >= 3 and regexp_replace(o.customer_phone, '\D', '', 'g') like '%' || v_digits || '%')
       or (length(v_query) >= 2 and o.customer_name ilike '%' || v_query || '%')
  ),
  latest as (
    select distinct on (o.phone_key) o.phone_key, o.customer_name, o.customer_phone, o.created_at
    from o join matched m using (phone_key)
    order by o.phone_key, o.created_at desc
  ),
  last_delivery as (
    select distinct on (o.phone_key) o.phone_key, o.delivery_area, o.delivery_address
    from o join matched m using (phone_key)
    where o.fulfillment_type = 'delivery' and not o.is_gift and nullif(trim(o.delivery_area), '') is not null
    order by o.phone_key, o.created_at desc
  ),
  counts as (
    select o.phone_key, count(*)::integer as n from o join matched m using (phone_key) group by o.phone_key
  )
  select l.customer_name, l.customer_phone, d.delivery_area, d.delivery_address, l.created_at, c.n
  from latest l
  left join last_delivery d using (phone_key)
  join counts c using (phone_key)
  order by l.created_at desc
  limit least(greatest(coalesce(p_limit, 8), 1), 20);
end;
$function$;

commit;

-- Check: how many saved addresses there are now.
select count(*) as saved_addresses, count(distinct phone_key) as customers from public.customer_addresses;
