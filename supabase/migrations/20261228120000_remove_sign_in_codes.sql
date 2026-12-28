-- Sign-in no longer needs an emailed code. Takes that condition out of every rule, then
-- removes the code tables. Issued receipts, logos and photos are not touched.

drop policy if exists "Users can view their own logos" on storage.objects;
create policy "Users can view their own logos" on storage.objects
  for select to authenticated
  using (bucket_id = 'logos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "Users can upload their own logos" on storage.objects;
create policy "Users can upload their own logos" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'logos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "Users can delete their own logos" on storage.objects;
create policy "Users can delete their own logos" on storage.objects
  for delete to authenticated
  using (bucket_id = 'logos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "Users can view their own receipt photos" on storage.objects;
create policy "Users can view their own receipt photos" on storage.objects
  for select to authenticated
  using (bucket_id = 'receipt-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Still no update or delete policy: the photos of an issued receipt must not change.
drop policy if exists "Users can upload their own receipt photos" on storage.objects;
create policy "Users can upload their own receipt photos" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'receipt-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Stores a receipt. Returns "created" with its id, or "limited" after 200 in an hour.
drop function if exists public.issue_receipt(uuid, uuid, jsonb, jsonb);
create or replace function public.issue_receipt(p_user uuid, p_vendor jsonb, p_document jsonb)
returns table (status text, receipt_id uuid)
language plpgsql security invoker set search_path = '' as $$
declare
  new_id uuid;
begin
  if (select count(*) from public.receipts r where r.user_id = p_user and r.issued_at > now() - interval '1 hour') >= 200 then
    return query select 'limited', null::uuid;
    return;
  end if;
  insert into public.receipts (user_id, vendor, document) values (p_user, p_vendor, p_document) returning id into new_id;
  return query select 'created', new_id;
end $$;
revoke execute on function public.issue_receipt(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.issue_receipt(uuid, jsonb, jsonb) to service_role;

drop function if exists public.start_sign_in_code(uuid, uuid, text, boolean);
drop function if exists public.verify_sign_in_code(uuid, uuid, text);
drop function if exists public.is_session_verified();
drop table if exists public.sign_in_codes;
drop table if exists public.verified_sessions;
