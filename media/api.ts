import type { BunRequest } from 'bun'
import { acceptsEdgeOrigin } from './edge-headers'
import { keyPrefix, type MediaStore } from './store'
import type { MediaPlayback } from './playback'
import { acceptsUploadSize, type R2Ingest } from './r2-ingest'
import { UploadQuotaError, type ProjectCapacity } from './quota'

export type DashboardAccess =
  | { kind: 'invalidToken' }
  | { kind: 'noMembership' }
  | { kind: 'member'; projectId: string; role: 'owner' | 'member' }

export type IdentifyDashboard = (token: string, projectId: string) => Promise<DashboardAccess>

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

function errorResponse(status: number, message: string) {
  const response = Response.json({ error: message }, { status })
  if (status === 401) response.headers.set('WWW-Authenticate', 'Bearer')
  return response
}

function validateId(id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new RequestError(400, 'Invalid resource ID.')
  }
  return id
}

export function createMediaRoutes(store: MediaStore, identifyDashboard: IdentifyDashboard, appOrigin: string,
  ingest: R2Ingest, playback: MediaPlayback, readMetrics: (projectId: string) => Promise<unknown>,
  readLimits: ProjectCapacity['usage'], mediaOrigin: string) {
  async function project(request: Request, ownerOnly = false) {
    const token = /^Bearer ([^\s,]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1]
    if (!token) throw new RequestError(401, 'A bearer token is required.')

    const selectedProject = new URL(request.url).searchParams.get('projectId')
    if (token.startsWith(keyPrefix)) {
      const projectId = await store.resolveKey(token)
      if (!projectId) throw new RequestError(401, 'Invalid API key.')
      if (ownerOnly || (selectedProject !== null && selectedProject !== projectId)) {
        throw new RequestError(403, 'Project access denied.')
      }
      return projectId
    }

    if (!selectedProject || selectedProject.length > 128) throw new RequestError(400, 'A valid projectId is required.')
    const access = await identifyDashboard(token, selectedProject)
    if (access.kind === 'invalidToken') throw new RequestError(401, 'Invalid Firebase ID token.')
    if (access.kind !== 'member' || access.projectId !== selectedProject || (ownerOnly && access.role !== 'owner')) {
      throw new RequestError(403, 'Project access denied.')
    }
    return access.projectId
  }

  function route<T extends Request>(handler: (request: T) => Response | Promise<Response>) {
    return async (request: T) => {
      if (!acceptsEdgeOrigin(request, mediaOrigin)) return errorResponse(403, 'Unexpected media origin.')
      const origin = request.headers.get('Origin')
      let response: Response
      try {
        if (origin && origin !== appOrigin) throw new RequestError(403, 'Origin is not allowed.')
        response = await handler(request)
      } catch (reason) {
        if (reason instanceof RequestError) response = errorResponse(reason.status, reason.message)
        else if (reason instanceof UploadQuotaError) {
          response = errorResponse(reason.status, reason.message)
          if (reason.retryAt !== undefined) {
            response.headers.set('Retry-After', String(Math.max(1, Math.ceil((reason.retryAt - Date.now()) / 1000))))
          }
        }
        else {
          console.error('A media API request failed.')
          response = errorResponse(503, 'The media API is temporarily unavailable.')
        }
      }

      response.headers.set('Cache-Control', 'no-store')
      response.headers.append('Vary', 'Origin')
      if (origin === appOrigin) {
        response.headers.set('Access-Control-Allow-Origin', appOrigin)
        response.headers.set('Access-Control-Expose-Headers', 'Range, Retry-After')
      }
      return response
    }
  }

  const preflight = route(() => new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Content-Range',
    },
  }))

  return {
    '/v1/limits': {
      OPTIONS: preflight,
      GET: route(async request => Response.json(await readLimits(await project(request)))),
    },
    '/v1/metrics': {
      OPTIONS: preflight,
      GET: route(async request => {
        const projectId = await project(request)
        return Response.json(await readMetrics(projectId))
      }),
    },
    '/v1/upload-parts/:uploadId': {
      OPTIONS: preflight,
      PUT: route(async (request: BunRequest<'/v1/upload-parts/:uploadId'>) => {
        return ingest.receivePart(request, validateId(request.params.uploadId))
      }),
    },
    '/v1/playbacks/:playbackId': {
      OPTIONS: preflight,
      GET: route(async (request: BunRequest<'/v1/playbacks/:playbackId'>) => {
        const info = await playback?.publicInfo(validateId(request.params.playbackId))
        if (!info) throw new RequestError(404, 'Playback not found.')
        return Response.json(info)
      }),
    },
    '/v1/assets/:assetId/playback': {
      OPTIONS: preflight,
      POST: route(async (request: BunRequest<'/v1/assets/:assetId/playback'>) => {
        const projectId = await project(request)
        const grant = await playback?.privateGrant(projectId, validateId(request.params.assetId))
        if (!grant) throw new RequestError(404, 'Playback not found.')
        return Response.json(grant)
      }),
    },
    '/v1/assets/:assetId/playback-errors': {
      OPTIONS: preflight,
      POST: route(async (request: BunRequest<'/v1/assets/:assetId/playback-errors'>) => {
        const projectId = await project(request)
        if (!await store.getAsset(projectId, validateId(request.params.assetId))) throw new RequestError(404, 'Asset not found.')
        await store.recordPlayback(projectId, 0, 1)
        return new Response(null, { status: 204 })
      }),
    },
    '/v1/uploads': {
      OPTIONS: preflight,
      POST: route(async request => {
        const projectId = await project(request)
        const input = await request.json().catch(() => null) as { sizeBytes?: unknown } | null
        if (!acceptsUploadSize(input?.sizeBytes)) throw new RequestError(400, 'Choose a non-empty MP4 up to 2 GB.')
        const upload = await ingest.createUpload(projectId, input.sizeBytes)
        return Response.json(upload, { status: 201 })
      }),
    },
    '/v1/assets': {
      OPTIONS: preflight,
      GET: route(async request => {
        const projectId = await project(request)
        const after = new URL(request.url).searchParams.get('after')
        const page = await store.listAssets(projectId, after === null ? null : validateId(after))
        if (!page) throw new RequestError(400, 'Invalid asset cursor.')
        return Response.json(page)
      }),
    },
    '/v1/assets/:assetId': {
      OPTIONS: preflight,
      GET: route(async (request: BunRequest<'/v1/assets/:assetId'>) => {
        const projectId = await project(request)
        const asset = await store.getAsset(projectId, validateId(request.params.assetId))
        if (!asset) throw new RequestError(404, 'Asset not found.')
        return Response.json(asset)
      }),
      DELETE: route(async (request: BunRequest<'/v1/assets/:assetId'>) => {
        const projectId = await project(request)
        const deleted = await store.deleteAsset(projectId, validateId(request.params.assetId))
        if (!deleted) throw new RequestError(404, 'Asset not found.')
        return new Response(null, { status: 204 })
      }),
    },
    '/v1/assets/:assetId/publish': {
      OPTIONS: preflight,
      POST: route(async (request: BunRequest<'/v1/assets/:assetId/publish'>) => {
        const projectId = await project(request)
        const result = await store.publishAsset(projectId, validateId(request.params.assetId))
        if (result.kind === 'notReady') throw new RequestError(409, 'Only ready assets can be published.')
        if (result.kind === 'missing') throw new RequestError(404, 'Asset not found.')
        return Response.json(result.asset)
      }),
    },
    '/v1/assets/:assetId/unpublish': {
      OPTIONS: preflight,
      POST: route(async (request: BunRequest<'/v1/assets/:assetId/unpublish'>) => {
        const projectId = await project(request)
        const result = await store.unpublishAsset(projectId, validateId(request.params.assetId))
        if (result.kind === 'notReady') throw new RequestError(409, 'Only ready assets can be unpublished.')
        if (result.kind === 'missing') throw new RequestError(404, 'Asset not found.')
        return Response.json(result.asset)
      }),
    },
    '/v1/api-keys': {
      OPTIONS: preflight,
      POST: route(async request => Response.json(await store.issueKey(await project(request, true)), { status: 201 })),
    },
    '/v1/api-keys/:keyId': {
      OPTIONS: preflight,
      DELETE: route(async (request: BunRequest<'/v1/api-keys/:keyId'>) => {
        const projectId = await project(request, true)
        const revoked = await store.revokeKey(projectId, validateId(request.params.keyId))
        if (!revoked) throw new RequestError(404, 'API key not found.')
        return new Response(null, { status: 204 })
      }),
    },
  }
}
