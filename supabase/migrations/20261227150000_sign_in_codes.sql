-- One-time codes for sign-in. The Express server is the only caller: it uses the secret key,
-- and signed-in users have no access to these tables or functions.

create table if not exists public.sign_in_codes (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  code_hash text not null,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes'
);
create index if not exists sign_in_codes_session on public.sign_in_codes (session_id, created_at desc);
create index if not exists sign_in_codes_user on public.sign_in_codes (user_id, created_at desc);

create table if not exists public.verified_sessions (
  session_id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  verified_at timestamptz not null default now()
);

-- Row level security with no policies: closed to everyone but the server.
alter table public.sign_in_codes enable row level security;
alter table public.verified_sessions enable row level security;
revoke all on public.sign_in_codes, public.verified_sessions from anon, authenticated;
grant select, insert, update, delete on public.sign_in_codes, public.verified_sessions to service_role;

-- Stores a new code, unless one is already waiting. Returns:
--   verified  this sign-in is already confirmed
--   active    a code was sent earlier; a new one is allowed after retry_after seconds
--   limited   10 codes in an hour for this user
--   created   code_id was stored and must now be emailed
create or replace function public.start_sign_in_code(
  p_session uuid, p_user uuid, p_hash text, p_resend boolean
) returns table (status text, code_id uuid, retry_after integer)
language plpgsql security invoker set search_path = '' as $$
declare
  latest public.sign_in_codes;
  wait integer := 0;
  recent integer;
  oldest timestamptz;
  new_id uuid;
begin
  if exists (select 1 from public.verified_sessions v where v.session_id = p_session) then
    return query select 'verified', null::uuid, 0;
    return;
  end if;

  -- One request at a time per user, so parallel requests cannot send extra emails.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user::text, 0));

  select * into latest from public.sign_in_codes c
    where c.session_id = p_session order by c.created_at desc limit 1;
  if latest.id is not null then
    wait := greatest(0, ceil(60 - extract(epoch from clock_timestamp() - latest.created_at)))::integer;
    if wait > 0 or (not p_resend and latest.expires_at > clock_timestamp() and latest.attempts < 5) then
      return query select 'active', null::uuid, wait;
      return;
    end if;
  end if;

  select count(*), min(c.created_at) into recent, oldest from public.sign_in_codes c
    where c.user_id = p_user and c.created_at > clock_timestamp() - interval '1 hour';
  if recent >= 10 then
    return query select 'limited', null::uuid,
      greatest(1, ceil(extract(epoch from oldest + interval '1 hour' - clock_timestamp())))::integer;
    return;
  end if;

  delete from public.sign_in_codes c where c.created_at < clock_timestamp() - interval '1 day';
  insert into public.sign_in_codes (session_id, user_id, code_hash, created_at, expires_at)
    values (p_session, p_user, p_hash, clock_timestamp(), clock_timestamp() + interval '10 minutes')
    returning id into new_id;
  return query select 'created', new_id, 60;
end $$;

-- Checks the newest code of a sign-in. Returns verified, wrong, locked (5 wrong tries) or expired.
create or replace function public.verify_sign_in_code(p_session uuid, p_user uuid, p_hash text)
returns text
language plpgsql security invoker set search_path = '' as $$
declare
  latest public.sign_in_codes;
begin
  if exists (select 1 from public.verified_sessions v where v.session_id = p_session) then
    return 'verified';
  end if;

  -- The row lock makes parallel guesses queue up, so each one is counted.
  select * into latest from public.sign_in_codes c
    where c.session_id = p_session and c.user_id = p_user
    order by c.created_at desc limit 1 for update;
  if latest.id is null or latest.expires_at <= clock_timestamp() then return 'expired'; end if;
  if latest.attempts >= 5 then return 'locked'; end if;

  if latest.code_hash = p_hash then
    -- Kept but expired, so it still counts towards the hourly limit.
    update public.sign_in_codes set expires_at = clock_timestamp() where id = latest.id;
    insert into public.verified_sessions (session_id, user_id) values (p_session, p_user)
      on conflict (session_id) do nothing;
    return 'verified';
  end if;

  update public.sign_in_codes set attempts = attempts + 1 where id = latest.id;
  return case when latest.attempts + 1 >= 5 then 'locked' else 'wrong' end;
end $$;

revoke execute on function public.start_sign_in_code(uuid, uuid, text, boolean) from public, anon, authenticated;
revoke execute on function public.verify_sign_in_code(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.start_sign_in_code(uuid, uuid, text, boolean) to service_role;
grant execute on function public.verify_sign_in_code(uuid, uuid, text) to service_role;

-- For row level security policies: has the current sign-in passed the code check?
-- Add `and (select public.is_session_verified())` to the policies of every new table.
create or replace function public.is_session_verified() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.verified_sessions
    where session_id = (auth.jwt() ->> 'session_id')::uuid and user_id = auth.uid()
  )
$$;
revoke execute on function public.is_session_verified() from public, anon;
grant execute on function public.is_session_verified() to authenticated;

-- Logos now need a verified sign-in too.
drop policy if exists "Users can view their own logos" on storage.objects;
create policy "Users can view their own logos" on storage.objects
  for select to authenticated
  using (bucket_id = 'logos' and (storage.foldername(name))[1] = (select auth.uid())::text and (select public.is_session_verified()));

drop policy if exists "Users can upload their own logos" on storage.objects;
create policy "Users can upload their own logos" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'logos' and (storage.foldername(name))[1] = (select auth.uid())::text and (select public.is_session_verified()));

drop policy if exists "Users can delete their own logos" on storage.objects;
create policy "Users can delete their own logos" on storage.objects
  for delete to authenticated
  using (bucket_id = 'logos' and (storage.foldername(name))[1] = (select auth.uid())::text and (select public.is_session_verified()));
