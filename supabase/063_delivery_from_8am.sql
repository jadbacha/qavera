-- QAVERA: website delivery times from 8 AM to 10 PM (was 12 PM to 10 PM).
-- Pickup stays in shop hours (10 AM - 8 PM, Fridays 1 PM - 5 PM).
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

do $patch$
declare
  r record;
  v_def text;
  v_new text;
begin
  for r in select p.oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'create_qavera_order'
  loop
    v_def := pg_get_functiondef(r.oid);
    continue when position('Delivery is between 8 AM and 10 PM' in v_def) > 0;  -- already done
    v_new := regexp_replace(v_def,
      $r$not\s+v_pickup\s+and\s+split_part\s*\(\s*p_time_slot\s*,\s*':'\s*,\s*1\s*\)\s*::\s*integer\s+not\s+between\s+12\s+and\s+22\s+then\s+raise\s+exception\s+'Delivery is between 12 PM and 10 PM'$r$,
      $n$not v_pickup and split_part(p_time_slot, ':', 1)::integer not between 8 and 22 then
    raise exception 'Delivery is between 8 AM and 10 PM'$n$);
    if v_new = v_def then
      raise exception 'Could not find the delivery hours in create_qavera_order: send this message to Claude';
    end if;
    execute v_new;
  end loop;
end
$patch$;

commit;

-- Check: should say "ok".
select case when pg_get_functiondef(p.oid) like '%Delivery is between 8 AM and 10 PM%' then 'ok' else 'NOT UPDATED' end as status
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname = 'create_qavera_order';
