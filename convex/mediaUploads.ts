import { ConvexError, v } from 'convex/values'
import { markDeleted } from './mediaAssets'
import { internalMutation, internalQuery } from './_generated/server'
import { appendMediaEvent, assetId, byObject, getAsset, projectId, queueMediaJob, type MediaDb } from './mediaModel'
import { finishSourceReservation, quotaReading, reserveUpload, uploadQuotaDecision } from './mediaQuotas'

const location = { bucket: v.string(), objectKey: v.string() }
const uploadAuth = { uploadId: v.string(), tokenHash: v.string() }
const part = { offset: v.number(), size: v.number(), partNumber: v.number() }
const partLimit = 10_000
const inactivityMs = 24 * 60 * 60 * 1000
const expiryBatch = 50

// Only open sessions have a deadline. Upgraded sessions get a full grace
// period on their first scan because their last activity was not recorded.
export const expireInactive = internalMutation({
  args: {},
  returns: v.object({ initialized: v.number(), expired: v.number() }),
  handler: async ctx => {
    const now = Date.now()
    const [legacy, expired] = await Promise.all([
      ctx.db.query('mediaAssets').withIndex('by_state_deleted_and_upload_expiry', index =>
        index.eq('state', 'awaiting_upload').eq('deletedAt', null).eq('uploadExpiresAt', undefined),
      ).take(expiryBatch),
      ctx.db.query('mediaAssets').withIndex('by_state_deleted_and_upload_expiry', index =>
        index.eq('state', 'awaiting_upload').eq('deletedAt', null).gte('uploadExpiresAt', 0).lte('uploadExpiresAt', now),
      ).take(expiryBatch),
    ])
    for (const asset of legacy) {
      await ctx.db.patch('mediaAssets', asset._id, { uploadExpiresAt: now + inactivityMs })
    }
    for (const asset of expired) {
      await markDeleted(ctx, asset, 'expiry-' + asset._id, now)
    }
    return { initialized: legacy.length, expired: expired.length }
  },
})

function uploadById(db: MediaDb, uploadId: string) {
  return db.query('mediaUploads').withIndex('by_upload_id', index => index.eq('uploadId', uploadId)).unique()
}

async function uploadForToken(db: MediaDb, uploadId: string, tokenHash: string) {
  const upload = await uploadById(db, uploadId)
  if (!upload || upload.tokenHash !== tokenHash) return null
  const asset = await getAsset(db, upload.assetId)
  if (asset?.deletedAt !== null || (asset.uploadExpiresAt !== undefined && asset.uploadExpiresAt <= Date.now())) return null
  return { upload, asset }
}

function partByNumber(db: MediaDb, uploadId: string, partNumber: number) {
  return db.query('mediaParts').withIndex('by_upload_and_number', index => index.eq('uploadId', uploadId).eq('partNumber', partNumber)).unique()
}

export const createUpload = internalMutation({
  args: { projectId, assetId, ...uploadAuth, ...location, sizeBytes: v.number(), multipartId: v.string(), ...quotaReading },
  returns: uploadQuotaDecision,
  handler: async ({ db }, { projectId, revision, storedBytes, ...upload }) => {
    if (!Number.isSafeInteger(upload.sizeBytes) || upload.sizeBytes <= 0 || upload.sizeBytes > 2_000_000_000) {
      throw new ConvexError('Upload size is out of range.')
    }
    const existing = await uploadById(db, upload.uploadId)
    const existingAsset = await getAsset(db, upload.assetId)
    if (existing) {
      const matches = existing.assetId === upload.assetId && existing.bucket === upload.bucket &&
        existing.objectKey === upload.objectKey && existing.sizeBytes === upload.sizeBytes &&
        existing.multipartId === upload.multipartId && existing.tokenHash === upload.tokenHash &&
        existingAsset?.projectId === projectId
      if (matches) return { kind: 'accepted' } as const
      throw new ConvexError('Duplicate upload ID.')
    }
    if (existingAsset || await byObject(db, upload.bucket, upload.objectKey)) throw new ConvexError('Duplicate media source.')
    if (!await db.get('projects', projectId)) throw new ConvexError('Project not found.')
    const createdAt = Date.now()
    const decision = await reserveUpload(db, projectId, upload.sizeBytes, revision, storedBytes, createdAt)
    if (decision.kind !== 'accepted') return decision
    await db.insert('mediaAssets', { assetId: upload.assetId, projectId, state: 'awaiting_upload', createdAt, uploadExpiresAt: createdAt + inactivityMs, deletedAt: null, quotaSource: 'reserved' })
    await db.insert('mediaUploads', { ...upload, nextOffset: 0, partsRecorded: 0 })
    return decision
  },
})

export const getUpload = internalQuery({
  args: uploadAuth,
  returns: v.union(v.null(), v.object({
    uploadId: v.string(), assetId, projectId, ...location, sizeBytes: v.number(), multipartId: v.string(), nextOffset: v.number(), completed: v.boolean(),
  })),
  handler: async ({ db }, { uploadId, tokenHash }) => {
    const session = await uploadForToken(db, uploadId, tokenHash)
    if (!session) return null
    const { upload, asset } = session
    return {
      uploadId,
      assetId: upload.assetId,
      projectId: asset.projectId,
      bucket: upload.bucket,
      objectKey: upload.objectKey,
      sizeBytes: upload.sizeBytes,
      multipartId: upload.multipartId,
      nextOffset: upload.nextOffset,
      completed: upload.completedAt !== undefined,
    }
  },
})

export const preparePart = internalMutation({
  args: { ...uploadAuth, ...part, digest: v.string() },
  returns: v.union(v.object({ kind: v.literal('accepted') }), v.object({ kind: v.literal('stored'), nextOffset: v.number() }),
    v.object({ kind: v.literal('conflict') }), v.object({ kind: v.literal('missing') })),
  handler: async ({ db }, { uploadId, tokenHash, offset, size, partNumber, digest }) => {
    const session = await uploadForToken(db, uploadId, tokenHash)
    if (!session) return { kind: 'missing' } as const
    const { upload } = session
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 1 ||
        !Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > partLimit ||
        offset + size > upload.sizeBytes || !/^[0-9a-f]{64}$/.test(digest)) return { kind: 'conflict' } as const

    if (partNumber <= upload.partsRecorded) {
      const stored = await partByNumber(db, uploadId, partNumber)
      if (stored?.offset !== offset || stored.size !== size || stored.digest !== digest) return { kind: 'conflict' } as const
      if (upload.completedAt === undefined) {
        await db.patch('mediaAssets', session.asset._id, { uploadExpiresAt: Date.now() + inactivityMs })
      }
      return { kind: 'stored' as const, nextOffset: upload.nextOffset }
    }
    if (upload.completedAt !== undefined || offset !== upload.nextOffset || partNumber !== upload.partsRecorded + 1) {
      return { kind: 'conflict' } as const
    }
    const pending = upload.pending
    if (pending && (pending.digest !== digest || pending.offset !== offset || pending.size !== size || pending.partNumber !== partNumber)) {
      return { kind: 'conflict' } as const
    }
    // Protect the transfer to R2 even if the previous deadline is close.
    await db.patch('mediaAssets', session.asset._id, { uploadExpiresAt: Date.now() + inactivityMs })
    if (!pending) await db.patch('mediaUploads', upload._id, { pending: { offset, size, partNumber, digest } })
    return { kind: 'accepted' } as const
  },
})

export const recordPart = internalMutation({
  args: { ...uploadAuth, ...part, etag: v.string() },
  returns: v.union(v.number(), v.null()),
  handler: async ({ db }, { uploadId, tokenHash, offset, size, partNumber, etag }) => {
    const session = await uploadForToken(db, uploadId, tokenHash)
    if (!session || !etag) return null
    const { upload } = session
    if (partNumber <= upload.partsRecorded) {
      const stored = await partByNumber(db, uploadId, partNumber)
      return stored?.offset === offset && stored.size === size && stored.etag === etag ? upload.nextOffset : null
    }
    const pending = upload.pending
    if (!pending || pending.offset !== offset || pending.size !== size || pending.partNumber !== partNumber || upload.completedAt !== undefined) return null

    const nextOffset = offset + size
    await db.insert('mediaParts', { uploadId, ...pending, etag })
    await db.patch('mediaAssets', session.asset._id, { uploadExpiresAt: Date.now() + inactivityMs })
    await db.patch('mediaUploads', upload._id, { nextOffset, partsRecorded: partNumber, pending: undefined })
    return nextOffset
  },
})

export const getUploadParts = internalQuery({
  args: uploadAuth,
  returns: v.union(v.null(), v.array(v.object({ partNumber: v.number(), etag: v.string() }))),
  handler: async ({ db }, { uploadId, tokenHash }) => {
    const session = await uploadForToken(db, uploadId, tokenHash)
    if (!session || session.upload.nextOffset !== session.upload.sizeBytes) return null
    const parts = await db.query('mediaParts').withIndex('by_upload_and_number', index => index.eq('uploadId', uploadId)).take(partLimit)
    return parts.map(({ partNumber, etag }) => ({ partNumber, etag }))
  },
})

export const awaitingUpload = internalQuery({
  args: location,
  returns: v.boolean(),
  handler: async ({ db }, { bucket, objectKey }) => {
    const upload = await byObject(db, bucket, objectKey)
    const asset = upload ? await getAsset(db, upload.assetId) : null
    return asset?.state === 'awaiting_upload' && asset.deletedAt === null
  },
})

export const deletedUpload = internalQuery({
  args: location,
  returns: v.boolean(),
  handler: async ({ db }, { bucket, objectKey }) => {
    const upload = await byObject(db, bucket, objectKey)
    const asset = upload ? await getAsset(db, upload.assetId) : null
    return Boolean(asset && asset.deletedAt !== null)
  },
})

export const finishUpload = internalMutation({
  args: { ...location, generation: v.string(), size: v.number(), jobId: v.string(), eventId: v.string() },
  returns: v.null(),
  handler: async (ctx, { bucket, objectKey, generation, size, jobId, eventId }) => {
    const upload = await byObject(ctx.db, bucket, objectKey)
    if (!upload || upload.completedAt !== undefined || upload.nextOffset !== upload.sizeBytes) return null
    const asset = await getAsset(ctx.db, upload.assetId)
    if (!asset || asset.state !== 'awaiting_upload' || asset.deletedAt !== null) return null

    const now = Date.now()
    if (asset.uploadExpiresAt !== undefined && asset.uploadExpiresAt <= now) return null
    await ctx.db.patch('mediaAssets', asset._id, { uploadExpiresAt: undefined })
    await ctx.db.patch('mediaUploads', upload._id, { generation, completedAt: now })
    await finishSourceReservation(ctx.db, asset, upload.sizeBytes)
    if (size !== upload.sizeBytes) {
      await ctx.db.patch('mediaAssets', asset._id, { state: 'failed', failureReason: 'Uploaded file size did not match the request.' })
      await appendMediaEvent(ctx, asset, eventId, 'failed', now)
    } else {
      await ctx.db.patch('mediaAssets', asset._id, { state: 'queued' })
      await queueMediaJob(ctx, jobId, asset.assetId, 'transcode', now)
    }
    return null
  },
})
