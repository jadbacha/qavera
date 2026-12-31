-- QAVERA: alert when a "Card online" order is NOT paid.
--   A website order paid by card online only sends the usual "new order"
--   email and phone alarm once the payment succeeds. If the customer never
--   finishes the payment, nobody was told. Now, every 10 minutes, any card
--   order still unpaid 20 minutes after it was placed is flagged once
--   (orders.card_unpaid_alert_at). The order-notify function sees the flag
--   and sends the QAVERA inbox an email + phone alert: "card payment NOT
--   completed, contact the customer".
-- Needs the latest order-notify function deployed (it handles the flag).
-- Paste into Supabase SQL Editor and click Run. Safe to run more than once.

begin;

create extension if not exists pg_cron;

alter table public.orders add column if not exists card_unpaid_alert_at timestamptz;

-- Card orders placed in the last 6 hours, unpaid for 20+ minutes, not alerted yet.
create or replace function public.qv_flag_unpaid_card_orders()
 returns integer
 language plpgsql
 security definer
 set search_path = public
as $function$
declare
  v_count integer;
begin
  update public.orders
     set card_unpaid_alert_at = now()
   where payment_method = 'card_online'
     and coalesce(payment_status, '') <> 'paid'
     and status <> 'cancelled'
     and coalesce(source, '') <> 'store'
     and card_unpaid_alert_at is null
     and created_at < now() - interval '20 minutes'
     and created_at > now() - interval '6 hours';
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

revoke execute on function public.qv_flag_unpaid_card_orders() from public, anon, authenticated;

-- Orders from before today are not alerted (they are already handled).
update public.orders set card_unpaid_alert_at = now()
 where payment_method = 'card_online' and card_unpaid_alert_at is null
   and created_at < now() - interval '1 day';

commit;

-- Every 10 minutes (replaces the job if it already exists).
select cron.unschedule(jobid) from cron.job where jobname = 'qavera-unpaid-card-orders';
select cron.schedule('qavera-unpaid-card-orders', '*/10 * * * *', 'select public.qv_flag_unpaid_card_orders()');

-- Check: the job is listed.
select jobname, schedule, active from cron.job where jobname = 'qavera-unpaid-card-orders';
