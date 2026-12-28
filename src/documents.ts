/** Who issues a receipt, read from their account and not from what they typed on the receipt. */
export type Vendor = { name: string; logoPath: string | null; since: string }

type BaseDocument = {
  number: string
  from: string
  to: string
  currency: string
  taxRate: string
  items: { description: string; quantity: string; price: string }[]
}
export type InvoiceDocument = BaseDocument & { issued: string; due: string; payment: string }
export type ReceiptDocument = BaseDocument & {
  paidOn: string
  method: string
  /** `photo` is a path in the receipt-photos bucket. */
  items: { description: string; quantity: string; price: string; photo?: string }[]
  /** Photos of receipts from before each item had its own. */
  photos: string[]
}

export type StoredReceipt = { vendor: Vendor; document: ReceiptDocument; issuedAt: string }
export type ReceiptSummary = { id: string; number: string; customer: string; paidOn: string; currency: string; total: number }
export type StoredInvoice = { document: InvoiceDocument; status: 'unpaid' | 'paid' | 'cancelled' }

const MAX_ITEMS = 100
const MAX_PHOTOS = 20
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const UUID_PATTERN = new RegExp(`^${UUID}$`)
export const isId = (value: string) => UUID_PATTERN.test(value)

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed && trimmed.length <= max ? trimmed : null
}

/** An empty number counts as 0, the same as on screen. */
function number(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length > 20) return null
  const parsed = Number(value)
  return parsed >= 0 && parsed <= max ? String(parsed) : null
}

export const isDate = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))

type Parsed<T> = { document: T } | { error: string }

/** The part invoices and receipts share. Only known fields are kept. */
function parseBase(body: Record<string, unknown>): Parsed<BaseDocument> {
  const documentNumber = text(body.number, 20)
  if (!documentNumber) return { error: 'Add a number, like INV-001.' }
  const from = text(body.from, 80)
  if (!from) return { error: 'Add your business name.' }

  const to = body.to === '' ? '' : text(body.to, 80)
  const taxRate = number(body.taxRate, 100)
  const currency = typeof body.currency === 'string' && /^[A-Z]{3}$/.test(body.currency) ? body.currency : null
  if (to === null || !taxRate || !currency) return { error: 'Some details weren’t valid.' }

  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_ITEMS)
    return { error: `Add between 1 and ${MAX_ITEMS} items.` }
  const items: BaseDocument['items'] = []
  for (const item of body.items as unknown[]) {
    if (!isRecord(item)) return { error: 'Some details weren’t valid.' }
    const description = text(item.description, 120)
    if (!description) return { error: 'Give every item a name.' }
    const quantity = number(item.quantity, 1e9)
    const price = number(item.price, 1e12)
    if (!quantity || !price) return { error: `Check the quantity and price of “${description}”.` }
    items.push({ description, quantity, price })
  }
  return { document: { number: documentNumber, from, to, currency, taxRate, items } }
}

export function parseInvoice(body: unknown): Parsed<InvoiceDocument> {
  if (!isRecord(body)) return { error: 'The invoice wasn’t valid.' }
  const base = parseBase(body)
  if ('error' in base) return base
  if (!isDate(body.issued) || !isDate(body.due)) return { error: 'Choose the issue date and the due date.' }
  const payment = body.payment === '' ? '' : text(body.payment, 300)
  if (payment === null) return { error: 'The payment details weren’t valid.' }
  return { document: { ...base.document, issued: body.issued, due: body.due, payment } }
}

export function parseReceipt(body: unknown, userId: string): Parsed<ReceiptDocument> {
  if (!isRecord(body)) return { error: 'The receipt wasn’t valid.' }
  const base = parseBase(body)
  if ('error' in base) return base
  if (!isDate(body.paidOn)) return { error: 'Choose the date it was paid.' }
  const method = text(body.method, 30)
  if (!method) return { error: 'Choose how it was paid.' }

  // Only photos from the vendor's own folder.
  const photoPath = new RegExp(`^${userId}/${UUID}\\.jpg$`)
  const isPhoto = (path: unknown): path is string => typeof path === 'string' && photoPath.test(path)
  const photos = body.photos ?? []
  // parseBase has checked that these are the same items, in the same order.
  const itemPhotos = (body.items as Record<string, unknown>[]).map((item) => item.photo ?? null)
  const count = itemPhotos.filter((path) => path !== null).length
  if (count > MAX_PHOTOS) return { error: `A receipt can have up to ${MAX_PHOTOS} photos.` }
  if (!Array.isArray(photos) || photos.length > MAX_PHOTOS || !photos.every(isPhoto) || !itemPhotos.every((path) => path === null || isPhoto(path)))
    return { error: 'The product photos weren’t valid.' }

  const items = base.document.items.map((item, index) => {
    const photo = itemPhotos[index]
    return photo ? { ...item, photo } : item
  })
  return { document: { ...base.document, items, paidOn: body.paidOn, method, photos } }
}

/** "Ada Obi" becomes "A•• O••": enough to compare with the paper, without publishing the name. */
const maskName = (name: string) => name.split(/\s+/).filter(Boolean).map((word) => `${[...word][0]}••`).join(' ')

/** What anyone who scans the QR code sees. */
export const publicReceipt = ({ vendor, document, issuedAt }: StoredReceipt) => ({
  vendor,
  issuedAt,
  document: { ...document, to: maskName(document.to) },
})
