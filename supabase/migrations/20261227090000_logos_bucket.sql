-- Public bucket for business logos. They are printed on documents, so anyone may view one by URL.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('logos', 'logos', true, 1048576, array['image/png'])
on conflict (id) do nothing;

-- Each user manages files only inside a folder named after their own user id.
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
