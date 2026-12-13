import { production } from './deployment'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { JobStore, MediaJob } from './jobs'
import type { OutputQuotaDecision, QuotaReading, UploadQuotaDecision } from './quota'
import type { Asset, MediaStore, Publication } from './store'

type StoredAsset = Omit<Asset, 'createdAt' | 'embedUrl'> & { createdAt: string }

export type R2Upload = {
  uploadId: string; assetId: string; projectId: string; bucket: string; objectKey: string
  sizeBytes: number; multipartId: string; nextOffset: number; completed: boolean
}
export type PreparedPart = { kind: 'accepted' | 'conflict' | 'missing' } | { kind: 'stored'; nextOffset: number }

export const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

export function createMediaRpc(site: string, token: string) {
  const url = new URL('/media/store', site)
  return async function rpc<T>(op: string, args: object = {}): Promise<T> {
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ op, args }) })
    if (!response.ok) throw new Error(`Convex media operation ${op} failed (${response.status}).`)
    return await response.json() as T
  }
}

export type MediaRpc = ReturnType<typeof createMediaRpc>

export function createConvexStore(rpc: MediaRpc, appOrigin: string) {
  // Preserve beta hashes. A staging key row copied during a restore must
  // never grant access to a production project.
  const keyHash = (token: string) => digest(appOrigin === production.app ? 'production:key:' + token : token)
  function asset(row: StoredAsset): Asset {
    return { ...row, createdAt: new Date(row.createdAt), embedUrl: row.playbackId ? new URL(`/embed/${row.playbackId}`, appOrigin).href : null }
  }

  const common: MediaStore = {
    privateOutput: (assetId, projectId) => rpc('privateOutput', { assetId, projectId }),
    publicOutput: playbackId => rpc('publicOutput', { playbackId }),
    recordPlayback: (projectId, bytes, errors, cacheBytes) => rpc('recordPlayback', { projectId, bytes, errors, cacheBytes }),
    resolveKey: token => rpc('resolveKey', { tokenHash: keyHash(token) }),
    async issueKey(projectId) {
      const id = randomUUID()
      const token = `hlx_${randomBytes(32).toString('base64url')}`
      await rpc('issueKey', { projectId, keyId: id, tokenHash: keyHash(token) })
      return { id, token }
    },
    revokeKey: (projectId, keyId) => rpc('revokeKey', { projectId, keyId }),
    async listAssets(projectId, after) {
      const page = await rpc<{ data: StoredAsset[]; nextCursor: string | null } | null>('listAssets', { projectId, after })
      return page ? { data: page.data.map(asset), nextCursor: page.nextCursor } : null
    },
    async getAsset(projectId, assetId) {
      const row = await rpc<StoredAsset | null>('getAsset', { projectId, assetId })
      return row ? asset(row) : null
    },
    async publishAsset(projectId, assetId) {
      const result = await rpc<Publication<'published', StoredAsset>>('publishAsset', { projectId, assetId, playbackId: randomUUID() })
      return result.kind === 'published' ? { ...result, asset: asset(result.asset) } : result
    },
    async unpublishAsset(projectId, assetId) {
      const result = await rpc<Publication<'unpublished', StoredAsset>>('unpublishAsset', { projectId, assetId })
      return result.kind === 'unpublished' ? { ...result, asset: asset(result.asset) } : result
    },
    deleteAsset: (projectId, assetId) => rpc('deleteAsset', { projectId, assetId, jobId: randomUUID() }),
  }

  return {
    ...common,
    createMultipartUpload: (input: QuotaReading & { projectId: string; assetId: string; uploadId: string; bucket: string;
      objectKey: string; sizeBytes: number; multipartId: string; tokenHash: string }) => rpc<UploadQuotaDecision>('createUpload', input),
    deletedUpload: (bucket: string, objectKey: string) => rpc<boolean>('deletedUpload', { bucket, objectKey }),
    finishUpload: (bucket: string, objectKey: string, generation: string, size: number) => rpc('finishUpload', {
      bucket, objectKey, generation, size, jobId: randomUUID(), eventId: randomUUID(),
    }),
    getUpload: (uploadId: string, tokenHash: string) => rpc<R2Upload | null>('getUpload', { uploadId, tokenHash }),
    preparePart: (args: { uploadId: string; tokenHash: string; offset: number; size: number; partNumber: number; digest: string }) => rpc<PreparedPart>('preparePart', args),
    recordPart: (args: { uploadId: string; tokenHash: string; offset: number; size: number; partNumber: number; etag: string }) => rpc<number | null>('recordPart', args),
    getUploadParts: (uploadId: string, tokenHash: string) => rpc<{ partNumber: number; etag: string }[] | null>('getUploadParts', { uploadId, tokenHash }),
  }
}

export function createConvexJobs(rpc: MediaRpc): JobStore {
  return {
    claim: kind => rpc<MediaJob | null>('claimJob', { kind }),
    renew: (job: MediaJob) => rpc<boolean>('renewJob', { jobId: job.id, attempt: job.attempt }),
    async finishCleanup(job: MediaJob, success: boolean) {
      await rpc('finishCleanup', { jobId: job.id, attempt: job.attempt, success })
    },
    finishTranscode: (job, result) =>
      rpc<boolean>('finishTranscode', { jobId: job.id, attempt: job.attempt, result, eventId: randomUUID() }),
    reserveOutput: (job, sizeBytes, reading) =>
      rpc<OutputQuotaDecision>('reserveOutput', { jobId: job.id, attempt: job.attempt, sizeBytes, ...reading }),
    async releaseOutput(job) {
      await rpc('releaseOutput', { jobId: job.id, attempt: job.attempt })
    },
  }
}

export type ConvexMediaStore = ReturnType<typeof createConvexStore>
