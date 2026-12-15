import { createHash, randomBytes } from 'node:crypto'
import type { FunctionArgs } from 'convex/server'
import type { internal } from '../convex/_generated/api'

type Session = FunctionArgs<typeof internal.liveChannels.session>
export type Authorize = (input: Session) => Promise<boolean>
type Control = (path: string, method?: string) => Promise<Response>

export function projectBackend(site = process.env.HLX_LIVE_SITE_URL, token = process.env.HLX_LIVE_RELAY_TOKEN, ingest?: string) {
  if (!site || !/^https:\/\/[a-z0-9-]+\.convex\.site$|^http:\/\/127\.0\.0\.1:\d+$/.test(site) ||
      !token || !/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Set HLX_LIVE_SITE_URL and a dedicated 64-character hex HLX_LIVE_RELAY_TOKEN.')
  }
  async function send(input?: Session) {
    const result = await fetch(site + '/live/session', {
      method: input ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        ...(ingest ? { 'HLX-Live-Ingest': ingest } : {}) },
      body: JSON.stringify(input), redirect: 'error', signal: AbortSignal.timeout(3500),
    })
    if (!result.ok) throw new Error('Live channel service returned HTTP ' + result.status + '. Check relay settings.')
    return await result.json() === true
  }
  return send
}

export const playbackPattern = /^[a-f0-9]{32}$/
type Connection = { playbackId: string; connectionId: string }
type AuthRequest = { action: string; protocol: string; user: string; password: string; path: string; id: string }

// MediaMTX calls this private loopback handler before accepting a publication.
// Recheck active publishers independently of viewer traffic.
export function projectAuth(control: string, call: Control, authorize: Authorize, stopRelay: () => void, secure = false) {
  const endpoint = '/' + randomBytes(32).toString('hex')
  // MediaMTX reports both transports as "rtmp" during authentication, but uses separate control APIs.
  const connections = secure ? '/rtmps/conns/' : '/rtmp/conns/'
  const sessions = new Map<string, Connection>()
  let closed = false

  async function release(connection: Connection) {
    sessions.delete(connection.connectionId)
    await authorize({ ...connection, operation: { kind: 'end' } }).catch(() => false)
  }

  async function monitor(connection: Connection) {
    const id = connection.connectionId
    while (!closed) {
      await Bun.sleep(2000)
      if (closed) return
      try {
        const state = await call(connections + 'get/' + id)
        await state.body?.cancel()
        if (state.status === 404) break
        if (state.ok && await authorize({ ...connection, operation: { kind: 'renew' } })) continue
      } catch { /* Disconnect if the relay can no longer verify permission. */ }
      if (closed) return
      try {
        const result = await call(connections + 'kick/' + id, 'POST')
        await result.body?.cancel()
        if (!result.ok && result.status !== 404) stopRelay()
      } catch { stopRelay() }
      break
    }
    if (!closed) await release(connection)
  }

  async function allowed(input: AuthRequest) {
    if (input.action === 'api') return input.user === 'operator' && input.password === control
    const playbackId = /^live\/([a-f0-9]{32})$/.exec(input.path)?.[1]
    if (!playbackId || closed) return false
    if (input.action === 'read') return input.protocol === 'hls'
    if (input.action !== 'publish' || input.protocol !== 'rtmp' || input.user !== 'encoder' ||
        !/^hlx_live_[a-f0-9]{64}$/.test(input.password) || !/^[a-f0-9-]{36}$/.test(input.id)) return false
    const connection = { playbackId, connectionId: input.id }
    const keyHash = createHash('sha256').update(input.password).digest('hex')
    if (!await authorize({ ...connection, operation: { kind: 'begin', keyHash } })) return false
    if (closed) { await release(connection); return false }
    if (!sessions.has(input.id)) {
      sessions.set(input.id, connection)
      void monitor(connection)
    }
    return true
  }

  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, maxRequestBodySize: 16_384,
    async fetch(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== endpoint) return new Response(null, { status: 404 })
      try {
        if (await allowed(await request.json())) return new Response(null, { status: 204 })
      } catch { /* Fail closed. Never log encoder credentials. */ }
      return new Response(null, { status: 403 })
    },
  })
  return {
    url: 'http://127.0.0.1:' + server.port + endpoint,
    async close() {
      closed = true
      await server.stop(true)
      await Promise.all(Array.from(sessions.values(), release))
    },
  }
}
