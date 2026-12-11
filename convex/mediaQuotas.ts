import { ConvexError, v } from 'convex/values'
import type { Doc, Id } from './_generated/dataModel'
import { internalMutation, internalQuery, type MutationCtx } from './_generated/server'
import { getAsset, hasJobLease, jobById, jobForAsset, projectId, uploadForAsset, type MediaDb } from './mediaModel'

const hourMs = 3_600_000
const defaultUploadLimit = 20
const defaultStorageLimit = 10_000_000_000
const hourlyReadLimit = 20_000
// Legacy assets can require two more index lookups each. Keep under the transaction's 4,096 index ranges.
const legacyReadLimit = 1800
type Quota = Doc<'mediaProjectQuotas'> | null
type Asset = Doc<'mediaAssets'>

export const quotaReading = { revision: v.number(), storedBytes: v.number() }
const namedDecision = <Kind extends string>(kind: Kind) => v.object({ kind: v.literal(kind) })
const accepted = namedDecision('accepted')
const stale = namedDecision('stale')
const storageLimit = namedDecision('storage_limit')
export const uploadQuotaDecision = v.union(accepted, stale, storageLimit, v.object({ kind: v.literal('upload_limit'), resetAt: v.number() }))
const outputQuotaDecision = v.union(accepted, stale, storageLimit, namedDecision('lease_lost'))

function nonnegativeInteger(value: number) {
  return Number.isSafeInteger(value) && value >= 0
}

function validateReading(revision: number, storedBytes: number) {
  if (!nonnegativeInteger(revision) || !nonnegativeInteger(storedBytes)) throw new ConvexError('Invalid media quota reading.')
}

function state(quota: Quota) {
  return {
    revision: quota?.revision ?? 0,
    reservedBytes: quota?.reservedBytes ?? 0,
    uploadLimit: quota?.uploadLimit ?? defaultUploadLimit,
    storageLimitBytes: quota?.storageLimitBytes ?? defaultStorageLimit,
  }
}

function quotaForProject(db: MediaDb, projectId: Id<'projects'>) {
  return db.query('mediaProjectQuotas').withIndex('by_project', index => index.eq('projectId', projectId)).unique()
}

async function updateQuota(db: MutationCtx['db'], projectId: Id<'projects'>, current: Quota, reservedChange: number,
  changes?: { uploadLimit: number; storageLimitBytes: number },
) {
  const previous = state(current)
  const reservedBytes = previous.reservedBytes + reservedChange
  if (!nonnegativeInteger(reservedBytes)) throw new ConvexError('Media quota reservations are inconsistent.')
  const next = { ...previous, ...changes, reservedBytes, revision: previous.revision + 1 }
  if (current) await db.patch('mediaProjectQuotas', current._id, next)
  else await db.insert('mediaProjectQuotas', { projectId, ...next })
}

async function hourlyUploads(db: MediaDb, project: Id<'projects'>, hourStart: number) {
  const assets = await db.query('mediaAssets').withIndex('by_project_and_created', index =>
    index.eq('projectId', project).gte('createdAt', hourStart).lt('createdAt', hourStart + hourMs),
  ).take(hourlyReadLimit + 1)
  if (assets.length > hourlyReadLimit) throw new ConvexError('This project exceeds the safe read limit for hourly quota accounting.')
  return assets.length
}

async function legacyReservedBytes(db: MediaDb, project: Id<'projects'>) {
  const legacy = await db.query('mediaAssets').withIndex('by_project_state_and_quota_source', index =>
    index.eq('projectId', project).eq('state', 'awaiting_upload').eq('quotaSource', undefined),
  ).take(legacyReadLimit + 1)
  if (legacy.length > legacyReadLimit) throw new ConvexError('This project has too many legacy pending uploads to safely reconcile.')

  let bytes = 0
  for (const asset of legacy) {
    // Deletion frees pending storage only after the worker has removed the multipart session.
    if (asset.deletedAt !== null && (await jobForAsset(db, asset.assetId, 'cleanup'))?.state === 'done') continue
    const upload = await uploadForAsset(db, asset.assetId)
    if (upload && upload.completedAt === undefined) bytes += upload.sizeBytes
  }
  return bytes
}

function fitsStorage(limit: number, stored: number, reserved: number, prospective: number) {
  return prospective <= limit - stored - reserved
}

export const snapshot = internalQuery({
  args: { projectId, hourStart: v.number() },
  returns: v.object({ revision: v.number(), reservedBytes: v.number(), usedUploads: v.number(), uploadLimit: v.number(), storageLimitBytes: v.number() }),
  handler: async ({ db }, { projectId, hourStart }) => {
    if (!nonnegativeInteger(hourStart) || hourStart % hourMs !== 0) throw new ConvexError('Expected a UTC hour boundary.')
    const [quota, usedUploads, legacy] = await Promise.all([
      quotaForProject(db, projectId), hourlyUploads(db, projectId, hourStart), legacyReservedBytes(db, projectId),
    ])
    const current = state(quota)
    return { ...current, reservedBytes: current.reservedBytes + legacy, usedUploads }
  },
})

export const setLimits = internalMutation({
  args: { projectId, uploadLimit: v.number(), storageLimitBytes: v.number() },
  returns: v.null(),
  handler: async ({ db }, { projectId, uploadLimit, storageLimitBytes }) => {
    if (!nonnegativeInteger(uploadLimit) || !nonnegativeInteger(storageLimitBytes)) {
      throw new ConvexError('Media quota limits must be nonnegative safe integers.')
    }
    if (uploadLimit > hourlyReadLimit) throw new ConvexError(`The hourly limit cannot exceed ${hourlyReadLimit} upload sessions.`)
    if (!await db.get('projects', projectId)) throw new ConvexError('Project not found.')
    await updateQuota(db, projectId, await quotaForProject(db, projectId), 0, { uploadLimit, storageLimitBytes })
    return null
  },
})

export async function reserveUpload(db: MutationCtx['db'], projectId: Id<'projects'>, size: number, revision: number, storedBytes: number, now: number) {
  validateReading(revision, storedBytes)
  const quota = await quotaForProject(db, projectId)
  const current = state(quota)
  if (current.revision !== revision) return { kind: 'stale' } as const

  const hourStart = Math.floor(now / hourMs) * hourMs
  if (await hourlyUploads(db, projectId, hourStart) >= current.uploadLimit) {
    return { kind: 'upload_limit', resetAt: hourStart + hourMs } as const
  }
  const legacy = await legacyReservedBytes(db, projectId)
  if (!fitsStorage(current.storageLimitBytes, storedBytes, current.reservedBytes + legacy, size)) return { kind: 'storage_limit' } as const

  await updateQuota(db, projectId, quota, size)
  return { kind: 'accepted' } as const
}

export async function finishSourceReservation(db: MutationCtx['db'], asset: Asset, sizeBytes: number) {
  const held = asset.quotaSource === 'reserved' ? sizeBytes : 0
  await updateQuota(db, asset.projectId, await quotaForProject(db, asset.projectId), -held)
  await db.patch('mediaAssets', asset._id, { quotaSource: 'released' })
}

export const reserveOutput = internalMutation({
  args: { jobId: v.string(), attempt: v.number(), sizeBytes: v.number(), ...quotaReading },
  returns: outputQuotaDecision,
  handler: async ({ db }, { jobId, attempt, sizeBytes, revision, storedBytes }) => {
    validateReading(revision, storedBytes)
    if (!nonnegativeInteger(sizeBytes) || sizeBytes === 0) throw new ConvexError('Expected a positive encoded output size.')
    const job = await jobById(db, jobId)
    if (!job || job.kind !== 'transcode' || !hasJobLease(job, attempt, Date.now())) return { kind: 'lease_lost' } as const
    const asset = await getAsset(db, job.assetId)
    if (!asset || asset.deletedAt !== null) return { kind: 'lease_lost' } as const

    const output = asset.quotaOutputs?.find(item => item.attempt === attempt)
    if (output) {
      if (output.bytes !== sizeBytes) throw new ConvexError('An existing output reservation has a different size.')
      return { kind: 'accepted' } as const
    }
    const quota = await quotaForProject(db, asset.projectId)
    const current = state(quota)
    if (current.revision !== revision) return { kind: 'stale' } as const
    const legacy = await legacyReservedBytes(db, asset.projectId)
    if (!fitsStorage(current.storageLimitBytes, storedBytes, current.reservedBytes + legacy, sizeBytes)) return { kind: 'storage_limit' } as const

    await updateQuota(db, asset.projectId, quota, sizeBytes)
    await db.patch('mediaAssets', asset._id, { quotaOutputs: [...(asset.quotaOutputs ?? []), { attempt, bytes: sizeBytes }] })
    return { kind: 'accepted' } as const
  },
})

export async function finishOutputReservation(db: MutationCtx['db'], asset: Asset, attempt: number, committed: boolean) {
  const output = asset.quotaOutputs?.find(item => item.attempt === attempt)
  // An already committed output can still change the R2 count on a legacy attempt with no ledger hold.
  if (output || committed) await updateQuota(db, asset.projectId, await quotaForProject(db, asset.projectId), -(output?.bytes ?? 0))
  if (output) {
    const remaining = asset.quotaOutputs?.filter(item => item.attempt !== attempt)
    await db.patch('mediaAssets', asset._id, { quotaOutputs: remaining?.length ? remaining : undefined })
  }
}

export const releaseOutput = internalMutation({
  args: { jobId: v.string(), attempt: v.number() },
  returns: v.null(),
  handler: async ({ db }, { jobId, attempt }) => {
    const job = await jobById(db, jobId)
    if (!job || job.kind !== 'transcode') return null
    const asset = await getAsset(db, job.assetId)
    if (asset) await finishOutputReservation(db, asset, attempt, false)
    return null
  },
})

export async function releaseCleanupReservations(db: MutationCtx['db'], asset: Asset) {
  const upload = asset.quotaSource === 'reserved' ? await uploadForAsset(db, asset.assetId) : null
  if (asset.quotaSource === 'reserved' && !upload) throw new ConvexError('The reserved upload is missing.')
  const source = upload?.sizeBytes ?? 0
  const output = asset.quotaOutputs?.reduce((total, hold) => total + hold.bytes, 0) ?? 0
  await updateQuota(db, asset.projectId, await quotaForProject(db, asset.projectId), -source - output)
  await db.patch('mediaAssets', asset._id, { quotaSource: 'released', quotaOutputs: undefined })
}
