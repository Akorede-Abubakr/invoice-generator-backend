import { readdirSync, readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'

const SUPABASE_STUB = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create schema storage;
  create table auth.users (id uuid primary key);
  create function auth.jwt() returns jsonb language sql stable as $$ select nullif(current_setting('request.jwt.claims', true), '')::jsonb $$;
  create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt() ->> 'sub')::uuid $$;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id serial primary key, bucket_id text, name text);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  grant usage on schema auth, storage, public to anon, authenticated, service_role;
  grant all on storage.objects to authenticated; grant all on all sequences in schema storage to authenticated;
`

/** Runs the real migrations in an in-memory Postgres. Only Supabase's own schemas are stubbed. */
export async function createDatabase(users: string[]): Promise<PGlite> {
  const db = new PGlite()
  await db.exec(SUPABASE_STUB)
  const folder = new URL('../supabase/migrations/', import.meta.url)
  const files = readdirSync(folder).filter((name) => name.endsWith('.sql')).sort()
  // Twice, because a migration may be pasted into the SQL editor and later pushed with the CLI.
  for (const file of [...files, ...files]) await db.exec(readFileSync(new URL(file, folder), 'utf8'))
  for (const user of users) await db.query('insert into auth.users values ($1)', [user])
  return db
}

/** Runs a query as a signed-in user, the way Supabase does for requests from the browser. */
export const queryAs = (db: PGlite, user: string, sql: string) =>
  db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: user })])
    await tx.exec('set local role authenticated')
    return tx.query(sql)
  })
