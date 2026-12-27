import { createClient } from '@supabase/supabase-js'
import { Resend } from 'resend'
import type { Dependencies, SignIn, StartResult, VerifyResult } from './app.ts'

function readSessionId(accessToken: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString())
    return typeof payload.session_id === 'string' ? payload.session_id : undefined
  } catch {
    return undefined
  }
}

export function supabaseServices(url: string, secretKey: string): Pick<Dependencies, 'authenticate' | 'codes'> {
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
      const sessionId = readSessionId(accessToken)
      if (!sessionId || !data.user.email) return null
      return { sessionId, userId: data.user.id, email: data.user.email }
    },
    codes: {
      async start({ sessionId, userId }, hash, resend) {
        const { data, error } = await supabase
          .rpc('start_sign_in_code', { p_session: sessionId, p_user: userId, p_hash: hash, p_resend: resend })
          .single<{ status: StartResult['status']; code_id: string | null; retry_after: number }>()
        if (error) throw error
        return { status: data.status, codeId: data.code_id, retryAfter: data.retry_after }
      },
      async verify({ sessionId, userId }, hash) {
        const { data, error } = await supabase.rpc('verify_sign_in_code', { p_session: sessionId, p_user: userId, p_hash: hash })
        if (error) throw error
        return data as VerifyResult
      },
      async discard(codeId) {
        const { error } = await supabase.from('sign_in_codes').delete().eq('id', codeId)
        if (error) throw error
      },
    },
  }
}

export function resendMailer(apiKey: string, from: string): Dependencies['sendCode'] {
  const resend = new Resend(apiKey)

  return async ({ to, code, codeId }) => {
    const { error } = await resend.emails.send(
      {
        from,
        to: [to],
        subject: `${code} is your sign-in code`,
        text: `Your sign-in code for Invoice & Receipt Generator is ${code}.\n\nIt works for 10 minutes. Never share it with anyone.\n\nIf you didn't just sign in, someone else may know your password. Change it.`,
        html: `
<div style="background:#ffffff;padding:32px 16px;font-family:'Segoe UI',Arial,sans-serif;color:#12241f">
  <div style="max-width:440px;margin:0 auto">
    <p style="margin:0 0 24px;font-size:16px;font-weight:700;color:#17594a">Invoice &amp; Receipt Generator</p>
    <h1 style="margin:0 0 16px;font-size:24px;line-height:1.25">Your sign-in code</h1>
    <p style="margin:0 0 24px;padding:18px;background:#ffe28a;border-radius:8px;font-size:34px;font-weight:700;letter-spacing:8px;text-align:center">${code}</p>
    <p style="margin:0 0 16px;font-size:16px;line-height:1.5">It works for 10 minutes. Never share it with anyone.</p>
    <p style="margin:0;font-size:14px;line-height:1.5;color:#4d5f59">If you didn’t just sign in, someone else may know your password. Change it.</p>
  </div>
</div>`,
      },
      { idempotencyKey: `sign-in-code/${codeId}` },
    )
    if (error) console.error(`Resend refused a sign-in code: ${error.name}: ${error.message}`)
    return !error
  }
}
