-- QAVERA: Small Custom Design Box, 12 pieces, QAR 150 (admin page and till only).
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

insert into public.product_variants (product_id, name, price, pieces, active)
select p.id, 'S', 150, 12, true
from public.products p
where lower(p.name) = 'custom design box'
  and not exists (select 1 from public.product_variants v where v.product_id = p.id and lower(v.name) = 's');

update public.product_variants v set price = 150, pieces = 12, active = true
from public.products p
where v.product_id = p.id and lower(p.name) = 'custom design box' and lower(v.name) = 's';

commit;

-- Check: three rows (S 150, M 280, L 450).
select p.name, v.name as size, v.pieces, v.price
from public.products p join public.product_variants v on v.product_id = p.id
where lower(p.name) = 'custom design box' and v.active
order by v.price;
