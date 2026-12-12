import { v } from 'convex/values'
import type { Doc } from './_generated/dataModel'
import { internalMutation, internalQuery } from './_generated/server'
import { recordCleanupFailure, resolveCleanupFailure, resolveStalledEncode } from './mediaAlerts'
import { appendMediaEvent, getAsset, hasJobLease, jobById, jobForAsset, projectId, uploadForAsset, type MediaDb } from './mediaModel'
import { finishOutputReservation, releaseCleanupReservations } from './mediaQuotas'
import { jobKind } from './schema'

const leaseMs = 45_000
const cleanupAttempts = 8
const attemptArgs = { jobId: v.string(), attempt: v.number() }
const claimedJob = v.object({
  id: v.string(), assetId: v.string(), projectId, attempt: v.number(), bucket: v.union(v.string(), v.null()),
  objectKey: v.union(v.string(), v.null()), generation: v.union(v.string(), v.null()), multipartId: v.union(v.string(), v.null()),
})

function nextAvailable(db: MediaDb, kind: Doc<'mediaJobs'>['kind'], state: 'queued' | 'running', now: number) {
  return db.query('mediaJobs').withIndex('by_kind_and_state_and_available', index =>
    index.eq('kind', kind).eq('state', state).lte('availableAt', now),
  ).first()
}

export const hasPending = internalQuery({
  args: {},
  returns: v.boolean(),
  handler: async ({ db }) => {
    const jobs = (['transcode', 'cleanup'] as const).flatMap(kind => (['queued', 'running'] as const).map(state =>
      db.query('mediaJobs').withIndex('by_kind_and_state_and_available', index => index.eq('kind', kind).eq('state', state)).first(),
    ))
    const deliveries = (['pending', 'sending'] as const).map(state =>
      db.query('mediaWebhookDeliveries').withIndex('by_state_and_available', index => index.eq('state', state)).first(),
    )
    return (await Promise.all([...jobs, ...deliveries])).some(Boolean)
  },
})

export const claimJob = internalMutation({
  args: { kind: jobKind },
  returns: v.union(claimedJob, v.null()),
  handler: async ({ db }, { kind }) => {
    const now = Date.now()
    for (let checked = 0; checked < 10; checked++) {
      const [queued, expired] = await Promise.all([nextAvailable(db, kind, 'queued', now), nextAvailable(db, kind, 'running', now)])
      const job = queued && expired ? (queued.availableAt <= expired.availableAt ? queued : expired) : queued ?? expired
      if (!job) return null

      const asset = await getAsset(db, job.assetId)
      if (!asset || (kind === 'transcode' && asset.deletedAt !== null) || (kind === 'cleanup' && asset.deletedAt === null)) {
        if (job.stallAlerted) await resolveStalledEncode(db, job.jobId, now)
        await db.patch('mediaJobs', job._id, { state: 'done' })
        continue
      }
      if (kind === 'cleanup') {
        // A worker that lost its lease may never report the final failure.
        if (job.attempts - (job.cleanupRetryAfter ?? 0) >= cleanupAttempts) {
          await recordCleanupFailure(db, job, now)
          continue
        }
        const transcode = await jobForAsset(db, job.assetId, 'transcode')
        if (transcode?.state === 'running' && transcode.availableAt > now) {
          await db.patch('mediaJobs', job._id, { state: 'queued', availableAt: transcode.availableAt })
          continue
        }
      }

      const attempt = job.attempts + 1
      if (job.stallAlerted) await resolveStalledEncode(db, job.jobId, now)
      await db.patch('mediaJobs', job._id, {
        state: 'running', attempts: attempt, availableAt: now + leaseMs, stallAlerted: undefined,
        startedAt: kind === 'transcode' ? now : undefined,
      })
      if (kind === 'transcode') await db.patch('mediaAssets', asset._id, { state: 'processing' })
      const upload = await uploadForAsset(db, asset.assetId)
      return {
        id: job.jobId, assetId: asset.assetId, projectId: asset.projectId, attempt,
        bucket: upload?.bucket ?? null, objectKey: upload?.objectKey ?? null,
        generation: upload?.generation ?? null, multipartId: upload?.multipartId ?? null,
      }
    }
    return null
  },
})

export const renewJob = internalMutation({
  args: attemptArgs,
  returns: v.boolean(),
  handler: async ({ db }, { jobId, attempt }) => {
    const job = await jobById(db, jobId)
    const now = Date.now()
    if (!job || !hasJobLease(job, attempt, now)) return false
    if (job.kind === 'transcode') {
      const asset = await getAsset(db, job.assetId)
      if (!asset || asset.deletedAt !== null) return false
    }
    await db.patch('mediaJobs', job._id, { availableAt: now + leaseMs })
    return true
  },
})

export const finishCleanup = internalMutation({
  args: { ...attemptArgs, success: v.boolean() },
  returns: v.boolean(),
  handler: async ({ db }, { jobId, attempt, success }) => {
    const job = await jobById(db, jobId)
    const now = Date.now()
    if (!job || job.kind !== 'cleanup' || job.attempts !== attempt) return false
    if (success && job.state === 'done') return true
    if (!hasJobLease(job, attempt, now)) return false

    const cycleAttempt = attempt - (job.cleanupRetryAfter ?? 0)
    if (success) {
      const asset = await getAsset(db, job.assetId)
      if (!asset || asset.deletedAt === null) return false
      await releaseCleanupReservations(db, asset)
      await db.patch('mediaJobs', job._id, { state: 'done', availableAt: now })
      if (job.cleanupRetryAfter !== undefined) await resolveCleanupFailure(db, jobId, now)
    } else if (cycleAttempt >= cleanupAttempts) {
      await recordCleanupFailure(db, job, now)
    } else {
      await db.patch('mediaJobs', job._id, { state: 'queued', availableAt: now + 2 ** cycleAttempt * 1000 })
    }
    return true
  },
})

export const finishTranscode = internalMutation({
  args: {
    ...attemptArgs,
    result: v.union(v.object({ state: v.literal('ready'), prefix: v.string() }), v.object({ state: v.literal('failed'), reason: v.string() }),
      v.object({ state: v.literal('queued') })),
    eventId: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, { jobId, attempt, result, eventId }) => {
    const job = await jobById(ctx.db, jobId)
    if (!job || job.kind !== 'transcode' || job.attempts !== attempt) return false
    const asset = await getAsset(ctx.db, job.assetId)
    if (!asset) return false
    const now = Date.now()

    if (job.state === 'done' && result.state === 'ready' && asset.deletedAt === null && asset.outputPrefix === result.prefix) return true
    if (!hasJobLease(job, attempt, now)) return false
    if (job.stallAlerted) await resolveStalledEncode(ctx.db, jobId, now)
    if (asset.deletedAt !== null) {
      await ctx.db.patch('mediaJobs', job._id, { state: 'done', startedAt: undefined, stallAlerted: undefined })
      return false
    }

    if (result.state === 'queued') {
      await ctx.db.patch('mediaAssets', asset._id, { state: 'queued' })
      await ctx.db.patch('mediaJobs', job._id, {
        state: 'queued', availableAt: now + Math.min(300, 2 ** attempt) * 1000, startedAt: undefined, stallAlerted: undefined,
      })
      return true
    }

    if (result.state === 'ready') {
      await ctx.db.patch('mediaAssets', asset._id, { state: 'ready', outputPrefix: result.prefix, readyAt: now })
      await finishOutputReservation(ctx.db, asset, attempt, true)
    } else {
      await ctx.db.patch('mediaAssets', asset._id, { state: 'failed', failureReason: result.reason })
    }
    await appendMediaEvent(ctx, asset, eventId, result.state, now)
    await ctx.db.patch('mediaJobs', job._id, {
      state: result.state === 'ready' ? 'done' : 'failed', startedAt: undefined, stallAlerted: undefined,
    })
    return true
  },
})
