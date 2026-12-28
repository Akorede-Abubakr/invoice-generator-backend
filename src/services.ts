import { createClient, type User } from '@supabase/supabase-js'
import type { CreateResult, Dependencies, IssueResult, SignIn } from './app.ts'
import type { InvoiceDocument, ReceiptSummary, StoredReceipt, Vendor } from './documents.ts'

function readVendor(user: User): Vendor {
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)
  const meta = user.user_metadata
  const logoPath = text(meta.logo_path)
  return {
    name: (text(meta.organization_name) ?? text(meta.full_name) ?? text(meta.name) ?? '').slice(0, 120),
    logoPath: logoPath?.startsWith(`${user.id}/`) ? logoPath : null,
    since: user.created_at,
  }
}

/** Quotes a search text for a PostgREST filter, so that nothing in it acts as a wildcard or syntax. */
const contains = (text: string) => `"${`%${text.replace(/[\\%_]/g, '\\$&')}%`.replace(/["\\]/g, '\\$&')}"`

export function supabaseServices(url: string, secretKey: string): Omit<Dependencies, 'allowedOrigins'> {
  const supabase = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } })

  return {
    async authenticate(accessToken): Promise<SignIn | null> {
      // Supabase checks the signature, the expiry and that the session still exists.
      const { data, error } = await supabase.auth.getUser(accessToken)
      if (error) {
        // Only a rejected token means "signed out". An outage must not sign people out.
        if (error.status && error.status >= 400 && error.status < 500 && error.status !== 429) return null
        throw error
      }
      return { userId: data.user.id, vendor: readVendor(data.user) }
    },
    receipts: {
      async issue({ userId, vendor }, document, invoiceId) {
        const { data, error } = await supabase
          .rpc('issue_receipt', { p_user: userId, p_vendor: vendor, p_document: document, p_invoice: invoiceId })
          .single<{ status: IssueResult['status']; receipt_id: string | null }>()
        if (error) throw error
        return { status: data.status, receiptId: data.receipt_id }
      },
      async find(id) {
        const { data, error } = await supabase
          .from('receipts')
          .select('vendor, document, issuedAt:issued_at')
          .eq('id', id)
          .maybeSingle<StoredReceipt>()
        if (error) throw error
        return data
      },
      async findOwn(userId, id) {
        const { data, error } = await supabase
          .from('receipts')
          .select('vendor, document, issuedAt:issued_at')
          .eq('id', id)
          .eq('user_id', userId)
          .maybeSingle<StoredReceipt>()
        if (error) throw error
        return data
      },
      async list(userId, search, offset, limit) {
        let query = supabase
          .from('receipts')
          .select('id, number:document->>number, customer:document->>to, paidOn:document->>paidOn, currency:document->>currency, total')
          .eq('user_id', userId)
        if (search) query = query.or(`document->>number.ilike.${contains(search)},document->>to.ilike.${contains(search)}`)
        const { data, error } = await query
          .order('issued_at', { ascending: false })
          .order('id')
          .range(offset, offset + limit - 1)
          .overrideTypes<ReceiptSummary[], { merge: false }>()
        if (error) throw error
        return data
      },
    },
    invoices: {
      async create(userId, document) {
        const { data, error } = await supabase
          .rpc('create_invoice', { p_user: userId, p_document: document })
          .single<{ status: CreateResult['status']; invoice_id: string | null }>()
        if (error) throw error
        return { status: data.status, invoiceId: data.invoice_id }
      },
      async find(userId, id) {
        const { data, error } = await supabase
          .from('invoices')
          .select('document, cancelled_at')
          .eq('id', id)
          .eq('user_id', userId)
          .maybeSingle<{ document: InvoiceDocument; cancelled_at: string | null }>()
        if (error) throw error
        if (!data) return null
        const receipt = await supabase.from('receipts').select('id').eq('invoice_id', id).maybeSingle()
        if (receipt.error) throw receipt.error
        return { document: data.document, status: data.cancelled_at ? 'cancelled' : receipt.data ? 'paid' : 'unpaid' }
      },
      async cancel(userId, id) {
        const { data, error } = await supabase.rpc('cancel_invoice', { p_user: userId, p_invoice: id })
        if (error) throw error
        return data === true
      },
    },
    async overview(userId, today) {
      const { data, error } = await supabase.rpc('business_overview', { p_user: userId, p_today: today })
      if (error) throw error
      return data as unknown
    },
  }
}
