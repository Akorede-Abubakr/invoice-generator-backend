import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { createApp, type SignIn } from '../src/app.ts'

// Runs the real migrations in an in-memory Postgres. Only Supabase's own schemas are stubbed.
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
const USER = '00000000-0000-4000-8000-000000000001'
const session = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const db = new PGlite()
const emails: { to: string; code: string }[] = []
let emailWorks = true
let base = ''
let sessions = 0
let token = ''

const app = createApp({
  // The test token is simply the session id.
  authenticate: async (accessToken): Promise<SignIn | null> =>
    /^[0-9a-f-]{36}$/.test(accessToken) ? { sessionId: accessToken, userId: USER, email: 'delivered@resend.dev' } : null,
  codes: {
    async start(signIn, hash, resend) {
      const { rows } = await db.query<{ status: 'created'; code_id: string; retry_after: number }>(
        'select * from public.start_sign_in_code($1, $2, $3, $4)', [signIn.sessionId, signIn.userId, hash, resend])
      return { status: rows[0].status, codeId: rows[0].code_id, retryAfter: rows[0].retry_after }
    },
    async verify(signIn, hash) {
      const { rows } = await db.query<{ r: 'verified' }>('select public.verify_sign_in_code($1, $2, $3) as r', [signIn.sessionId, signIn.userId, hash])
      return rows[0].r
    },
    async discard(id) {
      await db.query('delete from public.sign_in_codes where id = $1', [id])
    },
  },
  sendCode: async ({ to, code }) => {
    if (emailWorks) emails.push({ to, code })
    return emailWorks
  },
  hashKey: 'test-key',
  allowedOrigins: ['http://localhost:5173'],
})
const server = app.listen(0)

async function call(path: string, body: unknown = {}, bearer = token) {
  const response = await fetch(`${base}/api/otp/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as { verified?: boolean; retryAfter?: number; error?: string } }
}
const age = (minutes: number) =>
  db.query(`update public.sign_in_codes set created_at = created_at - $1 * interval '1 minute', expires_at = expires_at - $1 * interval '1 minute'`, [minutes])
const wrong = (code: string) => (code === '000000' ? '111111' : '000000')

before(async () => {
  await db.exec(SUPABASE_STUB)
  const folder = new URL('../supabase/migrations/', import.meta.url)
  const files = readdirSync(folder).filter((name) => name.endsWith('.sql')).sort()
  // Twice, because a migration may be pasted into the SQL editor and later pushed with the CLI.
  for (const file of [...files, ...files]) await db.exec(readFileSync(new URL(file, folder), 'utf8'))
  await db.query('insert into auth.users values ($1)', [USER])
  base = `http://localhost:${(server.address() as AddressInfo).port}`
})
beforeEach(async () => {
  await db.exec('delete from public.sign_in_codes; delete from public.verified_sessions')
  emails.length = 0
  emailWorks = true
  token = session(++sessions)
})
after(async () => {
  server.close()
  await db.close()
})

test('emails a code, and the right code verifies the sign-in', async () => {
  assert.deepEqual((await call('start')).body, { verified: false, retryAfter: 60 })
  assert.equal(emails.length, 1)
  assert.match(emails[0].code, /^\d{6}$/)
  assert.equal((await call('verify', { code: emails[0].code })).body.verified, true)
  assert.equal((await call('start')).body.verified, true)
  assert.equal(emails.length, 1)
})

test('a new sign-in needs its own code', async () => {
  await call('start')
  await call('verify', { code: emails[0].code })
  token = session(++sessions)
  assert.equal((await call('verify', { code: emails[0].code })).status, 400)
  assert.equal((await call('start')).body.verified, false)
  assert.equal(emails.length, 2)
})

test('reloading does not send another email, and resending waits a minute', async () => {
  await Promise.all([call('start'), call('start')])
  await call('start', { resend: true })
  assert.equal(emails.length, 1)
  await age(2)
  await call('start')
  assert.equal(emails.length, 1)
  await call('start', { resend: true })
  assert.equal(emails.length, 2)
  if (emails[0].code !== emails[1].code) assert.equal((await call('verify', { code: emails[0].code })).status, 400)
  assert.equal((await call('verify', { code: emails[1].code })).body.verified, true)
})

test('five wrong codes lock the code, even when sent at once', async () => {
  await call('start')
  const replies = await Promise.all(Array.from({ length: 8 }, () => call('verify', { code: wrong(emails[0].code) })))
  assert.equal(replies.filter((r) => r.body.error?.startsWith('That code')).length, 4)
  assert.match((await call('verify', { code: emails[0].code })).body.error!, /Too many wrong codes/)
})

test('codes expire after 10 minutes', async () => {
  await call('start')
  await age(11)
  assert.match((await call('verify', { code: emails[0].code })).body.error!, /expired/)
  await call('start')
  assert.equal(emails.length, 2)
})

test('a user gets at most 10 codes an hour, across sign-ins', async () => {
  for (let i = 0; i < 10; i++) {
    token = session(++sessions)
    await call('start')
  }
  token = session(++sessions)
  assert.equal((await call('start')).status, 429)
  assert.equal(emails.length, 10)
})

test('a failed email can be retried straight away', async () => {
  emailWorks = false
  assert.equal((await call('start')).status, 502)
  emailWorks = true
  assert.equal((await call('start')).status, 200)
  assert.equal(emails.length, 1)
})

test('rejects bad tokens and malformed input', async () => {
  assert.equal((await call('start', {}, 'nonsense')).status, 401)
  await call('start')
  for (const code of ['12345', '1234567', 'abcdef', 123456, null]) assert.equal((await call('verify', { code })).status, 400)
  const broken = await fetch(`${base}/api/otp/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: '{' })
  assert.equal(broken.status, 400)
})

test('signed-in users cannot reach the code tables, and logos need a verified sign-in', async () => {
  await call('start')
  const claims = JSON.stringify({ sub: USER, session_id: token })
  const asUser = (sql: string) =>
    db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [claims])
      await tx.exec('set local role authenticated')
      return tx.query(sql)
    })
  const upload = `insert into storage.objects (bucket_id, name) values ('logos', '${USER}/a.png')`
  await assert.rejects(asUser('select * from public.sign_in_codes'), /permission denied/)
  await assert.rejects(asUser(`insert into public.verified_sessions values ('${token}', '${USER}')`), /permission denied/)
  await assert.rejects(asUser(`select public.verify_sign_in_code('${token}', '${USER}', 'x')`), /permission denied/)
  await assert.rejects(asUser(upload), /row-level security/)
  await call('verify', { code: emails[0].code })
  await asUser(upload)
  await assert.rejects(asUser(`insert into storage.objects (bucket_id, name) values ('logos', 'someone-else/a.png')`), /row-level security/)
})
