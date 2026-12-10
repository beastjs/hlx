import { serve, SQL } from 'bun'
import { createMediaRoutes } from './api'
import { createDashboardIdentity } from './identity'
import { createMediaStore } from './store'
import { createIngest, googlePushVerifier } from './ingest'
import { createStorage } from './storage'

function requiredEnv(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name} to start the media API.`)
  return value
}

const appOrigin = new URL(requiredEnv('HLX_APP_ORIGIN')).origin
const sql = new SQL(requiredEnv('HLX_MEDIA_DATABASE_URL'))
const identity = createDashboardIdentity(requiredEnv('FIREBASE_PROJECT_ID'), requiredEnv('CONVEX_URL'))
const store = createMediaStore(sql, appOrigin)
const ingest = process.env.HLX_SOURCE_BUCKET ? createIngest(store, createStorage(), process.env.HLX_SOURCE_BUCKET,
  googlePushVerifier(requiredEnv('HLX_PUSH_AUDIENCE'), requiredEnv('HLX_PUSH_SERVICE_ACCOUNT'))) : undefined

await sql.connect()
const server = serve({
  hostname: process.env.HLX_MEDIA_HOST ?? '127.0.0.1',
  port: Number(process.env.HLX_MEDIA_PORT ?? 3050),
  maxRequestBodySize: 64 * 1024,
  routes: createMediaRoutes(store, identity, appOrigin, ingest),
  fetch: () => Response.json({ error: 'Resource not found.' }, { status: 404 }),
})

console.log(`HLX media API listening at ${server.url}`)
