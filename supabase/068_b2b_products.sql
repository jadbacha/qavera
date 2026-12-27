-- QAVERA: B2B (wholesale) prices, admin page only (not on the website or the till).
--   B2B Chocolate Bonbons      per piece   QAR 4.50
--   B2B Assorted Wrapped       1 KG        QAR 210
--   B2B Assorted Unwrapped     1 KG        QAR 160
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

-- Adds a product (if missing) and its size (if missing), or updates the price.
create or replace function pg_temp.qv_add(p_name text, p_category text, p_variant text, p_price numeric)
 returns void
 language plpgsql
as $function$
declare
  v_id uuid;
begin
  select id into v_id from public.products where lower(name) = lower(p_name) limit 1;
  if v_id is null then
    if exists (select 1 from information_schema.columns
               where table_schema = 'public' and table_name = 'products' and column_name = 'slug') then
      execute 'insert into public.products (name, slug, category, active) values ($1, $2, $3, true) returning id'
        into v_id using p_name, trim(both '-' from lower(regexp_replace(p_name, '[^A-Za-z0-9]+', '-', 'g'))), p_category;
    else
      insert into public.products (name, category, active) values (p_name, p_category, true) returning id into v_id;
    end if;
  else
    update public.products set active = true, category = p_category where id = v_id;
  end if;

  if exists (select 1 from public.product_variants where product_id = v_id and lower(name) = lower(p_variant)) then
    update public.product_variants set price = p_price, active = true
     where product_id = v_id and lower(name) = lower(p_variant);
  else
    insert into public.product_variants (product_id, name, price, active)
    values (v_id, p_variant, p_price, true);
  end if;
end;
$function$;

select pg_temp.qv_add('B2B Chocolate Bonbons', 'b2b', '1 piece', 4.5);
select pg_temp.qv_add('B2B Assorted Wrapped', 'b2b', '1 KG', 210);
select pg_temp.qv_add('B2B Assorted Unwrapped', 'b2b', '1 KG', 160);

commit;

-- Check: three rows.
select p.name, v.name as size, v.price
from public.products p join public.product_variants v on v.product_id = p.id
where p.category = 'b2b' and p.active and v.active
order by v.price;
