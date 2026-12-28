-- Saved invoices, the link from a receipt to the invoice it settles, and the dashboard's totals.

-- The total of an invoice or receipt, rounded per line the same way as on screen.
create or replace function public.document_total(p_document jsonb) returns numeric
language sql immutable set search_path = '' as $$
  select s.subtotal + round(s.subtotal * coalesce((p_document ->> 'taxRate')::numeric, 0) / 100, 2)
  from (
    select coalesce(sum(round((item ->> 'quantity')::numeric * (item ->> 'price')::numeric, 2)), 0) as subtotal
    from jsonb_array_elements(coalesce(p_document -> 'items', '[]'::jsonb)) as item
  ) s
$$;

create table if not exists public.invoices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  document jsonb not null,
  total numeric generated always as (public.document_total(document)) stored,
  issued_at timestamptz not null default now(),
  -- A cancelled invoice is kept, but no longer counted.
  cancelled_at timestamptz
);
create index if not exists invoices_user on public.invoices (user_id, issued_at desc);

alter table public.receipts add column if not exists total numeric generated always as (public.document_total(document)) stored;
alter table public.receipts add column if not exists invoice_id uuid references public.invoices (id);
-- An invoice is paid once.
create unique index if not exists receipts_invoice on public.receipts (invoice_id) where invoice_id is not null;

-- Closed to everyone but the Express server, like receipts.
alter table public.invoices enable row level security;
revoke all on public.invoices from anon, authenticated;
grant select, insert, update on public.invoices to service_role;

-- Returns "created" with the id, or "limited" after 200 in an hour.
create or replace function public.create_invoice(p_user uuid, p_document jsonb)
returns table (status text, invoice_id uuid)
language plpgsql security invoker set search_path = '' as $$
declare
  new_id uuid;
begin
  if (select count(*) from public.invoices i where i.user_id = p_user and i.issued_at > now() - interval '1 hour') >= 200 then
    return query select 'limited', null::uuid;
    return;
  end if;
  insert into public.invoices (user_id, document) values (p_user, p_document) returning id into new_id;
  return query select 'created', new_id;
end $$;

-- Returns false if the invoice is already paid or cancelled, or isn't this user's.
create or replace function public.cancel_invoice(p_user uuid, p_invoice uuid) returns boolean
language plpgsql security invoker set search_path = '' as $$
begin
  -- The lock stops a receipt from being issued for it at the same moment.
  perform 1 from public.invoices i where i.id = p_invoice and i.user_id = p_user and i.cancelled_at is null for update;
  if not found or exists (select 1 from public.receipts r where r.invoice_id = p_invoice) then return false; end if;
  update public.invoices set cancelled_at = now() where id = p_invoice;
  return true;
end $$;

-- Stores a receipt, for an invoice if p_invoice is given. Returns:
--   created  stored as receipt_id
--   limited  200 receipts in an hour for this user
--   closed   the invoice is already paid or cancelled, or isn't this user's
drop function if exists public.issue_receipt(uuid, jsonb, jsonb);
create or replace function public.issue_receipt(p_user uuid, p_vendor jsonb, p_document jsonb, p_invoice uuid)
returns table (status text, receipt_id uuid)
language plpgsql security invoker set search_path = '' as $$
declare
  new_id uuid;
begin
  if (select count(*) from public.receipts r where r.user_id = p_user and r.issued_at > now() - interval '1 hour') >= 200 then
    return query select 'limited', null::uuid;
    return;
  end if;
  if p_invoice is not null then
    perform 1 from public.invoices i where i.id = p_invoice and i.user_id = p_user and i.cancelled_at is null for update;
    if not found or exists (select 1 from public.receipts r where r.invoice_id = p_invoice) then
      return query select 'closed', null::uuid;
      return;
    end if;
  end if;
  insert into public.receipts (user_id, vendor, document, invoice_id)
    values (p_user, p_vendor, p_document, p_invoice) returning id into new_id;
  return query select 'created', new_id;
end $$;

-- Everything on the dashboard. p_today is the owner's own calendar date. Months follow the
-- dates written on the documents. Amounts are never added across currencies.
create or replace function public.business_overview(p_user uuid, p_today date) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with
  inv as (
    select i.id, i.document, i.total, i.issued_at, i.document ->> 'currency' as currency, left(i.document ->> 'issued', 7) as month,
      i.document ->> 'due' as due, r.id is null as unpaid
    from public.invoices i left join public.receipts r on r.invoice_id = i.id
    where i.user_id = p_user and i.cancelled_at is null
  ),
  rec as (
    select r.id, r.document, r.total, r.issued_at, r.document ->> 'currency' as currency, left(r.document ->> 'paidOn', 7) as month
    from public.receipts r where r.user_id = p_user
  ),
  months as (
    select to_char(date_trunc('month', p_today::timestamp) - n * interval '1 month', 'YYYY-MM') as month from generate_series(0, 5) as n
  )
  select jsonb_build_object(
    'invoices', (select count(*) from inv),
    'receipts', (select count(*) from rec),
    'lastInvoice', (select document ->> 'number' from inv order by issued_at desc limit 1),
    'lastReceipt', (select document ->> 'number' from rec order by issued_at desc limit 1),
    'months', (
      select jsonb_agg(jsonb_build_object(
        'month', m.month,
        'invoices', (select count(*) from inv where inv.month = m.month),
        'receipts', (select count(*) from rec where rec.month = m.month),
        'received', coalesce((select jsonb_object_agg(g.currency, g.total) from (
          select currency, sum(total) as total from rec where rec.month = m.month group by currency) g), '{}'::jsonb)
      ) order by m.month) from months m
    ),
    -- Most used currency first.
    'currencies', coalesce((
      select jsonb_agg(jsonb_build_object(
        'currency', c.currency, 'received', c.received, 'unpaid', c.unpaid, 'unpaidCount', c.unpaid_count,
        'overdue', c.overdue, 'overdueCount', c.overdue_count) order by c.uses desc, c.currency)
      from (
        select currency, count(*) as uses, sum(received) as received, coalesce(sum(unpaid), 0) as unpaid, count(unpaid) as unpaid_count,
          coalesce(sum(unpaid) filter (where due < p_today::text), 0) as overdue,
          count(unpaid) filter (where due < p_today::text) as overdue_count
        from (
          select currency, total as received, null::numeric as unpaid, null as due from rec
          union all
          select currency, 0, case when inv.unpaid then total end, due from inv
        ) all_documents group by currency
      ) c
    ), '[]'::jsonb),
    'unpaid', coalesce((
      select jsonb_agg(jsonb_build_object('id', u.id, 'number', u.document ->> 'number', 'customer', u.document ->> 'to',
        'due', u.due, 'total', u.total, 'currency', u.currency) order by u.due, u.issued_at)
      from (select * from inv where inv.unpaid order by due, issued_at limit 50) u
    ), '[]'::jsonb),
    'recentReceipts', coalesce((
      select jsonb_agg(jsonb_build_object('id', l.id, 'number', l.document ->> 'number', 'customer', l.document ->> 'to',
        'paidOn', l.document ->> 'paidOn', 'total', l.total, 'currency', l.currency) order by l.issued_at desc)
      from (select * from rec order by issued_at desc limit 5) l
    ), '[]'::jsonb)
  )
$$;

revoke execute on function public.document_total(jsonb), public.create_invoice(uuid, jsonb), public.cancel_invoice(uuid, uuid),
  public.issue_receipt(uuid, jsonb, jsonb, uuid), public.business_overview(uuid, date) from public, anon, authenticated;
grant execute on function public.document_total(jsonb), public.create_invoice(uuid, jsonb), public.cancel_invoice(uuid, uuid),
  public.issue_receipt(uuid, jsonb, jsonb, uuid), public.business_overview(uuid, date) to service_role;
