import { join } from 'node:path'

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
}
const privateViewer = 'http://127.0.0.1:3080'
const privateHls = 'http://127.0.0.1:8888'
const getSegment = /^[a-zA-Z0-9_-]{1,96}[.](?:m3u8|mp4|mp|m4s|ts)$/
type Upstream = (input: string, init?: RequestInit) => Promise<Response>
type ViewerFiles = { html: string; javascript: Blob; fonts: Record<string, Blob> }

// A separate loopback HTTP origin can be tunneled without exposing the private
// viewer, MediaMTX server, or status routes for any unlisted channel.
export function publicWatch(playbackId: string, files: ViewerFiles, upstream: Upstream = fetch) {
  if (!/^[a-f0-9]{32}$/.test(playbackId)) throw new Error('Set HLX_LIVE_PUBLIC_PLAYBACK_ID to the one approved staging playback ID.')
  const watchPath = '/watch/' + playbackId
  const statusPath = '/api/live/' + playbackId
  const mediaRoot = '/live/' + playbackId + '/'
  const manifestUrl = mediaRoot + 'index.m3u8'

  return async (request: Request) => {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } })
    const url = new URL(request.url)
    const path = url.pathname
    const head = request.method === 'HEAD'
    const serve = (body: BodyInit, contentType: string) => new Response(head ? null : body, {
      headers: { ...headers, 'Content-Type': contentType },
    })
    if (path === watchPath) return serve(files.html, 'text/html; charset=utf-8')
    if (path === '/viewer.js') return serve(files.javascript, 'text/javascript; charset=utf-8')
    const font = Object.hasOwn(files.fonts, path) ? files.fonts[path] : undefined
    if (font) return serve(font, 'font/woff2')

    const signal = () => AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
    if (path === statusPath) {
      try {
        const result = await upstream(privateViewer + statusPath, { redirect: 'error', signal: signal() })
        if (!result.ok) {
          await result.body?.cancel()
          return new Response(null, { status: 503, headers })
        }
        const value: { startedAt?: unknown } = await result.json()
        const startedAt = typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt)) ? value.startedAt : null
        return serve(JSON.stringify({ startedAt, manifestUrl }), 'application/json')
      } catch {
        return new Response(null, { status: 503, headers })
      }
    }

    // fMP4 HLS uses relative playlists and segment names. Forward only files in
    // the selected channel, not redirects, arbitrary paths, or upstream headers.
    const media = path.startsWith(mediaRoot) && getSegment.test(path.slice(mediaRoot.length))
    if (!media) return new Response(null, { status: 404, headers })
    try {
      const range = request.headers.get('range')
      const target = new URL(privateHls + path)
      // The private origin is plain loopback HTTP; ask MediaMTX to use its query
      // session fallback. Do not relay its cookie-check redirect or any cookies.
      if (path === manifestUrl) target.searchParams.set('cookieCheck', '1')
      for (const [key, pattern] of [
        ['session', /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i],
        ['_HLS_msn', /^\d{1,12}$/], ['_HLS_part', /^\d{1,6}$/], ['_HLS_skip', /^(?:YES|v2)$/],
      ] as const) {
        const value = url.searchParams.get(key)
        if (value && pattern.test(value)) target.searchParams.set(key, value)
      }
      const result = await upstream(target.href, {
        method: request.method, redirect: 'error', signal: signal(),
        ...(range && /^bytes=\d*-\d*$/.test(range) ? { headers: { Range: range } } : {}),
      })
      if (![200, 206, 401, 404, 416].includes(result.status)) {
        await result.body?.cancel()
        return new Response(null, { status: 503, headers })
      }
      const contentType = path.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl'
        : path.endsWith('.ts') ? 'video/mp2t' : 'video/mp4'
      const responseHeaders = new Headers({ ...headers, 'Content-Type': contentType })
      for (const name of ['content-range', 'accept-ranges', 'content-length']) {
        const value = result.headers.get(name)
        if (value && result.headers.get('content-encoding') === null) responseHeaders.set(name, value)
      }
      return new Response(result.body, { status: result.status, headers: responseHeaders })
    } catch {
      return new Response(null, { status: 503, headers })
    }
  }
}

if (import.meta.main) {
  const playbackId = process.env.HLX_LIVE_PUBLIC_PLAYBACK_ID ?? ''
  if (!/^[a-f0-9]{32}$/.test(playbackId)) throw new Error('Set HLX_LIVE_PUBLIC_PLAYBACK_ID to the one approved staging playback ID.')
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, 'viewer.ts')], target: 'browser', minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  if (!build.success || !build.outputs[0]) throw new AggregateError(build.logs, 'Unable to build the public live player.')
  const html = (await Bun.file(join(import.meta.dir, 'index.html')).text())
    .replace('<body>', '<body data-public-watch>')
    .replace('Local broadcast', 'Live broadcast')
  const handler = publicWatch(playbackId, { html, javascript: build.outputs[0], fonts: {
    '/regular.woff2': Bun.file(join(import.meta.dir, '../src/fonts/okxr.woff2')),
    '/medium.woff2': Bun.file(join(import.meta.dir, '../src/fonts/okxm.woff2')),
  } })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 3081, fetch: handler })
  console.log('Public watch origin ready on loopback port ' + server.port + '. No tunnel was started.')
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void server.stop(true) })
}
