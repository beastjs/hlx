import { ConvexError, v } from 'convex/values'
import type { Doc, Id } from './_generated/dataModel'
import type { MutationCtx, QueryCtx } from './_generated/server'
import { assetState } from './schema'

export type MediaDb = QueryCtx['db']
export const projectId = v.id('projects')
export const assetId = v.string()
export const publicAsset = v.object({
  id: assetId,
  state: assetState,
  createdAt: v.string(),
  playbackId: v.union(v.string(), v.null()),
  failureReason: v.union(v.string(), v.null()),
})

export function assetView(asset: Doc<'mediaAssets'>) {
  return {
    id: asset.assetId,
    state: asset.state,
    createdAt: new Date(asset.createdAt).toISOString(),
    playbackId: asset.playbackId ?? null,
    failureReason: asset.failureReason ?? null,
  }
}

export function getAsset(db: MediaDb, id: string) {
  return db.query('mediaAssets').withIndex('by_asset_id', index => index.eq('assetId', id)).unique()
}

export async function projectAsset(db: MediaDb, project: Id<'projects'>, id: string) {
  const asset = await getAsset(db, id)
  return asset?.projectId === project ? asset : null
}

export function byObject(db: MediaDb, bucket: string, objectKey: string) {
  return db.query('mediaUploads').withIndex('by_bucket_and_object_key', index => index.eq('bucket', bucket).eq('objectKey', objectKey)).unique()
}

export function endpointByProject(db: MediaDb, project: Id<'projects'>) {
  return db.query('mediaWebhookEndpoints').withIndex('by_project', index => index.eq('projectId', project)).unique()
}

export function jobForAsset(db: MediaDb, id: string, kind: Doc<'mediaJobs'>['kind']) {
  return db.query('mediaJobs').withIndex('by_asset_and_kind', index => index.eq('assetId', id).eq('kind', kind)).unique()
}

export function jobById(db: MediaDb, jobId: string) {
  return db.query('mediaJobs').withIndex('by_job_id', index => index.eq('jobId', jobId)).unique()
}

export function hasJobLease(job: Doc<'mediaJobs'>, attempt: number, now: number) {
  return job.attempts === attempt && job.state === 'running' && job.availableAt > now
}

export function uploadForAsset(db: MediaDb, assetId: string) {
  return db.query('mediaUploads').withIndex('by_asset_id', index => index.eq('assetId', assetId)).unique()
}

export async function queueMediaJob(ctx: MutationCtx, jobId: string, id: string, kind: Doc<'mediaJobs'>['kind'], availableAt: number) {
  const existing = await jobById(ctx.db, jobId)
  if (existing) throw new ConvexError('Duplicate job ID.')
  await ctx.db.insert('mediaJobs', { jobId, assetId: id, kind, availableAt, state: 'queued', attempts: 0 })
}

export async function appendMediaEvent(ctx: MutationCtx, asset: Doc<'mediaAssets'>, eventId: string, status: 'ready' | 'failed', now: number) {
  const existing = await ctx.db.query('mediaEvents').withIndex('by_event_id', index => index.eq('eventId', eventId)).unique()
  if (existing) throw new ConvexError('Duplicate event ID.')
  const type = status === 'ready' ? 'asset.ready' : 'asset.failed'
  const body = JSON.stringify({ id: eventId, type, createdAt: new Date(now).toISOString(), data: { assetId: asset.assetId, status } })
  await ctx.db.insert('mediaEvents', { eventId, assetId: asset.assetId, projectId: asset.projectId, type, body })
  if (await endpointByProject(ctx.db, asset.projectId)) {
    await ctx.db.insert('mediaWebhookDeliveries', { eventId, state: 'pending', attempts: 0, availableAt: now })
  }
}
