// bun hlx-receiver.mjs
import { createHmac, timingSafeEqual } from 'node:crypto'
import { Database } from 'bun:sqlite'

export function receiver(secret, db) {
  if (!secret || Buffer.byteLength(secret) < 32) throw new Error('Set HLX_WEBHOOK_SECRET to the configured signing secret.')
  db.run('CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, payload TEXT NOT NULL)')
  const save = db.prepare('INSERT INTO events VALUES (?, ?) ON CONFLICT(id) DO NOTHING')
  return async request => {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/events') {
      return new Response(null, { status: 404 })
    }
    const header = request.headers.get('HLX-Signature') || ''
    const match = /^t=(\d{1,12}),v1=([a-f0-9]{64})$/.exec(header)
    if (!match || Math.abs(Date.now() / 1000 - Number(match[1])) > 300) {
      return new Response(null, { status: 401 })
    }
    const bytes = new Uint8Array(await request.arrayBuffer())
    const digest = createHmac('sha256', secret).update(match[1] + '.').update(bytes).digest()
    if (!timingSafeEqual(digest, Buffer.from(match[2], 'hex'))) {
      return new Response(null, { status: 401 })
    }
    const text = new TextDecoder().decode(bytes)
    let event
    try { event = JSON.parse(text) } catch { return new Response(null, { status: 400 }) }
    if (typeof event?.id !== 'string' || !event.id || !event.data?.assetId ||
        !['asset.ready', 'asset.failed'].includes(event.type)) {
      return new Response(null, { status: 400 })
    }
    // Store each event once, including across restarts. Acknowledge duplicates.
    if (save.run(event.id, text).changes) console.log(event.type, event.id, event.data.assetId)
    return new Response(null, { status: 204 })
  }
}

if (import.meta.main) {
  const db = new Database('hlx-events.sqlite')
  const server = Bun.serve({
    hostname: '127.0.0.1', port: Number(process.env.PORT || 3051),
    maxRequestBodySize: 64 * 1024,
    fetch: receiver(process.env.HLX_WEBHOOK_SECRET, db),
    error: () => new Response(null, { status: 503 }),
  })
  console.log('Listening at ' + new URL('/events', server.url))
}
