import { createHmac, randomInt } from 'node:crypto'
import cors from 'cors'
import express, { type ErrorRequestHandler, type Request, type RequestHandler } from 'express'

/** One sign-in on one device. A new sign-in always has a new session id. */
export type SignIn = { sessionId: string; userId: string; email: string }

export type StartResult = {
  status: 'verified' | 'active' | 'limited' | 'created'
  codeId: string | null
  retryAfter: number
}
export type VerifyResult = 'verified' | 'wrong' | 'locked' | 'expired'

export type Dependencies = {
  /** Returns the sign-in an access token belongs to, or null if the token is not valid. */
  authenticate: (accessToken: string) => Promise<SignIn | null>
  codes: {
    start: (signIn: SignIn, hash: string, resend: boolean) => Promise<StartResult>
    verify: (signIn: SignIn, hash: string) => Promise<VerifyResult>
    discard: (codeId: string) => Promise<void>
  }
  /** Returns false if the email could not be sent. */
  sendCode: (message: { to: string; code: string; codeId: string }) => Promise<boolean>
  /** Keys the stored code hashes, so a database leak alone does not reveal codes. */
  hashKey: string
  allowedOrigins: string[]
}

const VERIFY_ERRORS: Record<Exclude<VerifyResult, 'verified'>, string> = {
  wrong: 'That code isn’t right. Check the email and try again.',
  locked: 'Too many wrong codes. Send a new code to continue.',
  expired: 'This code has expired. Send a new code to continue.',
}

export function createApp({ authenticate, codes, sendCode, hashKey, allowedOrigins }: Dependencies) {
  const app = express()
  app.disable('x-powered-by')
  app.use(cors({ origin: allowedOrigins, methods: ['GET', 'POST'], maxAge: 600 }))
  app.use(express.json({ limit: '1kb' }))

  const hash = (signIn: SignIn, code: string) =>
    createHmac('sha256', hashKey).update(`${signIn.sessionId}:${code}`).digest('hex')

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

  // Safe to call on every page load: it only emails a code when none is waiting, or when
  // `resend` is true and the last one is at least a minute old.
  app.post('/api/otp/start', requireSignIn, async (req, res) => {
    const signIn = signIns.get(req)!
    const code = randomInt(1_000_000).toString().padStart(6, '0')
    const { status, codeId, retryAfter } = await codes.start(signIn, hash(signIn, code), req.body?.resend === true)

    if (status === 'limited') {
      const minutes = Math.ceil(retryAfter / 60)
      res.status(429).json({ error: `Too many codes requested. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.` })
      return
    }
    if (status === 'created' && codeId) {
      const sent = await sendCode({ to: signIn.email, code, codeId }).catch((error: unknown) => {
        console.error('Sending a sign-in code failed:', error)
        return false
      })
      if (!sent) {
        await codes.discard(codeId) // so the user can try again straight away
        res.status(502).json({ error: 'We couldn’t send your code. Try again in a moment.' })
        return
      }
    }
    res.json({ verified: status === 'verified', retryAfter })
  })

  app.post('/api/otp/verify', requireSignIn, async (req, res) => {
    const signIn = signIns.get(req)!
    const code: unknown = req.body?.code
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Enter the 6-digit code from the email.' })
      return
    }
    const result = await codes.verify(signIn, hash(signIn, code))
    if (result === 'verified') res.json({ verified: true })
    else res.status(400).json({ error: VERIFY_ERRORS[result] })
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
