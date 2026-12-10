import { serve, SQL } from 'bun'
import { createMediaRoutes } from './api'
import { createDashboardIdentity } from './identity'
import { createMediaStore } from './store'
import { createIngest, googlePushVerifier } from './ingest'
import { createStorage } from './storage'
import { createPlayback } from './playback'

function requiredEnv(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name} to start the media API.`)
  return value
}

const appOrigin = new URL(requiredEnv('HLX_APP_ORIGIN')).origin
const sql = new SQL(requiredEnv('HLX_MEDIA_DATABASE_URL'))
const identity = createDashboardIdentity(requiredEnv('FIREBASE_PROJECT_ID'), requiredEnv('CONVEX_URL'))
const store = createMediaStore(sql, appOrigin)
const storage = createStorage()
const ingest = process.env.HLX_SOURCE_BUCKET ? createIngest(store, storage, process.env.HLX_SOURCE_BUCKET,
  googlePushVerifier(requiredEnv('HLX_PUSH_AUDIENCE'), requiredEnv('HLX_PUSH_SERVICE_ACCOUNT'))) : undefined
const playback = process.env.HLX_OUTPUT_BUCKET ? createPlayback(store, storage, { bucket: process.env.HLX_OUTPUT_BUCKET,
  mediaOrigin: requiredEnv('HLX_MEDIA_PUBLIC_ORIGIN'), secret: requiredEnv('HLX_PLAYBACK_SECRET') }) : undefined

await sql.connect()
const server = serve({
  hostname: process.env.HLX_MEDIA_HOST ?? '127.0.0.1',
  port: Number(process.env.HLX_MEDIA_PORT ?? 3050),
  maxRequestBodySize: 64 * 1024,
  routes: createMediaRoutes(store, identity, appOrigin, ingest, playback),
  fetch: request => playback?.media(request) ?? Response.json({ error: 'Resource not found.' }, { status: 404 }),
})

console.log(`HLX media API listening at ${server.url}`)
