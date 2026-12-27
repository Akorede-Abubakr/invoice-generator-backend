import dotenv from 'dotenv'
import { createApp } from './app.ts'
import { resendMailer, supabaseServices } from './services.ts'

dotenv.config({ quiet: true })

const REQUIRED = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'RESEND_API_KEY', 'EMAIL_FROM'] as const
const missing = REQUIRED.filter((name) => !process.env[name])
if (missing.length) {
  console.error(`Missing in backend/.env: ${missing.join(', ')}. See backend/.env.example.`)
  process.exit(1)
}
const env = process.env as NodeJS.ProcessEnv & Record<(typeof REQUIRED)[number], string>

// The public key looks similar but cannot store or check codes.
if (env.SUPABASE_SECRET_KEY.startsWith('sb_publishable_')) {
  console.error('SUPABASE_SECRET_KEY in backend/.env holds the publishable key. Use the secret key, which starts with sb_secret_.')
  process.exit(1)
}

if (env.NODE_ENV === 'production' && env.EMAIL_FROM.includes('@resend.dev')) {
  console.error('EMAIL_FROM must use a domain verified in Resend. The resend.dev address is for testing only.')
  process.exit(1)
}

const app = createApp({
  ...supabaseServices(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY),
  sendCode: resendMailer(env.RESEND_API_KEY, env.EMAIL_FROM),
  hashKey: env.SUPABASE_SECRET_KEY,
  allowedOrigins: (env.FRONTEND_URL || 'http://localhost:5173').split(',').map((origin) => origin.trim().replace(/\/$/, '')),
})

const port = Number(env.PORT) || 4000
app.listen(port, (error) => {
  if (error) {
    console.error(`Could not start on port ${port}: ${error.message}`)
    process.exit(1)
  }
  console.log(`Backend running on http://localhost:${port}`)
})
