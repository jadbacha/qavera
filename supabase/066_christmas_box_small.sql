-- QAVERA: Small Christmas Box, 12 pieces, QAR 100 (admin page and till only;
-- the website keeps showing 25 and 48 pieces).
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

insert into public.product_variants (product_id, name, price, pieces, active)
select p.id, 'S', 100, 12, true
from public.products p
where lower(p.name) = 'christmas box'
  and not exists (select 1 from public.product_variants v where v.product_id = p.id and lower(v.name) = 's');

update public.product_variants v set price = 100, pieces = 12, active = true
from public.products p
where v.product_id = p.id and lower(p.name) = 'christmas box' and lower(v.name) = 's';

commit;

-- Check: three rows (S 100, M 210, L 390).
select p.name, v.name as size, v.pieces, v.price
from public.products p join public.product_variants v on v.product_id = p.id
where lower(p.name) = 'christmas box' and v.active
order by v.price;
