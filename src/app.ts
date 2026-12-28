import cors from 'cors'
import express, { type ErrorRequestHandler, type Request, type RequestHandler } from 'express'
import {
  isDate, isId, parseInvoice, parseReceipt, publicReceipt,
  type InvoiceDocument, type ReceiptDocument, type ReceiptSummary, type StoredInvoice, type StoredReceipt, type Vendor,
} from './documents.ts'

/** The signed-in user a request comes from. */
export type SignIn = { userId: string; vendor: Vendor }
export type IssueResult = { status: 'limited' | 'closed' | 'created'; receiptId: string | null }
export type CreateResult = { status: 'limited' | 'created'; invoiceId: string | null }

export type Dependencies = {
  /** Returns the user an access token belongs to, or null if the token is not valid. */
  authenticate: (accessToken: string) => Promise<SignIn | null>
  receipts: {
    issue: (signIn: SignIn, document: ReceiptDocument, invoiceId: string | null) => Promise<IssueResult>
    find: (id: string) => Promise<StoredReceipt | null>
    findOwn: (userId: string, id: string) => Promise<StoredReceipt | null>
    /** The newest first. `search` looks in the number and the customer's name. */
    list: (userId: string, search: string, offset: number, limit: number) => Promise<ReceiptSummary[]>
  }
  invoices: {
    create: (userId: string, document: InvoiceDocument) => Promise<CreateResult>
    find: (userId: string, id: string) => Promise<StoredInvoice | null>
    /** Returns false if it can't be cancelled, for example because it is paid. */
    cancel: (userId: string, id: string) => Promise<boolean>
  }
  /** The dashboard's totals, up to a calendar date. The browser reads it as is. */
  overview: (userId: string, today: string) => Promise<unknown>
  allowedOrigins: string[]
}

const PAGE_SIZE = 30
const LIMITED = 'You’ve created a lot in the last hour. Try again later.'

export function createApp({ authenticate, receipts, invoices, overview, allowedOrigins }: Dependencies) {
  const app = express()
  app.disable('x-powered-by')

  // Looking up a receipt is public: whoever scans the QR code has no account.
  // Registered before the CORS rule below, so any address may read it.
  app.get('/api/receipts/:id', cors(), async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const id = req.params.id.toLowerCase()
    const receipt = isId(id) ? await receipts.find(id) : null
    if (receipt) res.json(publicReceipt(receipt))
    else res.status(404).json({ error: 'There is no receipt with this code.' })
  })

  app.use(cors({ origin: allowedOrigins, methods: ['GET', 'POST'], maxAge: 600 }))
  app.use(express.json({ limit: '64kb' }))

  const signIns = new WeakMap<Request, SignIn>()
  const requireSignIn: RequestHandler = async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const token = /^Bearer (\S+)$/.exec(req.get('authorization') ?? '')?.[1]
    const signIn = token ? await authenticate(token) : null
    if (!signIn) {
      res.status(401).json({ error: 'Your sign-in has ended. Sign in again.' })
      return
    }
    signIns.set(req, signIn)
    next()
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true })
  })

  app.post('/api/receipts', requireSignIn, async (req, res) => {
    const signIn = signIns.get(req)!
    if (!signIn.vendor.name) {
      res.status(400).json({ error: 'Add your business name in Settings first.' })
      return
    }
    const parsed = parseReceipt(req.body, signIn.userId)
    if ('error' in parsed) {
      res.status(400).json(parsed)
      return
    }
    const invoiceId: unknown = req.body.invoiceId ?? null
    if (invoiceId !== null && !(typeof invoiceId === 'string' && isId(invoiceId))) {
      res.status(400).json({ error: 'The receipt wasn’t valid.' })
      return
    }
    const { status, receiptId } = await receipts.issue(signIn, parsed.document, invoiceId)
    if (status === 'created') res.status(201).json({ id: receiptId })
    else if (status === 'closed') res.status(409).json({ error: 'This invoice is already paid or cancelled.' })
    else res.status(429).json({ error: LIMITED })
  })

  app.get('/api/receipts', requireSignIn, async (req, res) => {
    const { search = '', offset = '0' } = req.query
    if (typeof search !== 'string' || search.length > 80 || typeof offset !== 'string' || !/^\d{1,6}$/.test(offset)) {
      res.status(400).json({ error: 'The search wasn’t valid.' })
      return
    }
    // One more than a page tells whether there is a next one.
    const found = await receipts.list(signIns.get(req)!.userId, search.trim(), Number(offset), PAGE_SIZE + 1)
    res.json({ receipts: found.slice(0, PAGE_SIZE), hasMore: found.length > PAGE_SIZE })
  })

  // The vendor's own copy, with the customer's full name.
  app.get('/api/receipts/:id/own', requireSignIn, async (req: Request<{ id: string }>, res) => {
    const receipt = isId(req.params.id) ? await receipts.findOwn(signIns.get(req as Request)!.userId, req.params.id) : null
    if (receipt) res.json(receipt)
    else res.status(404).json({ error: 'You have no receipt at this address.' })
  })

  app.post('/api/invoices', requireSignIn, async (req, res) => {
    const parsed = parseInvoice(req.body)
    if ('error' in parsed) {
      res.status(400).json(parsed)
      return
    }
    const { status, invoiceId } = await invoices.create(signIns.get(req)!.userId, parsed.document)
    if (status === 'created') res.status(201).json({ id: invoiceId })
    else res.status(429).json({ error: LIMITED })
  })

  app.get('/api/invoices/:id', requireSignIn, async (req: Request<{ id: string }>, res) => {
    const invoice = isId(req.params.id) ? await invoices.find(signIns.get(req as Request)!.userId, req.params.id) : null
    if (invoice) res.json(invoice)
    else res.status(404).json({ error: 'You have no invoice at this address.' })
  })

  app.post('/api/invoices/:id/cancel', requireSignIn, async (req: Request<{ id: string }>, res) => {
    const done = isId(req.params.id) && (await invoices.cancel(signIns.get(req as Request)!.userId, req.params.id))
    if (done) res.json({ cancelled: true })
    else res.status(409).json({ error: 'This invoice is already paid or cancelled.' })
  })

  app.get('/api/overview', requireSignIn, async (req, res) => {
    const { today } = req.query
    if (isDate(today)) res.json(await overview(signIns.get(req)!.userId, today))
    else res.status(400).json({ error: 'The date wasn’t valid.' })
  })

  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error)
    // Malformed or oversized JSON carries a 4xx status; anything else is a fault here.
    const status = error?.status >= 400 && error?.status < 500 ? error.status : 500
    if (status === 500) console.error(error)
    res.status(status).json({ error: status === 500 ? 'Something went wrong. Try again in a moment.' : 'The request wasn’t valid.' })
  }
  app.use(handleError)

  return app
}
