import { serveMediaEdge } from './media-edge'

type Env = { HLX_MEDIA_UPSTREAM?: string; HLX_DASHBOARD_ORIGIN?: string }

function runnerUnavailable(request: Request, dashboardOrigin: string | undefined) {
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' })
  const origin = request.headers.get('Origin')
  if (origin && origin === dashboardOrigin) headers.set('Access-Control-Allow-Origin', origin)
  return Response.json({ error: 'The media runner is unavailable.' }, { status: 503, headers })
}

export default {
  fetch(request, env, ctx) {
    return serveMediaEdge(request, ctx, async incoming => {
      if (!env.HLX_MEDIA_UPSTREAM) return runnerUnavailable(incoming, env.HLX_DASHBOARD_ORIGIN)
      try {
        const upstream = new URL(env.HLX_MEDIA_UPSTREAM)
        const loopback = upstream.hostname === '127.0.0.1' || upstream.hostname === 'localhost'
        if (!(upstream.protocol === 'https:' || (loopback && upstream.protocol === 'http:')) ||
          upstream.username || upstream.password) return runnerUnavailable(incoming, env.HLX_DASHBOARD_ORIGIN)

        const path = new URL(incoming.url)
        upstream.pathname = path.pathname
        upstream.search = path.search
        // Resumable uploads use 308 responses to report the accepted byte range.
        const response = await fetch(new Request(upstream, incoming), { redirect: 'manual' })
        if (response.status === 502 || response.status === 530) {
          await response.body?.cancel().catch(() => undefined)
          return runnerUnavailable(incoming, env.HLX_DASHBOARD_ORIGIN)
        }
        return response
      } catch {
        return runnerUnavailable(incoming, env.HLX_DASHBOARD_ORIGIN)
      }
    })
  },
} satisfies ExportedHandler<Env>
