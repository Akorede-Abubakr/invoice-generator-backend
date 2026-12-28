import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, beforeEach, test } from 'node:test'
import { createApp, type CreateResult, type IssueResult } from '../src/app.ts'
import type { InvoiceDocument } from '../src/documents.ts'
import { createDatabase, queryAs } from './database.ts'

const USER = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
const TODAY = '2026-12-28'
const db = await createDatabase([USER, OTHER])

const server = createApp({
  // The test token is simply the user id.
  authenticate: async (token) => (token === USER || token === OTHER ? { userId: token, vendor: { name: 'Shop', logoPath: null, since: '' } } : null),
  receipts: {
    issue: async ({ userId, vendor }, document, invoiceId) =>
      (await db.query<IssueResult>('select status, receipt_id as "receiptId" from public.issue_receipt($1, $2, $3, $4)', [userId, vendor, document, invoiceId])).rows[0],
    find: () => assert.fail(),
    findOwn: () => assert.fail(),
    list: () => assert.fail(),
  },
  invoices: {
    create: async (userId, document) =>
      (await db.query<CreateResult>('select status, invoice_id as "invoiceId" from public.create_invoice($1, $2)', [userId, document])).rows[0],
    async find(userId, id) {
      const { rows } = await db.query<{ document: InvoiceDocument }>('select document from public.invoices where id = $1 and user_id = $2', [id, userId])
      return rows[0] ? { document: rows[0].document, status: 'unpaid' } : null
    },
    cancel: async (userId, id) => (await db.query<{ done: boolean }>('select public.cancel_invoice($1, $2) as done', [userId, id])).rows[0].done,
  },
  overview: async (userId, today) => (await db.query<{ data: unknown }>('select public.business_overview($1, $2) as data', [userId, today])).rows[0].data,
  allowedOrigins: ['http://localhost:5173'],
}).listen(0)
const base = `http://localhost:${(server.address() as AddressInfo).port}/api/`

const invoice = {
  number: 'INV-001', from: 'Shop', to: 'Ada Obi', issued: '2026-12-01', due: '2026-12-15', currency: 'NGN', taxRate: '7.5', payment: 'Bank',
  items: [{ description: 'Bag', quantity: '3', price: '33.335' }],
}
const receipt = { ...invoice, number: 'REC-001', paidOn: '2026-12-20', method: 'Cash' }
async function call(path: string, body?: unknown, user = USER) {
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user}` },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, body: (await response.json()) as any }
}
const overview = async (user = USER) => (await call(`overview?today=${TODAY}`, undefined, user)).body

beforeEach(() => db.exec('delete from public.receipts; delete from public.invoices').then(() => {}))
after(async () => {
  server.close()
  await db.close()
})

test('a new account has an empty overview with six months', async () => {
  const data = await overview()
  assert.equal(data.invoices, 0)
  assert.equal(data.receipts, 0)
  assert.deepEqual(data.currencies, [])
  assert.deepEqual(data.months.map((m: { month: string }) => m.month), ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'])
})

test('an invoice is unpaid and overdue until its receipt is issued', async () => {
  const { status, body } = await call('invoices', invoice)
  assert.equal(status, 201)
  // 3 × 33.335 = 100.005, so 100.01 and 7.50 tax.
  let data = await overview()
  assert.deepEqual(data.currencies, [{ currency: 'NGN', received: 0, unpaid: 107.51, unpaidCount: 1, overdue: 107.51, overdueCount: 1 }])
  assert.equal(data.unpaid[0].id, body.id)
  assert.equal(data.lastInvoice, 'INV-001')

  assert.equal((await call('receipts', { ...receipt, invoiceId: body.id })).status, 201)
  data = await overview()
  assert.deepEqual(data.currencies, [{ currency: 'NGN', received: 107.51, unpaid: 0, unpaidCount: 0, overdue: 0, overdueCount: 0 }])
  assert.equal(data.unpaid.length, 0)
  assert.deepEqual([data.invoices, data.receipts], [1, 1])
  assert.deepEqual(data.months.at(-1), { month: '2026-12', invoices: 1, receipts: 1, received: { NGN: 107.51 } })
})

test('an invoice is paid only once, even when sent twice at the same time', async () => {
  const { body } = await call('invoices', invoice)
  const replies = await Promise.all([1, 2, 3].map(() => call('receipts', { ...receipt, invoiceId: body.id })))
  assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409, 409])
  assert.equal((await call(`invoices/${body.id}/cancel`, {})).status, 409)
})

test('a cancelled invoice is no longer counted and can’t be paid', async () => {
  const { body } = await call('invoices', invoice)
  assert.equal((await call(`invoices/${body.id}/cancel`, {})).status, 200)
  assert.equal((await call(`invoices/${body.id}/cancel`, {})).status, 409)
  assert.equal((await call('receipts', { ...receipt, invoiceId: body.id })).status, 409)
  assert.equal((await overview()).invoices, 0)
})

test('currencies are kept apart, and months follow the dates on the documents', async () => {
  await call('receipts', receipt)
  await call('receipts', { ...receipt, currency: 'USD', paidOn: '2026-08-31' })
  await call('receipts', { ...receipt, currency: 'USD', paidOn: '2025-01-01' })
  await call('invoices', { ...invoice, due: TODAY })
  const data = await overview()
  assert.deepEqual(data.currencies.map((c: { currency: string; received: number }) => [c.currency, c.received]), [['NGN', 107.51], ['USD', 215.02]])
  assert.equal(data.currencies[0].overdueCount, 0) // due today is not overdue yet
  assert.deepEqual(data.months[1].received, { USD: 107.51 })
  assert.equal(data.receipts, 3)
})

test('one user cannot see, cancel or pay another user’s invoice', async () => {
  const { body } = await call('invoices', invoice)
  assert.equal((await call(`invoices/${body.id}`, undefined, OTHER)).status, 404)
  assert.equal((await call(`invoices/${body.id}/cancel`, {}, OTHER)).status, 409)
  assert.equal((await call('receipts', { ...receipt, invoiceId: body.id }, OTHER)).status, 409)
  assert.equal((await overview(OTHER)).invoices, 0)
  assert.equal((await call(`invoices/${body.id}`)).body.document.to, 'Ada Obi')
  await assert.rejects(queryAs(db, USER, 'select * from public.invoices'), /permission denied/)
  await assert.rejects(queryAs(db, USER, `select public.business_overview('${OTHER}', '${TODAY}')`), /permission denied/)
})

test('rejects bad input and signed-out requests', async () => {
  for (const change of [{ due: '' }, { issued: 'x' }, { from: '' }, { items: [] }, { payment: 'x'.repeat(301) }]) assert.equal((await call('invoices', { ...invoice, ...change })).status, 400)
  assert.equal((await call('receipts', { ...receipt, invoiceId: 'x' })).status, 400)
  assert.equal((await call('overview?today=soon')).status, 400)
  for (const path of ['overview?today=2026-12-28', `invoices/${USER}`]) assert.equal((await call(path, undefined, 'nobody')).status, 401)
  assert.equal((await call('invoices', invoice, 'nobody')).status, 401)
})
