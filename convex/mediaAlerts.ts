import { ConvexError, v } from 'convex/values'
import type { Doc, Id } from './_generated/dataModel'
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server'
import { firebaseIssuer, getViewer } from './identity'
import { getAsset, jobById, projectId } from './mediaModel'
import { membership } from './projects'
import { alertKind, eventType } from './schema'

const batchSize = 50
const legacyWindowMs = 7 * 24 * 60 * 60 * 1000
const minuteMs = 60_000
const status = v.union(v.number(), v.null())

function alertBySource(db: MutationCtx['db'], kind: Doc<'mediaAlerts'>['kind'], sourceId: string) {
  return db.query('mediaAlerts').withIndex('by_kind_and_source', index => index.eq('kind', kind).eq('sourceId', sourceId)).unique()
}

export async function resolveStalledEncode(db: MutationCtx['db'], jobId: string, now: number) {
  const alert = await alertBySource(db, 'stalled_encode', jobId)
  if (alert?.resolvedAt === null) await db.patch('mediaAlerts', alert._id, { resolvedAt: now })
}

export async function recordWebhookFailure(db: MutationCtx['db'], eventId: string, attempts: number, status: number | null, detectedAt: number) {
  const existing = await alertBySource(db, 'failed_webhook', eventId)
  if (existing) {
    if (existing.attempts < attempts) {
      await db.patch('mediaAlerts', existing._id, { attempts, status, detectedAt, resolvedAt: null })
    }
    return
  }
  const event = await db.query('mediaEvents').withIndex('by_event_id', index => index.eq('eventId', eventId)).unique()
  if (!event) return
  await db.insert('mediaAlerts', {
    projectId: event.projectId, sourceId: eventId, kind: 'failed_webhook', assetId: event.assetId,
    detectedAt, resolvedAt: null, attempts, status, eventType: event.type,
  })
}

export async function resolveWebhookFailure(db: MutationCtx['db'], eventId: string, now: number) {
  const alert = await alertBySource(db, 'failed_webhook', eventId)
  if (alert?.resolvedAt === null) await db.patch('mediaAlerts', alert._id, { resolvedAt: now })
}

async function recordStalledEncode(db: MutationCtx['db'], job: Doc<'mediaJobs'>, now: number) {
  // Mark the inspected job so the next bounded batch can reach newer candidates.
  await db.patch('mediaJobs', job._id, { stallAlerted: true })
  const asset = await getAsset(db, job.assetId)
  if (asset?.deletedAt !== null || (asset.state !== 'queued' && asset.state !== 'processing')) return

  const alert = await alertBySource(db, 'stalled_encode', job.jobId)
  if (!alert) {
    await db.insert('mediaAlerts', {
      projectId: asset.projectId, sourceId: job.jobId, kind: 'stalled_encode', assetId: job.assetId,
      detectedAt: now, resolvedAt: null, attempts: job.attempts, status: null, eventType: null,
    })
  } else if (alert.resolvedAt !== null) {
    await db.patch('mediaAlerts', alert._id, { resolvedAt: null, detectedAt: now, attempts: job.attempts })
  }
}

export async function recordCleanupFailure(db: MutationCtx['db'], job: Doc<'mediaJobs'>, now: number) {
  // The offset also marks pre-upgrade failures that have been inspected.
  await db.patch('mediaJobs', job._id, { state: 'failed', cleanupRetryAfter: job.cleanupRetryAfter ?? 0 })
  const asset = await getAsset(db, job.assetId)
  if (!asset || asset.deletedAt === null) return
  const alert = await alertBySource(db, 'failed_cleanup', job.jobId)
  const details = { attempts: job.attempts, detectedAt: now, resolvedAt: null, cleanupRetrying: false }
  if (alert) {
    await db.patch('mediaAlerts', alert._id, details)
  } else {
    await db.insert('mediaAlerts', {
      projectId: asset.projectId, sourceId: job.jobId, kind: 'failed_cleanup', assetId: job.assetId,
      status: null, eventType: null, ...details,
    })
  }
}

export async function resolveCleanupFailure(db: MutationCtx['db'], jobId: string, now: number) {
  const alert = await alertBySource(db, 'failed_cleanup', jobId)
  if (alert?.resolvedAt === null) await db.patch('mediaAlerts', alert._id, { resolvedAt: now, cleanupRetrying: false })
}

export const scan = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db }) => {
    const now = Date.now()
    const stalled = (state: 'queued' | 'running', delay: number) => db.query('mediaJobs').withIndex('by_kind_state_stall_and_available', index =>
      index.eq('kind', 'transcode').eq('state', state).eq('stallAlerted', undefined).lte('availableAt', now - delay),
    ).take(batchSize)
    const [queued, expired, longRunning, failed, cleanupFailures] = await Promise.all([
      stalled('queued', 5 * minuteMs),
      stalled('running', minuteMs),
      db.query('mediaJobs').withIndex('by_kind_state_stall_and_started', index =>
        index.eq('kind', 'transcode').eq('state', 'running').eq('stallAlerted', undefined)
          .gte('startedAt', 0).lte('startedAt', now - 45 * minuteMs),
      ).take(batchSize),
      db.query('mediaWebhookDeliveries').withIndex('by_state_alert_and_available', index =>
        index.eq('state', 'failed').eq('alertRecorded', undefined).gte('availableAt', now - legacyWindowMs),
      ).take(batchSize),
      db.query('mediaJobs').withIndex('by_kind_state_and_cleanup_retry', index =>
        index.eq('kind', 'cleanup').eq('state', 'failed').eq('cleanupRetryAfter', undefined),
      ).take(batchSize),
    ])

    for (const job of cleanupFailures) await recordCleanupFailure(db, job, now)
    const jobs = new Map([...queued, ...expired, ...longRunning].map(job => [job._id, job]))
    for (const job of jobs.values()) await recordStalledEncode(db, job, now)
    for (const delivery of failed) {
      const attempt = await db.query('mediaWebhookAttempts').withIndex('by_event_and_attempt', index =>
        index.eq('eventId', delivery.eventId).eq('attempt', delivery.attempts),
      ).unique()
      if (!attempt || attempt._creationTime >= now - legacyWindowMs) {
        await recordWebhookFailure(db, delivery.eventId, delivery.attempts, attempt?.status ?? null, attempt?._creationTime ?? now)
      }
      await db.patch('mediaWebhookDeliveries', delivery._id, { alertRecorded: true })
    }
    return null
  },
})

async function requireOwner(ctx: QueryCtx, projectId: Id<'projects'>) {
  const identity = await ctx.auth.getUserIdentity()
  const firebaseProject = process.env.FIREBASE_PROJECT_ID?.trim()
  if (!firebaseProject || identity?.issuer !== firebaseIssuer(firebaseProject)) {
    throw new ConvexError('Only project owners can view alerts.')
  }
  const viewer = await getViewer(ctx)
  if (!viewer || (await membership(ctx, viewer._id, projectId))?.role !== 'owner') {
    throw new ConvexError('Only project owners can view alerts.')
  }
}

export const retryCleanup = mutation({
  args: { projectId, alertId: v.id('mediaAlerts'), expectedAttempts: v.number() },
  returns: v.null(),
  handler: async (ctx, { projectId, alertId, expectedAttempts }) => {
    await requireOwner(ctx, projectId)
    const { db } = ctx
    const alert = await db.get('mediaAlerts', alertId)
    if (alert?.projectId !== projectId || alert.kind !== 'failed_cleanup' || alert.resolvedAt !== null) {
      throw new ConvexError('Cleanup alert not found.')
    }
    const job = await jobById(db, alert.sourceId)
    const asset = await getAsset(db, alert.assetId)
    if (asset?.projectId !== projectId || asset.deletedAt === null || job?.kind !== 'cleanup' ||
        job.assetId !== asset.assetId || job.state !== 'failed' || job.attempts !== expectedAttempts || alert.attempts !== expectedAttempts) {
      throw new ConvexError('Only the latest failed cleanup can be retried.')
    }
    // Keep lifetime attempt IDs unique so an old worker cannot release quota.
    await db.patch('mediaJobs', job._id, { state: 'queued', availableAt: Date.now(), cleanupRetryAfter: job.attempts })
    await db.patch('mediaAlerts', alert._id, { cleanupRetrying: true })
    return null
  },
})

export const list = query({
  args: { projectId },
  returns: v.array(v.object({
    id: v.id('mediaAlerts'), cleanupRetrying: v.optional(v.boolean()), kind: alertKind, assetId: v.string(), detectedAt: v.number(),
    eventId: v.union(v.string(), v.null()), eventType: v.union(eventType, v.null()), status, attempts: v.number(),
  })),
  handler: async (ctx, { projectId }: { projectId: Id<'projects'> }) => {
    await requireOwner(ctx, projectId)
    const alerts = await ctx.db.query('mediaAlerts').withIndex('by_project_and_resolved_and_detected', index =>
      index.eq('projectId', projectId).eq('resolvedAt', null),
    ).order('desc').take(100)
    return alerts.map(({ _id, kind, cleanupRetrying, sourceId, assetId, detectedAt, eventType, status, attempts }) => ({
      id: _id, kind, cleanupRetrying, assetId, detectedAt, eventType, status, attempts, eventId: kind === 'failed_webhook' ? sourceId : null,
    }))
  },
})
