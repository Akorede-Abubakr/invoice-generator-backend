import dotenv from 'dotenv'
import { createApp } from './app.ts'
import { supabaseServices } from './services.ts'

dotenv.config({ quiet: true })

const REQUIRED = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY'] as const
const missing = REQUIRED.filter((name) => !process.env[name])
if (missing.length) {
  console.error(`Missing in backend/.env: ${missing.join(', ')}. See backend/.env.example.`)
  process.exit(1)
}
const env = process.env as NodeJS.ProcessEnv & Record<(typeof REQUIRED)[number], string>

// The public key looks similar but cannot store receipts.
if (env.SUPABASE_SECRET_KEY.startsWith('sb_publishable_')) {
  console.error('SUPABASE_SECRET_KEY in backend/.env holds the publishable key. Use the secret key, which starts with sb_secret_.')
  process.exit(1)
}

const app = createApp({
  ...supabaseServices(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY),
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
