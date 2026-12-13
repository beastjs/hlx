import { edgeMatches } from '../media/deployment'
import { serveMediaEdge } from './media-edge'
import { edgeOriginHeader, edgeTokenHeader } from '../media/edge-headers'

type Env = { HLX_ENVIRONMENT?: string; HLX_MEDIA_UPSTREAM?: string; HLX_DASHBOARD_ORIGIN?: string; HLX_EDGE_METADATA_TOKEN?: string }

function runnerOrigin(value: string | undefined) {
  if (!value) return undefined
  try {
    const url = new URL(value)
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost'
    if (url.username || url.password) return undefined
    if (url.protocol === 'https:' || (loopback && url.protocol === 'http:')) return url
  } catch {
    return undefined
  }
}

function runnerUnavailable(request: Request, dashboardOrigin: string | undefined) {
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' })
  const origin = request.headers.get('Origin')
  if (origin && origin === dashboardOrigin) headers.set('Access-Control-Allow-Origin', origin)
  return Response.json({ error: 'The media runner is unavailable.' }, { status: 503, headers })
}

async function recordCacheDelivery(upstream: URL, token: string, playbackId: string, response: Response) {
  try {
    const reader = response.body?.getReader()
    if (!reader) return
    let bytes = 0
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
    }
    if (bytes === 0) return

    const result = await fetch(new URL('/internal/edge-delivery', upstream), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [edgeTokenHeader]: token },
      body: JSON.stringify({ playbackId, bytes }),
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
    if (!result.ok) console.warn('Could not record cached media delivery.', result.status)
    await result.body?.cancel().catch(() => undefined)
  } catch (error) {
    console.warn('Could not record cached media delivery.', error instanceof Error ? error.message : undefined)
  }
}

export default {
  fetch(request, env, ctx) {
    if (!edgeMatches(new URL(request.url).origin, env)) return runnerUnavailable(request, undefined)
    const upstream = runnerOrigin(env.HLX_MEDIA_UPSTREAM)
    const token = env.HLX_EDGE_METADATA_TOKEN

    return serveMediaEdge(request, ctx, async incoming => {
      if (!upstream) return runnerUnavailable(incoming, env.HLX_DASHBOARD_ORIGIN)
      try {
        const path = new URL(incoming.url)
        const target = new URL(upstream)
        target.pathname = path.pathname
        target.search = path.search
        const forwarded = new Request(target, incoming)
        forwarded.headers.set(edgeOriginHeader, path.origin)
        // Resumable uploads return 308 to report the accepted byte range.
        const response = await fetch(forwarded, { redirect: 'manual' })
        if (response.status === 502 || response.status === 530) {
          await response.body?.cancel().catch(() => undefined)
          return runnerUnavailable(incoming, env.HLX_DASHBOARD_ORIGIN)
        }
        return response
      } catch {
        return runnerUnavailable(incoming, env.HLX_DASHBOARD_ORIGIN)
      }
    }, (response, cacheHit) => {
      if (!cacheHit || !response.ok || !response.body || !upstream || !token) return response

      const playbackId = new URL(request.url).pathname.split('/')[3]
      ctx.waitUntil(recordCacheDelivery(upstream, token, playbackId, response.clone()))
      return response
    })
  },
} satisfies ExportedHandler<Env>
