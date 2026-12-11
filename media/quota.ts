import type { MediaRpc } from './convex-store'
import type { R2Storage } from './r2'

const hourMs = 60 * 60_000
const revisionAttempts = 5

export type QuotaReading = { revision: number; storedBytes: number }
export type QuotaDecision = { kind: 'accepted' | 'stale' | 'storage_limit' }
export type UploadQuotaDecision = QuotaDecision | { kind: 'upload_limit'; resetAt: number }
export type OutputQuotaDecision = QuotaDecision | { kind: 'lease_lost' }

type Snapshot = {
  revision: number
  reservedBytes: number
  usedUploads: number
  uploadLimit: number
  storageLimitBytes: number
}

export class UploadQuotaError extends Error {
  constructor(readonly status: 409 | 429, message: string, readonly retryAt?: number) {
    super(message)
  }
}

export function createProjectCapacity(rpc: MediaRpc, storage: Pick<R2Storage, 'list'>, buckets: readonly string[]) {
  const distinctBuckets = [...new Set(buckets)]

  async function bucketBytes(bucket: string, prefix: string) {
    let total = 0
    let cursor: string | undefined
    do {
      const result = await storage.list(bucket, prefix, cursor)
      if (result.bytes === null) throw new Error('R2 did not return object sizes for quota accounting.')
      total += result.bytes
      cursor = result.nextPageToken
    } while (cursor)
    return total
  }

  async function read(projectId: string) {
    const hourStart = Math.floor(Date.now() / hourMs) * hourMs
    // Read the reservation revision before R2. Convex rejects stale observations when a hold changes.
    const snapshot = await rpc<Snapshot>('quotaSnapshot', { projectId, hourStart })
    const sizes = await Promise.all(distinctBuckets.map(bucket => bucketBytes(bucket, `projects/${projectId}/`)))
    const storedBytes = sizes.reduce((total, size) => total + size, 0)
    return { ...snapshot, storedBytes, resetAt: hourStart + hourMs }
  }

  return {
    async usage(projectId: string) {
      const { uploadLimit, usedUploads, resetAt, storageLimitBytes, storedBytes, reservedBytes } = await read(projectId)
      return { uploadLimit, usedUploads, resetAt, storageLimitBytes, storageUsedBytes: storedBytes + reservedBytes }
    },
    async reserve<Result extends { kind: string }>(projectId: string, attempt: (reading: QuotaReading) => Promise<Result>) {
      for (let count = 0; count < revisionAttempts; count++) {
        const { revision, storedBytes } = await read(projectId)
        const result = await attempt({ revision, storedBytes })
        if (result.kind !== 'stale') return result
      }
      throw new Error('Project storage changed while checking capacity. Try again.')
    },
  }
}

export type ProjectCapacity = ReturnType<typeof createProjectCapacity>
