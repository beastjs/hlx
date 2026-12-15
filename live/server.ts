import { join } from 'node:path'
import { broadcast, ingest, startRelay, viewer } from './relay'
import { projectBackend, type Authorize } from './project'
import { secureIngest, type SecureIngest } from './tls'

export async function startLive(authorize?: Authorize, secure?: SecureIngest, testCa?: Buffer) {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, 'viewer.ts')], target: 'browser', minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  if (!build.success || !build.outputs[0]) throw new AggregateError(build.logs, 'Unable to build the live player.')
  const relay = await startRelay(authorize, secure, testCa)
  try {
    const server = Bun.serve({
      hostname: '127.0.0.1', port: 3080,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.origin !== viewer || request.method !== 'GET') return new Response(null, { status: 403 })
        const headers = { 'Cache-Control': 'no-store' }
        const match = authorize && /^\/(watch|api\/live)\/([a-f0-9]{32})$/.exec(url.pathname)
        if (match?.[1] === 'watch' || (!authorize && url.pathname === '/')) {
          return new Response(Bun.file(join(import.meta.dir, 'index.html')), { headers })
        }
        if (match?.[1] === 'api/live' || (!authorize && url.pathname === '/api/live')) {
          try { return Response.json(await relay.status(match?.[2]), { headers }) }
          catch { return new Response(null, { status: 503, headers }) }
        }
        switch (url.pathname) {
          case '/viewer.js': return new Response(build.outputs[0], { headers: { ...headers, 'Content-Type': 'text/javascript' } })
          case '/regular.woff2': return new Response(Bun.file(join(import.meta.dir, '../src/fonts/okxr.woff2')))
          case '/medium.woff2': return new Response(Bun.file(join(import.meta.dir, '../src/fonts/okxm.woff2')))
          default: return new Response(null, { status: 404 })
        }
      },
    })
    return { ...relay, async stop() { await server.stop(true); await relay.stop() } }
  } catch (error) {
    await relay.stop()
    throw error
  }
}

if (import.meta.main) {
  const [mode, ...extra] = process.argv.slice(2)
  if (extra.length || ![undefined, '--demo', '--projects', '--rtmps'].includes(mode)) throw new Error('Choose one live mode.')
  const demo = mode === '--demo'
  const secure = mode === '--rtmps' ? secureIngest(process.env) : undefined
  if (!secure && ['HLX_LIVE_INGEST_URL', 'HLX_LIVE_RTMPS_BIND', 'HLX_LIVE_TLS_CERT', 'HLX_LIVE_TLS_KEY']
    .some(name => process.env[name] !== undefined)) throw new Error('Use bun run live:rtmps with secure ingest settings.')
  const projects = mode === '--projects' || !!secure
  if (demo && !Bun.which('ffmpeg')) throw new Error('Install FFmpeg to run the test broadcast.')
  const backend = projects ? projectBackend(undefined, undefined, secure?.url) : undefined
  if (backend && !await backend()) throw new Error('The relay does not match the configured ingest endpoint.')
  const live = await startLive(backend, secure)
  let encoder: ReturnType<typeof broadcast> | undefined
  try {
    if (demo) encoder = broadcast(live.key)
    console.log(secure ? 'RTMPS listener verified for ' + secure.url :
      projects ? 'Project relay ready. Open Live channels in the owner dashboard.' : 'Watch locally at ' + viewer)
    if (!demo && !projects) console.log('OBS custom server: ' + ingest + '\nTemporary stream key: ' + live.key)
    const stop = new Promise<void>(resolve => {
      process.once('SIGINT', () => resolve())
      process.once('SIGTERM', () => resolve())
    })
    const reason = await Promise.race([stop, live.exited.then(() => 'Relay stopped.'),
      ...(encoder ? [encoder.exited.then(() => 'Test encoder stopped. Check FFmpeg H.264 and AAC support.')] : [])])
    if (reason) throw new Error(reason)
  } finally {
    if (encoder) { encoder.kill(); await encoder.exited }
    await live.stop()
  }
}
