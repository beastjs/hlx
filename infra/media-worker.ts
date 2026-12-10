import { Container, getContainer } from '@cloudflare/containers'

const containerEnvNames = [
  'CONVEX_URL', 'CONVEX_SITE_URL', 'FIREBASE_PROJECT_ID', 'HLX_APP_ORIGIN', 'HLX_MEDIA_PUBLIC_ORIGIN',
  'HLX_MEDIA_SERVICE_TOKEN', 'HLX_PLAYBACK_SECRET', 'HLX_SOURCE_BUCKET', 'HLX_OUTPUT_BUCKET',
  'HLX_R2_ENDPOINT', 'HLX_R2_ACCESS_KEY_ID', 'HLX_R2_SECRET_ACCESS_KEY',
] as const

type Env = Record<typeof containerEnvNames[number], string> & {
  MEDIA_CONTAINER: DurableObjectNamespace<MediaContainer>
}

export class MediaContainer extends Container<Env> {
  defaultPort = 3050
  sleepAfter = '15m'

  constructor(ctx: ConstructorParameters<typeof Container<Env>>[0], env: Env) {
    super(ctx, env)
    this.envVars = { ...Object.fromEntries(containerEnvNames.filter(name => env[name]).map(name => [name, env[name]])),
      HLX_MEDIA_HOST: '0.0.0.0' }
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/v1/') && !url.pathname.startsWith('/media/')) return new Response(null, { status: 404 })
    const canCache = request.method === 'GET' && url.pathname.startsWith('/media/public/') && !request.headers.has('Range')
    const cacheKey = new Request(`${url.origin}${url.pathname}`)
    if (canCache) {
      const cached = await caches.default.match(cacheKey)
      if (cached) return cached
    }

    const response = await getContainer(env.MEDIA_CONTAINER, 'pilot').fetch(request)
    if (canCache && response.ok && response.headers.get('Cache-Control')?.includes('s-maxage=60')) {
      const copy = new Response(response.clone().body, response)
      copy.headers.set('Cache-Control', 'public, max-age=60, must-revalidate')
      ctx.waitUntil(caches.default.put(cacheKey, copy))
    }
    return response
  },

  async scheduled(_event: ScheduledController, env: Env) {
    const response = await fetch(new URL('/media/store', env.CONVEX_SITE_URL), {
      method: 'POST', headers: { Authorization: `Bearer ${env.HLX_MEDIA_SERVICE_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'hasPending', args: {} }),
    })
    if (!response.ok) throw new Error('Unable to check for queued media work.')
    if (await response.json() === true) {
      const result = await getContainer(env.MEDIA_CONTAINER, 'pilot').fetch(new Request('http://container/internal/health'))
      if (!result.ok) throw new Error('Unable to wake the media container.')
    }
  },
} satisfies ExportedHandler<Env>
