import { ConvexError, v } from 'convex/values'
import type { Doc, Id } from './_generated/dataModel'
import { internalMutation, internalQuery, mutation, type MutationCtx } from './_generated/server'
import { resolveStalledEncode } from './mediaAlerts'
import { assetId, assetView, getAsset, jobForAsset, projectAsset, projectId, publicAsset, queueMediaJob, type MediaDb } from './mediaModel'

const output = v.union(v.object({ prefix: v.string(), projectId }), v.null())
const pageSize = 50
const metricsWindowDays = 7
const dayMs = 86_400_000

export const privateOutput = internalQuery({
  args: { assetId, projectId: v.optional(projectId) },
  returns: output,
  handler: async ({ db }, args) => {
    const asset = await getAsset(db, args.assetId)
    if (!asset || asset.deletedAt !== null || asset.state !== 'ready' || !asset.outputPrefix ||
        (args.projectId && asset.projectId !== args.projectId)) return null
    return { prefix: asset.outputPrefix, projectId: asset.projectId }
  },
})

async function publishedAsset(db: MediaDb, playbackId: string) {
  const asset = await db.query('mediaAssets').withIndex('by_playback_id', index => index.eq('playbackId', playbackId)).unique()
  return asset?.state === 'ready' && asset.deletedAt === null && asset.outputPrefix ? asset : null
}

export const publicOutput = internalQuery({
  args: { playbackId: v.string() },
  returns: output,
  handler: async ({ db }, { playbackId }) => {
    const asset = await publishedAsset(db, playbackId)
    return asset?.outputPrefix ? { prefix: asset.outputPrefix, projectId: asset.projectId } : null
  },
})

async function addPlayback(db: MutationCtx['db'], projectId: Id<'projects'>, bytes: number, errors: number, cacheBytes: number) {
  const day = new Date().toISOString().slice(0, 10)
  const current = await db.query('mediaPlaybackDaily').withIndex('by_project_and_day', index => index.eq('projectId', projectId).eq('day', day)).unique()
  const totals = {
    bytes: (current?.bytes ?? 0) + bytes,
    errors: (current?.errors ?? 0) + errors,
    cacheBytes: (current?.cacheBytes ?? 0) + cacheBytes,
  }
  if (current) await db.patch('mediaPlaybackDaily', current._id, totals)
  else await db.insert('mediaPlaybackDaily', { projectId, day, ...totals })
}

// Anonymous reports are advisory. Only an active public ID can select the
// project, and concurrent viewers share a one-minute window per publication.
export const reportEmbedFailure = mutation({
  args: { playbackId: v.string(), reason: v.union(v.literal('lookup'), v.literal('player'), v.literal('stalled')) },
  returns: v.null(),
  handler: async ({ db }, { playbackId, reason }) => {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(playbackId)) return null
    const asset = await publishedAsset(db, playbackId)
    const now = Date.now()
    if (!asset || (asset.lastEmbedFailureAt !== undefined && now - asset.lastEmbedFailureAt < 60_000)) return null
    await db.patch('mediaAssets', asset._id, { lastEmbedFailureAt: now })
    await addPlayback(db, asset.projectId, 0, 1, 0)
    console.warn('Public playback failure', { assetId: asset.assetId, reason })
    return null
  },
})

export const recordPlayback = internalMutation({
  args: { projectId, bytes: v.number(), errors: v.number(), cacheBytes: v.optional(v.number()) },
  returns: v.null(),
  handler: async ({ db }, { projectId, bytes, errors, cacheBytes = 0 }) => {
    if ([bytes, errors, cacheBytes].some(value => !Number.isSafeInteger(value) || value < 0)) {
      throw new ConvexError('Invalid playback counters.')
    }
    await addPlayback(db, projectId, bytes, errors, cacheBytes)
    return null
  },
})

export const projectMetrics = internalQuery({
  args: { projectId, today: v.number() },
  returns: v.object({
    windowDays: v.literal(metricsWindowDays),
    readiness: v.object({ sampleCount: v.number(), averageSeconds: v.union(v.number(), v.null()) }),
    playback: v.object({ originBytes: v.number(), cacheBytes: v.number(), deliveryBytes: v.number(), playerErrors: v.number() }),
  }),
  handler: async ({ db }, { projectId, today }) => {
    const windowStart = today - (metricsWindowDays - 1) * dayMs
    const firstDay = new Date(windowStart).toISOString().slice(0, 10)
    const lastDay = new Date(today).toISOString().slice(0, 10)
    const [ready, daily] = await Promise.all([
      db.query('mediaAssets').withIndex('by_project_and_state_and_ready', index =>
        index.eq('projectId', projectId).eq('state', 'ready').gte('readyAt', windowStart).lt('readyAt', today + dayMs),
      ).order('desc').take(100),
      db.query('mediaPlaybackDaily').withIndex('by_project_and_day', index =>
        index.eq('projectId', projectId).gte('day', firstDay).lte('day', lastDay),
      ).take(metricsWindowDays),
    ])

    const durations = await Promise.all(ready.map(async asset => {
      const upload = await db.query('mediaUploads').withIndex('by_asset_id', index => index.eq('assetId', asset.assetId)).unique()
      if (asset.readyAt === undefined || upload?.completedAt === undefined || asset.readyAt < upload.completedAt) return null
      return asset.readyAt - upload.completedAt
    }))
    const samples = durations.filter(duration => duration !== null)
    const totalMs = samples.reduce((total, duration) => total + duration, 0)
    const playback = daily.reduce((total, { bytes, errors, cacheBytes = 0 }) => ({
      originBytes: total.originBytes + bytes,
      cacheBytes: total.cacheBytes + cacheBytes,
      playerErrors: total.playerErrors + errors,
    }), { originBytes: 0, cacheBytes: 0, playerErrors: 0 })
    return {
      windowDays: metricsWindowDays,
      readiness: { sampleCount: samples.length, averageSeconds: samples.length ? totalMs / samples.length / 1000 : null },
      playback: { ...playback, deliveryBytes: playback.originBytes + playback.cacheBytes },
    } as const
  },
})

export const listAssets = internalQuery({
  args: { projectId, after: v.union(v.string(), v.null()) },
  returns: v.union(v.object({ data: v.array(publicAsset), nextCursor: v.union(v.string(), v.null()) }), v.null()),
  handler: async ({ db }, { projectId, after }) => {
    const maxRows = pageSize + 1
    const rows = []
    if (after) {
      const cursor = await projectAsset(db, projectId, after)
      if (!cursor) return null

      // Assets created in the same millisecond use their public IDs as a stable tiebreaker.
      rows.push(...await db.query('mediaAssets').withIndex('by_project_and_deleted_and_created_and_asset', index =>
        index.eq('projectId', projectId).eq('deletedAt', null).eq('createdAt', cursor.createdAt).lt('assetId', after),
      ).order('desc').take(maxRows))
      if (rows.length < maxRows) {
        rows.push(...await db.query('mediaAssets').withIndex('by_project_and_deleted_and_created_and_asset', index =>
          index.eq('projectId', projectId).eq('deletedAt', null).lt('createdAt', cursor.createdAt),
        ).order('desc').take(maxRows - rows.length))
      }
    } else {
      rows.push(...await db.query('mediaAssets').withIndex('by_project_and_deleted_and_created_and_asset', index =>
        index.eq('projectId', projectId).eq('deletedAt', null),
      ).order('desc').take(maxRows))
    }
    const data = rows.slice(0, pageSize).map(assetView)
    return { data, nextCursor: rows.length > pageSize ? data.at(-1)!.id : null }
  },
})

export const assetById = internalQuery({
  args: { projectId, assetId },
  returns: v.union(publicAsset, v.null()),
  handler: async ({ db }, { projectId, assetId }) => {
    const asset = await projectAsset(db, projectId, assetId)
    return asset?.deletedAt === null ? assetView(asset) : null
  },
})

export const publishAsset = internalMutation({
  args: { projectId, assetId, playbackId: v.string() },
  returns: v.union(v.object({ kind: v.literal('published'), asset: publicAsset }), v.object({ kind: v.literal('missing') }), v.object({ kind: v.literal('notReady') })),
  handler: async ({ db }, { projectId, assetId, playbackId }) => {
    const asset = await projectAsset(db, projectId, assetId)
    if (!asset || asset.deletedAt !== null) return { kind: 'missing' } as const
    if (asset.state !== 'ready') return { kind: 'notReady' } as const
    if (asset.playbackId) return { kind: 'published', asset: assetView(asset) } as const

    const existing = await db.query('mediaAssets').withIndex('by_playback_id', index => index.eq('playbackId', playbackId)).unique()
    if (existing) throw new ConvexError('Duplicate playback ID.')
    await db.patch('mediaAssets', asset._id, { playbackId })
    return { kind: 'published', asset: assetView({ ...asset, playbackId }) } as const
  },
})

export const unpublishAsset = internalMutation({
  args: { projectId, assetId },
  returns: v.union(v.object({ kind: v.literal('unpublished'), asset: publicAsset }), v.object({ kind: v.literal('missing') }), v.object({ kind: v.literal('notReady') })),
  handler: async ({ db }, { projectId, assetId }) => {
    const asset = await projectAsset(db, projectId, assetId)
    if (!asset || asset.deletedAt !== null) return { kind: 'missing' } as const
    if (asset.state !== 'ready') return { kind: 'notReady' } as const
    if (asset.playbackId) await db.patch('mediaAssets', asset._id, { playbackId: undefined, lastEmbedFailureAt: undefined })
    return { kind: 'unpublished', asset: assetView({ ...asset, playbackId: undefined }) } as const
  },
})

export async function markDeleted(ctx: MutationCtx, asset: Doc<'mediaAssets'>, jobId: string, now: number) {
  const { assetId } = asset
  const transcode = await jobForAsset(ctx.db, assetId, 'transcode')
  const cleanupAt = transcode?.state === 'running' ? Math.max(now, transcode.availableAt) : now
  if (transcode?.stallAlerted) await resolveStalledEncode(ctx.db, transcode.jobId, now)
  if (transcode?.state === 'queued') await ctx.db.patch('mediaJobs', transcode._id, { state: 'done' })
  await ctx.db.patch('mediaAssets', asset._id, { deletedAt: now, uploadExpiresAt: undefined })
  await queueMediaJob(ctx, jobId, assetId, 'cleanup', cleanupAt)
}

export const deleteAsset = internalMutation({
  args: { projectId, assetId, jobId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { projectId, assetId, jobId }) => {
    const asset = await projectAsset(ctx.db, projectId, assetId)
    if (!asset) return false
    if (asset.deletedAt !== null) return true

    await markDeleted(ctx, asset, jobId, Date.now())
    return true
  },
})

export const resolveKey = internalQuery({
  args: { tokenHash: v.string() },
  returns: v.union(projectId, v.null()),
  handler: async ({ db }, { tokenHash }) => {
    const key = await db.query('mediaApiKeys').withIndex('by_token_hash', index => index.eq('tokenHash', tokenHash)).unique()
    return key && key.revokedAt === undefined ? key.projectId : null
  },
})

export const issueKey = internalMutation({
  args: { projectId, keyId: v.string(), tokenHash: v.string() },
  returns: v.null(),
  handler: async ({ db }, fields) => {
    const existing = await db.query('mediaApiKeys').withIndex('by_key_id', index => index.eq('keyId', fields.keyId)).unique()
    if (existing?.projectId === fields.projectId && existing.tokenHash === fields.tokenHash) return null
    const sameToken = await db.query('mediaApiKeys').withIndex('by_token_hash', index => index.eq('tokenHash', fields.tokenHash)).unique()
    if (existing || sameToken) throw new ConvexError('Duplicate API key.')
    if (!await db.get('projects', fields.projectId)) throw new ConvexError('Project not found.')
    await db.insert('mediaApiKeys', fields)
    return null
  },
})

export const revokeKey = internalMutation({
  args: { projectId, keyId: v.string() },
  returns: v.boolean(),
  handler: async ({ db }, { projectId, keyId }) => {
    const key = await db.query('mediaApiKeys').withIndex('by_key_id', index => index.eq('keyId', keyId)).unique()
    if (key?.projectId !== projectId) return false
    if (key.revokedAt === undefined) await db.patch('mediaApiKeys', key._id, { revokedAt: Date.now() })
    return true
  },
})
