import { createHmac, timingSafeEqual } from 'node:crypto'
import { acceptsEdgeOrigin } from './edge-headers'
import type { R2Storage } from './r2'
import type { MediaStore } from './store'
import { mediaContentType } from './worker'

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const resourcePattern = /^(?:master\.m3u8|poster\.jpg|v\d+\/(?:index\.m3u8|init_\d+\.mp4|segment-\d+\.m4s))$/
const grantSeconds = 35 * 60

export function createPlayback(store: MediaStore, storage: Pick<R2Storage, 'read'>, config: {
  bucket: string; mediaOrigin: string; secret: string;
}) {
  if (Buffer.byteLength(config.secret) < 32) throw new Error('HLX_PLAYBACK_SECRET must contain at least 32 bytes.')

  function signature(id: string, expiration: string) {
    return createHmac('sha256', config.secret).update(`${id}.${expiration}`).digest('base64url')
  }

  function validGrant(id: string, grant: string) {
    const [expiration, token, extra] = grant.split('.')
    if (extra !== undefined || !/^\d{1,12}$/.test(expiration) || Number(expiration) <= Math.floor(Date.now() / 1000) ||
        !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false
    return timingSafeEqual(Buffer.from(token), Buffer.from(signature(id, expiration)))
  }

  function urls(base: string) {
    return { manifestUrl: new URL(`${base}/master.m3u8`, config.mediaOrigin).href,
      posterUrl: new URL(`${base}/poster.jpg`, config.mediaOrigin).href }
  }

  return {
    async privateGrant(projectId: string, assetId: string) {
      if (!await store.privateOutput(assetId, projectId)) return null
      const expiration = String(Math.floor(Date.now() / 1000) + grantSeconds)
      return { ...urls(`/media/private/${assetId}/${expiration}.${signature(assetId, expiration)}`),
        expiresAt: new Date(Number(expiration) * 1000).toISOString() }
    },

    async publicInfo(playbackId: string) {
      return await store.publicOutput(playbackId) ? urls(`/media/public/${playbackId}`) : null
    },

    async media(request: Request) {
      if (!acceptsEdgeOrigin(request, config.mediaOrigin)) return new Response(null, { status: 403 })
      const [, media, access, id, ...parts] = new URL(request.url).pathname.split('/')
      if (request.method !== 'GET' || media !== 'media' || !id || !uuidPattern.test(id)) {
        return new Response(null, { status: 404 })
      }
      const isPrivate = access === 'private'
      if (!isPrivate && access !== 'public') return new Response(null, { status: 404 })
      const headers = new Headers({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' })
      if (isPrivate && !validGrant(id, parts.shift() ?? '')) return new Response(null, { status: 403, headers })
      const resource = parts.join('/')
      if (!resourcePattern.test(resource)) return new Response(null, { status: 404, headers })

      try {
        const asset = isPrivate ? await store.privateOutput(id) : await store.publicOutput(id)
        if (!asset) return new Response(null, { status: 404, headers })
        const object = await storage.read(config.bucket, `${asset.prefix}${resource}`)
        if (!object) return new Response(null, { status: 404, headers })
        headers.set('Content-Type', mediaContentType(resource))
        if (!isPrivate) headers.set('Cache-Control', 'public, max-age=0, s-maxage=60, must-revalidate')
        const length = object.headers.get('Content-Length')
        if (length && /^\d{1,12}$/.test(length) && !object.headers.get('Content-Encoding')) {
          headers.set('Content-Length', length)
          await store.recordPlayback(asset.projectId, Number(length), 0).catch(() => console.warn('Playback metrics write failed.'))
        }
        return new Response(object.body, { headers })
      } catch {
        return new Response(null, { status: 503, headers })
      }
    },
  }
}

export type MediaPlayback = ReturnType<typeof createPlayback>
