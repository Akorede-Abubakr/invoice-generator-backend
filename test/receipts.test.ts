import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, beforeEach, test } from 'node:test'
import { createApp, type IssueResult } from '../src/app.ts'
import type { StoredReceipt } from '../src/documents.ts'
import { createDatabase, queryAs } from './database.ts'

const USER = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
const TOKEN = 'valid-token'
const PHOTO = `${USER}/20000000-0000-4000-8000-000000000001.jpg`

const db = await createDatabase([USER, OTHER])
let vendorName = 'Lagoon Studio'
const listed: unknown[] = []

const server = createApp({
  authenticate: async (token) =>
    token === TOKEN
      ? { userId: USER, vendor: { name: vendorName, logoPath: null, since: '2026-01-01T00:00:00Z' } }
      : null,
  receipts: {
    async issue({ userId, vendor }, document, invoiceId) {
      const { rows } = await db.query<IssueResult>(
        'select status, receipt_id as "receiptId" from public.issue_receipt($1, $2, $3, $4)', [userId, vendor, document, invoiceId])
      return rows[0]
    },
    async find(id) {
      const { rows } = await db.query<StoredReceipt>('select vendor, document, issued_at as "issuedAt" from public.receipts where id = $1', [id])
      return rows[0] ?? null
    },
    async findOwn(userId, id) {
      const { rows } = await db.query<StoredReceipt>('select vendor, document, issued_at as "issuedAt" from public.receipts where id = $1 and user_id = $2', [id, userId])
      return rows[0] ?? null
    },
    async list(userId, search, offset, limit) {
      listed.push({ userId, search, offset, limit })
      return Array.from({ length: Math.min(limit, 65 - offset) }, (_, i) => ({ id: String(offset + i), number: 'REC', customer: '', paidOn: '', currency: 'NGN', total: 1 }))
    },
  },
  invoices: { create: () => assert.fail(), find: () => assert.fail(), cancel: () => assert.fail() },
  overview: () => assert.fail(),
  allowedOrigins: ['http://localhost:5173'],
}).listen(0)
const base = `http://localhost:${(server.address() as AddressInfo).port}/api/receipts`

const receipt = {
  number: 'REC-001', from: 'Lagoon Studio', to: 'Ada Obi', paidOn: '2026-12-28', method: 'Cash', currency: 'NGN', taxRate: '7.5',
  items: [{ description: 'Leather bag', quantity: '2', price: '15000' }], photos: [PHOTO],
}
const issue = async (body: unknown = receipt, token = TOKEN) => {
  const response = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
  return { status: response.status, body: (await response.json()) as { id?: string; error?: string } }
}
const look = (id: string, origin = 'https://anywhere.example') => fetch(`${base}/${id}`, { headers: { Origin: origin } })

beforeEach(async () => {
  await db.exec('delete from public.receipts')
  vendorName = 'Lagoon Studio'
})
after(async () => {
  server.close()
  await db.close()
})

test('an issued receipt can be looked up by anyone, with the customer’s name hidden', async () => {
  const { status, body } = await issue()
  assert.equal(status, 201)
  const response = await look(body.id!)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  const found = (await response.json()) as StoredReceipt
  assert.equal(found.vendor.name, 'Lagoon Studio')
  assert.deepEqual(found.document, { ...receipt, to: 'A•• O••' })
})

test('the vendor is the account’s name, whatever is typed on the receipt or sent along', async () => {
  const { body } = await issue({ ...receipt, from: 'Famous Brand', vendor: { name: 'Famous Brand' } })
  vendorName = 'Renamed Later'
  const found = (await (await look(body.id!)).json()) as StoredReceipt
  assert.equal(found.vendor.name, 'Lagoon Studio')
  assert.equal(found.document.from, 'Famous Brand')
})

test('each item keeps its own photo', async () => {
  const items = [{ ...receipt.items[0], photo: PHOTO }, { description: 'Belt', quantity: '1', price: '5' }]
  const { body } = await issue({ ...receipt, items, photos: undefined })
  assert.deepEqual(((await (await look(body.id!)).json()) as StoredReceipt).document.items, items)
})

test('vendors can list their receipts page by page and open their own copy', async () => {
  const get = async (path: string, token = TOKEN) => {
    const response = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } })
    return { status: response.status, body: (await response.json()) as any }
  }
  const first = await get('?search=%20ada%20')
  assert.deepEqual([first.body.receipts.length, first.body.hasMore], [30, true])
  assert.deepEqual(listed.at(-1), { userId: USER, search: 'ada', offset: 0, limit: 31 })
  const last = await get('?offset=60')
  assert.deepEqual([last.body.receipts.length, last.body.hasMore], [5, false])
  for (const bad of ['?offset=-1', '?offset=x', `?search=${'x'.repeat(81)}`]) assert.equal((await get(bad)).status, 400)
  assert.equal((await get('', 'nobody')).status, 401)

  const { body } = await issue()
  assert.equal((await get(`/${body.id}/own`)).body.document.to, 'Ada Obi')
  assert.equal((await get(`/${body.id}/own`, 'nobody')).status, 401)
  await db.query('update public.receipts set user_id = $1 where id = $2', [OTHER, body.id])
  assert.equal((await get(`/${body.id}/own`)).status, 404)
})

test('unknown and malformed codes are not found', async () => {
  for (const id of ['30000000-0000-4000-8000-000000000001', 'nonsense', "' or 1=1"]) assert.equal((await look(encodeURIComponent(id))).status, 404)
})

test('issuing needs a signed-in user with a business name', async () => {
  assert.equal((await issue(receipt, 'nobody')).status, 401)
  vendorName = ''
  assert.equal((await issue()).status, 400)
})

test('rejects incomplete receipts and other people’s photos', async () => {
  const item = receipt.items[0]
  const bad = [
    { number: '' }, { from: ' ' }, { paidOn: '' }, { paidOn: '2026-99-99' }, { currency: 'naira' }, { taxRate: '101' }, { items: [] },
    { items: [{ ...item, description: '' }] }, { items: [{ ...item, price: '-1' }] }, { items: [{ ...item, price: 'abc' }] },
    { items: Array(101).fill(item) }, { photos: [PHOTO.replace(USER, OTHER)] }, { photos: [`${USER}/../x.jpg`] }, { photos: Array(21).fill(PHOTO) },
    { items: [{ ...item, photo: PHOTO.replace(USER, OTHER) }] }, { items: [{ ...item, photo: 5 }] }, { items: Array(21).fill({ ...item, photo: PHOTO }) },
  ]
  for (const change of bad) assert.equal((await issue({ ...receipt, ...change })).status, 400, JSON.stringify(change).slice(0, 80))
  assert.equal((await db.query('select 1 from public.receipts')).rows.length, 0)
})

test('a user can issue at most 200 receipts an hour', async () => {
  await db.query(`insert into public.receipts (user_id, vendor, document) select $1, '{}', '{}' from generate_series(1, 200)`, [USER])
  assert.equal((await issue()).status, 429)
})

test('users cannot reach the receipts table, or change photos', async () => {
  const add = (bucket: string, folder: string) => `insert into storage.objects (bucket_id, name) values ('${bucket}', '${folder}/a')`
  const as = (sql: string) => queryAs(db, USER, sql)
  await assert.rejects(as('select * from public.receipts'), /permission denied/)
  await assert.rejects(as(`select public.issue_receipt('${USER}', '{}', '{}', null)`), /permission denied/)
  for (const bucket of ['logos', 'receipt-photos']) {
    await assert.rejects(as(add(bucket, OTHER)), /row-level security/)
    await as(add(bucket, USER))
  }
  // Their own logo can go, but the photos of issued receipts stay.
  await as('delete from storage.objects')
  const { rows } = await db.query<{ bucket_id: string }>('select bucket_id from storage.objects')
  assert.deepEqual(rows.map((row) => row.bucket_id), ['receipt-photos'])
})

test('nothing of the old sign-in codes is left in the database', async () => {
  const { rows } = await db.query(`
    select relname as name from pg_class where relname in ('sign_in_codes', 'verified_sessions')
    union all select proname from pg_proc where proname in ('start_sign_in_code', 'verify_sign_in_code', 'is_session_verified')`)
  assert.deepEqual(rows, [])
})
