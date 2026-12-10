import { randomUUID } from 'node:crypto'
import { OAuth2Client } from 'google-auth-library'
import { maxUploadBytes } from '../src/spike-contract'
import type { MediaStorage } from './storage'
import type { MediaStore } from './store'

export function googlePushVerifier(audience: string, serviceAccount: string) {
  const google = new OAuth2Client()
  return async (request: Request) => {
    const idToken = /^Bearer (\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1]
    if (!idToken) return false
    try {
      const identity = (await google.verifyIdToken({ idToken, audience })).getPayload()
      return identity?.email_verified === true && identity.email === serviceAccount
    } catch {
      return false
    }
  }
}

export function createIngest(
  store: MediaStore,
  storage: Pick<MediaStorage, 'beginUpload' | 'metadata' | 'delete'>,
  bucket: string,
  verifyPush: (request: Request) => Promise<boolean>,
) {
  return {
    async createUpload(projectId: string, sizeBytes: number, origin: string | null) {
      const assetId = randomUUID()
      const uploadId = randomUUID()
      const objectKey = `projects/${projectId}/uploads/${uploadId}/source.mp4`
      const uploadUrl = await storage.beginUpload(bucket, objectKey, sizeBytes, origin)
      await store.createUpload({ projectId, assetId, uploadId, bucket, objectKey, sizeBytes })
      return { assetId, uploadId, uploadUrl }
    },

    async finalized(request: Request) {
      if (!await verifyPush(request)) return new Response(null, { status: 401 })
      const envelope = await request.json().catch(() => null) as {
        message?: { attributes?: Record<string, unknown> }
      } | null
      const attributes = envelope?.message?.attributes
      if (!attributes) return new Response(null, { status: 400 })
      const { eventType, bucketId, objectId, objectGeneration } = attributes
      if (eventType !== 'OBJECT_FINALIZE' || bucketId !== bucket || typeof objectId !== 'string' ||
        typeof objectGeneration !== 'string' || !/^\d+$/.test(objectGeneration)) {
        return new Response(null, { status: 204 })
      }

      if (await store.awaitingUpload(bucket, objectId)) {
        const object = await storage.metadata(bucket, objectId, objectGeneration)
        if (object) await store.finishUpload(bucket, objectId, objectGeneration, object.size)
      }
      if (await store.deletedUpload(bucket, objectId)) await storage.delete(bucket, objectId, objectGeneration)
      return new Response(null, { status: 204 })
    },
  }
}

export function acceptsUploadSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maxUploadBytes
}

export type MediaIngest = ReturnType<typeof createIngest>
