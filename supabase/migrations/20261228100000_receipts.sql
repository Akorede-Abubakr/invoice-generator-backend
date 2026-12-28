-- Issued receipts. The QR code on a receipt holds its id, which is random and cannot be guessed.
-- A receipt never changes once issued, so the QR code always shows what the vendor recorded.

create table if not exists public.receipts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  -- The vendor's name and logo as they were on the day.
  vendor jsonb not null,
  document jsonb not null,
  issued_at timestamptz not null default now()
);
create index if not exists receipts_user on public.receipts (user_id, issued_at desc);

-- Closed to everyone but the Express server, which decides what the public may see.
alter table public.receipts enable row level security;
revoke all on public.receipts from anon, authenticated;
grant select, insert on public.receipts to service_role;

-- Stores a receipt. Returns:
--   unverified  this sign-in has not passed the emailed code
--   limited     200 receipts in an hour for this user
--   created     stored as receipt_id
create or replace function public.issue_receipt(p_session uuid, p_user uuid, p_vendor jsonb, p_document jsonb)
returns table (status text, receipt_id uuid)
language plpgsql security invoker set search_path = '' as $$
declare
  new_id uuid;
begin
  if not exists (select 1 from public.verified_sessions v where v.session_id = p_session and v.user_id = p_user) then
    return query select 'unverified', null::uuid;
    return;
  end if;
  if (select count(*) from public.receipts r where r.user_id = p_user and r.issued_at > now() - interval '1 hour') >= 200 then
    return query select 'limited', null::uuid;
    return;
  end if;
  insert into public.receipts (user_id, vendor, document) values (p_user, p_vendor, p_document) returning id into new_id;
  return query select 'created', new_id;
end $$;
revoke execute on function public.issue_receipt(uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.issue_receipt(uuid, uuid, jsonb, jsonb) to service_role;

-- Public bucket for product photos, because anyone who scans a receipt may see them.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('receipt-photos', 'receipt-photos', true, 2097152, array['image/jpeg'])
on conflict (id) do nothing;

-- Users add photos to their own folder. There is no update or delete policy on purpose: the
-- photos of an issued receipt must not change.
drop policy if exists "Users can view their own receipt photos" on storage.objects;
create policy "Users can view their own receipt photos" on storage.objects
  for select to authenticated
  using (bucket_id = 'receipt-photos' and (storage.foldername(name))[1] = (select auth.uid())::text and (select public.is_session_verified()));

drop policy if exists "Users can upload their own receipt photos" on storage.objects;
create policy "Users can upload their own receipt photos" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'receipt-photos' and (storage.foldername(name))[1] = (select auth.uid())::text and (select public.is_session_verified()));
