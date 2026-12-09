-- QAVERA: occasion boxes and the custom design box.
--   Occasion boxes (website, admin page, till), a mix of our pralines collection:
--     It's a Boy Box, It's a Girl Box, Happy Birthday Box, I'm Sorry Box
--     Medium 25 pieces QAR 280 · Large 48 pieces QAR 450
--   Custom Design Box (admin page and till only, for designs not on the website):
--     Medium 25 pieces QAR 280 · Large 48 pieces QAR 450
--   Custom Design Chocolate (QAR per piece) is switched off everywhere.
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

-- Adds a product (if missing) and its size (if missing), or updates the price.
create or replace function pg_temp.qv_add(p_name text, p_category text, p_variant text, p_price numeric, p_pieces integer default null)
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
    update public.product_variants set price = p_price, pieces = coalesce(p_pieces, pieces), active = true
     where product_id = v_id and lower(name) = lower(p_variant);
  else
    insert into public.product_variants (product_id, name, price, pieces, active)
    values (v_id, p_variant, p_price, p_pieces, true);
  end if;
end;
$function$;

-- Occasion boxes
select pg_temp.qv_add(n, 'occasion', 'M', 280, 25), pg_temp.qv_add(n, 'occasion', 'L', 450, 48)
from unnest(array['It''s a Boy Box', 'It''s a Girl Box', 'Happy Birthday Box', 'I''m Sorry Box']) as n;

-- Custom design box (any other design: a photo, a logo...)
select pg_temp.qv_add('Custom Design Box', 'custom', 'M', 280, 25);
select pg_temp.qv_add('Custom Design Box', 'custom', 'L', 450, 48);

-- No more custom design chocolate by the piece
update public.products set active = false where lower(name) = 'custom design chocolate';

commit;

-- Check: ten rows (five boxes, two sizes each).
select p.name, p.category, v.name as size, v.pieces, v.price
from public.products p join public.product_variants v on v.product_id = p.id
where p.category in ('occasion', 'custom') and p.active and v.active
order by p.category desc, p.name, v.price;
