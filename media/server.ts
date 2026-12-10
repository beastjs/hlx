import { serve, SQL } from 'bun'
import { createMediaRoutes } from './api'
import { createDashboardIdentity } from './identity'
import { createMediaStore } from './store'

function requiredEnv(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name} to start the media API.`)
  return value
}

const appOrigin = new URL(requiredEnv('HLX_APP_ORIGIN')).origin
const sql = new SQL(requiredEnv('HLX_MEDIA_DATABASE_URL'))
const identity = createDashboardIdentity(requiredEnv('FIREBASE_PROJECT_ID'), requiredEnv('CONVEX_URL'))

await sql.connect()
const server = serve({
  hostname: process.env.HLX_MEDIA_HOST ?? '127.0.0.1',
  port: Number(process.env.HLX_MEDIA_PORT ?? 3050),
  routes: createMediaRoutes(createMediaStore(sql, appOrigin), identity, appOrigin),
  fetch: () => Response.json({ error: 'Resource not found.' }, { status: 404 }),
})

console.log(`HLX media API listening at ${server.url}`)
