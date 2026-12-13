import { production } from './deployment'
import { randomBytes, randomUUID } from 'node:crypto'
import { digest, type ConvexMediaStore } from './convex-store'
import type { R2Storage } from './r2'
import { UploadQuotaError, type ProjectCapacity } from './quota'
import { maxUploadBytes } from '../src/spike-contract'

export const r2PartBytes = 8 * 1024 * 1024

export function acceptsUploadSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maxUploadBytes
}

function progress(offset: number) {
  return new Response(null, { status: 308, headers: offset > 0 ? { Range: `bytes=0-${offset - 1}` } : undefined })
}

export function createR2Ingest(store: ConvexMediaStore, storage: Pick<R2Storage,
  'createMultipart' | 'uploadPart' | 'completeMultipart' | 'abortMultipart' | 'head' | 'delete'>,
  bucket: string, mediaOrigin: string, capacity: ProjectCapacity) {
  const uploadHash = (token: string) => digest(mediaOrigin === production.media ? 'production:upload:' + token : token)
  return {
    async createUpload(projectId: string, sizeBytes: number) {
      const assetId = randomUUID()
      const uploadId = randomUUID()
      const uploadToken = randomBytes(32).toString('base64url')
      const objectKey = `projects/${projectId}/uploads/${uploadId}/source.mp4`
      const multipartId = await storage.createMultipart(bucket, objectKey)
      try {
        const input = { projectId, assetId, uploadId, bucket, objectKey, sizeBytes, multipartId, tokenHash: uploadHash(uploadToken) }
        const result = await capacity.reserve(projectId, reading => store.createMultipartUpload({ ...input, ...reading }))
        if (result.kind === 'upload_limit') {
          throw new UploadQuotaError(429, 'This project reached its hourly upload limit.', result.resetAt)
        }
        if (result.kind === 'storage_limit') {
          throw new UploadQuotaError(409, 'This upload would exceed the project’s storage limit. Delete a video to free space.')
        }
        if (result.kind !== 'accepted') throw new Error('Unexpected upload reservation result.')
      } catch (reason) {
        await storage.abortMultipart(bucket, objectKey, multipartId).catch(() => undefined)
        throw reason
      }
      return { assetId, uploadId, uploadToken, uploadUrl: new URL(`/v1/upload-parts/${uploadId}`, mediaOrigin).href }
    },

    async receivePart(request: Request, uploadId: string) {
      const token = /^Bearer ([\w-]{43})$/i.exec(request.headers.get('Authorization') ?? '')?.[1]
      if (!token) return new Response(null, { status: 401 })
      const tokenHash = uploadHash(token)
      const upload = await store.getUpload(uploadId, tokenHash)
      if (!upload) return new Response(null, { status: 404 })
      if (upload.completed) return new Response(null, { status: 201 })

      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(request.headers.get('Content-Range') ?? '')
      if (!range) return new Response(null, { status: 400 })
      const [offset, last, total] = range.slice(1).map(Number)
      if (![offset, last, total].every(Number.isSafeInteger) || total !== upload.sizeBytes || offset % r2PartBytes !== 0 ||
          offset >= total || last !== Math.min(total, offset + r2PartBytes) - 1) {
        return new Response(null, { status: 416 })
      }
      const size = last - offset + 1
      const partNumber = offset / r2PartBytes + 1
      const body = new Uint8Array(await request.arrayBuffer())
      if (body.byteLength !== size) return new Response(null, { status: 400 })

      const prepared = await store.preparePart({ uploadId, tokenHash, offset, size, partNumber, digest: digest(body) })
      if (prepared.kind === 'missing') return new Response(null, { status: 404 })
      if (prepared.kind === 'conflict') return new Response(null, { status: 409 })
      let nextOffset: number | null
      if (prepared.kind === 'stored') nextOffset = prepared.nextOffset
      else {
        const etag = await storage.uploadPart(bucket, upload.objectKey, upload.multipartId, partNumber, body)
        nextOffset = await store.recordPart({ uploadId, tokenHash, offset, size, partNumber, etag })
      }
      if (nextOffset === null) return new Response(null, { status: 409 })
      if (nextOffset < total) return progress(nextOffset)

      let object = await storage.head(bucket, upload.objectKey)
      if (!object) {
        const parts = await store.getUploadParts(uploadId, tokenHash)
        if (!parts) return new Response(null, { status: 409 })
        try {
          await storage.completeMultipart(bucket, upload.objectKey, upload.multipartId, parts)
        } catch (reason) {
          object = await storage.head(bucket, upload.objectKey)
          if (!object) throw reason
        }
        object ??= await storage.head(bucket, upload.objectKey)
      }
      if (!object) return new Response(null, { status: 503 })
      await store.finishUpload(bucket, upload.objectKey, object.etag, object.size)
      if (await store.deletedUpload(bucket, upload.objectKey)) {
        await storage.delete(bucket, upload.objectKey, object.etag)
        return new Response(null, { status: 410 })
      }
      return new Response(null, { status: object.size === total ? 201 : 409 })
    },
  }
}

export type R2Ingest = ReturnType<typeof createR2Ingest>
