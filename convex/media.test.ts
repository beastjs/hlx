/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const serviceToken = 'test-only-media-service-token-32-characters'
const source = { bucket: 'sources', objectKey: 'project/video.mp4' }
const uploadAuth = { uploadId: 'upload-1', tokenHash: 'upload-token-hash' }
const payload = { assetId: 'asset-1', ...uploadAuth, ...source, multipartId: 'multipart-1', sizeBytes: 10 }
const firstPart = { ...uploadAuth, offset: 0, size: 6, partNumber: 1 }
const secondPart = { ...uploadAuth, offset: 6, size: 4, partNumber: 2 }
const finish = { ...source, generation: 'version-1', size: payload.sizeBytes, jobId: 'transcode-1', eventId: 'upload-failed-1' }

beforeEach(() => {
  vi.stubEnv('FIREBASE_PROJECT_ID', 'hlx-media-test')
  vi.stubEnv('HLX_MEDIA_SERVICE_TOKEN', serviceToken)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'Project', ownerFirebaseUid: 'owner' })
  await t.mutation(internal.mediaUploads.createUpload, { projectId, ...payload, revision: 0, storedBytes: 0 })
  return { t, projectId }
}

async function recordFirstPart(t: Awaited<ReturnType<typeof setup>>['t']) {
  await t.mutation(internal.mediaUploads.preparePart, { ...firstPart, digest: 'a'.repeat(64) })
  return t.mutation(internal.mediaUploads.recordPart, { ...firstPart, etag: 'etag1' })
}

async function recordSecondPart(t: Awaited<ReturnType<typeof setup>>['t']) {
  await t.mutation(internal.mediaUploads.preparePart, { ...secondPart, digest: 'b'.repeat(64) })
  return t.mutation(internal.mediaUploads.recordPart, { ...secondPart, etag: 'etag2' })
}

test('multipart receipts bind bytes to a part and finalized uploads enqueue once', async () => {
  const { t, projectId } = await setup()
  expect(await t.query(internal.mediaJobs.hasPending, {})).toBe(false)
  const valid = { ...firstPart, digest: 'a'.repeat(64) }
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...valid, tokenHash: 'wrong' })).toEqual({ kind: 'missing' })
  expect(await t.mutation(internal.mediaUploads.preparePart, valid)).toEqual({ kind: 'accepted' })
  expect(await t.mutation(internal.mediaUploads.preparePart, valid)).toEqual({ kind: 'accepted' })
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...valid, digest: 'c'.repeat(64) })).toEqual({ kind: 'conflict' })
  expect(await t.mutation(internal.mediaUploads.recordPart, { ...firstPart, etag: 'etag1' })).toBe(6)
  expect(await t.mutation(internal.mediaUploads.preparePart, valid)).toEqual({ kind: 'stored', nextOffset: 6 })
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...valid, digest: 'c'.repeat(64) })).toEqual({ kind: 'conflict' })
  expect(await t.query(internal.mediaUploads.getUploadParts, uploadAuth)).toBeNull()
  await t.mutation(internal.mediaUploads.finishUpload, finish)
  expect(await t.query(internal.mediaUploads.awaitingUpload, source)).toBe(true)

  expect(await recordSecondPart(t)).toBe(payload.sizeBytes)
  expect(await t.query(internal.mediaUploads.getUploadParts, uploadAuth)).toEqual([
    { partNumber: 1, etag: 'etag1' }, { partNumber: 2, etag: 'etag2' },
  ])
  await t.mutation(internal.mediaUploads.finishUpload, finish)
  expect(await t.query(internal.mediaJobs.hasPending, {})).toBe(true)
  await t.mutation(internal.mediaUploads.finishUpload, { ...finish, jobId: 'duplicate-job' })
  expect(await t.query(internal.mediaUploads.getUpload, uploadAuth)).toMatchObject({ completed: true, nextOffset: payload.sizeBytes })
  expect(await t.query(internal.mediaAssets.assetById, { projectId, assetId: payload.assetId })).toMatchObject({ state: 'queued' })
  const job = await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })
  expect(job).toMatchObject({ id: finish.jobId, generation: finish.generation, assetId: payload.assetId, attempt: 1 })
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })).toBeNull()
})

test('expired attempts are fenced and publishing, deletion and webhooks keep their state', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-11T00:00:00Z'))
  const { t, projectId } = await setup()
  const otherProject = await t.mutation(internal.projects.create, { name: 'Other', ownerFirebaseUid: 'other' })
  await t.mutation(internal.mediaWebhooks.configureWebhook, { projectId, url: 'https://example.invalid/webhook', secret: serviceToken })
  await recordFirstPart(t)
  await recordSecondPart(t)
  await t.mutation(internal.mediaUploads.finishUpload, finish)
  const first = await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })
  expect(first?.attempt).toBe(1)
  vi.setSystemTime(new Date('2026-12-11T00:00:46Z'))
  const second = await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })
  expect(second?.attempt).toBe(2)
  const complete = { jobId: finish.jobId, attempt: 2, result: { state: 'ready' as const, prefix: 'output/' }, eventId: 'ready-event' }
  expect(await t.mutation(internal.mediaJobs.finishTranscode, { ...complete, attempt: 1 })).toBe(false)
  expect(await t.mutation(internal.mediaJobs.finishTranscode, complete)).toBe(true)
  expect(await t.mutation(internal.mediaJobs.finishTranscode, complete)).toBe(true)

  const delivery = await t.mutation(internal.mediaWebhooks.claimWebhook, {})
  expect(delivery).toMatchObject({ eventId: 'ready-event', attempt: 1 })
  expect(await t.mutation(internal.mediaWebhooks.finishWebhook, { eventId: 'ready-event', attempt: 1, status: 503, outcome: 'retry' })).toBe(true)
  expect(await t.mutation(internal.mediaWebhooks.claimWebhook, {})).toBeNull()
  vi.setSystemTime(new Date('2026-12-11T00:00:57Z'))
  const retry = await t.mutation(internal.mediaWebhooks.claimWebhook, {})
  expect(retry).toMatchObject({ eventId: delivery?.eventId, attempt: 2, body: delivery?.body })
  expect(await t.query(internal.mediaJobs.hasPending, {})).toBe(true)
  await t.mutation(internal.mediaWebhooks.finishWebhook, { eventId: 'ready-event', attempt: 2, status: 204, outcome: 'delivered' })
  expect(await t.query(internal.mediaJobs.hasPending, {})).toBe(false)

  const publish = { projectId, assetId: payload.assetId, playbackId: 'public-playback' }
  expect(await t.mutation(internal.mediaAssets.publishAsset, { ...publish, projectId: otherProject })).toEqual({ kind: 'missing' })
  expect(await t.mutation(internal.mediaAssets.publishAsset, publish)).toMatchObject({ kind: 'published' })
  expect(await t.query(internal.mediaAssets.publicOutput, { playbackId: publish.playbackId })).toEqual({ prefix: 'output/', projectId })
  expect(await t.query(internal.mediaAssets.listAssets, { projectId: otherProject, after: null })).toEqual({ data: [], nextCursor: null })
  await t.mutation(internal.mediaAssets.deleteAsset, { projectId, assetId: payload.assetId, jobId: 'cleanup' })
  await t.mutation(internal.mediaAssets.deleteAsset, { projectId, assetId: payload.assetId, jobId: 'duplicate-cleanup' })
  expect(await t.query(internal.mediaAssets.publicOutput, { playbackId: publish.playbackId })).toBeNull()
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'cleanup' })).toMatchObject({ id: 'cleanup', multipartId: payload.multipartId })
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'cleanup' })).toBeNull()
})

test('unpublish retires only the public ID and republish preserves private media and processing state', async () => {
  const { t, projectId } = await setup()
  const other = await t.mutation(internal.projects.create, { name: 'Other', ownerFirebaseUid: 'other' })
  const target = { projectId, assetId: payload.assetId }
  const assets = internal.mediaAssets
  expect(await t.mutation(assets.unpublishAsset, target)).toEqual({ kind: 'notReady' })
  await recordFirstPart(t)
  await recordSecondPart(t)
  await t.mutation(internal.mediaUploads.finishUpload, finish)
  await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })
  await t.mutation(internal.mediaJobs.finishTranscode, {
    jobId: finish.jobId, attempt: 1, eventId: 'ready', result: { state: 'ready', prefix: 'output/' },
  })
  const snapshot = () => t.run(async ({ db }) => ({
    asset: await db.query('mediaAssets').unique(),
    jobs: await db.query('mediaJobs').collect(),
    events: await db.query('mediaEvents').collect(),
    quota: await db.query('mediaProjectQuotas').unique(),
  }))
  const before = await snapshot()
  const first = await t.mutation(assets.publishAsset, { ...target, playbackId: 'first' })
  expect(await t.mutation(assets.publishAsset, { ...target, playbackId: 'unused' })).toEqual(first)
  expect(await t.mutation(assets.unpublishAsset, { ...target, projectId: other })).toEqual({ kind: 'missing' })
  const output = { projectId, prefix: 'output/' }
  expect(await t.query(assets.publicOutput, { playbackId: 'first' })).toEqual(output)

  const response = await t.fetch('/media/store', {
    method: 'POST', headers: { Authorization: `Bearer ${serviceToken}` },
    body: JSON.stringify({ op: 'unpublishAsset', args: target }),
  })
  expect(response.status).toBe(200)
  const unpublished = await response.json()
  expect(unpublished).toMatchObject({ kind: 'unpublished', asset: { state: 'ready', playbackId: null } })
  expect(await t.mutation(assets.unpublishAsset, target)).toEqual(unpublished)
  expect(await t.query(assets.publicOutput, { playbackId: 'first' })).toBeNull()
  expect(await t.query(assets.privateOutput, target)).toEqual(output)
  expect(await snapshot()).toEqual(before)

  await t.mutation(assets.publishAsset, { ...target, playbackId: 'second' })
  expect(await t.query(assets.publicOutput, { playbackId: 'second' })).toEqual(output)
  expect(await t.query(assets.publicOutput, { playbackId: 'first' })).toBeNull()
  await t.mutation(assets.deleteAsset, { ...target, jobId: 'cleanup' })
  expect(await t.mutation(assets.unpublishAsset, target)).toEqual({ kind: 'missing' })
})

test('a finalized source with the wrong byte count records a stable failure without queuing transcode', async () => {
  const { t, projectId } = await setup()
  await t.mutation(internal.mediaWebhooks.configureWebhook, { projectId, url: 'https://example.invalid/webhook', secret: serviceToken })
  await recordFirstPart(t)
  await recordSecondPart(t)
  await t.mutation(internal.mediaUploads.finishUpload, { ...finish, size: payload.sizeBytes + 1 })
  await t.mutation(internal.mediaUploads.finishUpload, finish)
  const asset = await t.query(internal.mediaAssets.assetById, { projectId, assetId: payload.assetId })
  expect(asset).toMatchObject({ state: 'failed', failureReason: 'Uploaded file size did not match the request.' })
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })).toBeNull()
  const delivery = await t.mutation(internal.mediaWebhooks.claimWebhook, {})
  expect(delivery?.eventId).toBe(finish.eventId)
  expect(JSON.parse(delivery!.body)).toMatchObject({ type: 'asset.failed', data: { status: 'failed', assetId: payload.assetId } })
})

test('project metrics cover only the project and the current seven UTC dates', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-11T23:59:59Z'))
  const { t, projectId } = await setup()
  const other = await t.mutation(internal.projects.create, { name: 'Other', ownerFirebaseUid: 'other' })
  await t.run(async ({ db }) => {
    for (const sample of [
      { projectId, assetId: 'first-day', readyAt: Date.parse('2026-12-05T00:00:00Z'), duration: 1000 },
      { projectId, assetId: 'today', readyAt: Date.parse('2026-12-11T00:00:00Z'), duration: 5000 },
      { projectId, assetId: 'old', readyAt: Date.parse('2026-12-04T23:59:59Z'), duration: 90_000 },
      { projectId: other, assetId: 'other', readyAt: Date.parse('2026-12-11T00:00:00Z'), duration: 90_000 },
    ]) {
      const completedAt = sample.readyAt - sample.duration
      await db.insert('mediaAssets', {
        projectId: sample.projectId, assetId: sample.assetId, readyAt: sample.readyAt, state: 'ready', createdAt: completedAt, deletedAt: null,
      })
      await db.insert('mediaUploads', {
        ...payload, assetId: sample.assetId, uploadId: `upload-${sample.assetId}`, objectKey: sample.assetId,
        nextOffset: payload.sizeBytes, partsRecorded: 1, completedAt,
      })
    }
    await db.insert('mediaPlaybackDaily', { projectId, day: '2026-12-04', bytes: 900, cacheBytes: 900, errors: 90 })
    await db.insert('mediaPlaybackDaily', { projectId, day: '2026-12-05', bytes: 100, errors: 1 })
    await db.insert('mediaPlaybackDaily', { projectId, day: '2026-12-11', bytes: 200, errors: 2 })
    await db.insert('mediaPlaybackDaily', { projectId: other, day: '2026-12-11', bytes: 900, cacheBytes: 900, errors: 90 })
  })
  await t.mutation(internal.mediaAssets.recordPlayback, { projectId, bytes: 0, cacheBytes: 300, errors: 0 })
  await t.mutation(internal.mediaAssets.recordPlayback, { projectId, bytes: 20, errors: 1 })
  await expect(t.mutation(internal.mediaAssets.recordPlayback, { projectId, bytes: 0, cacheBytes: -1, errors: 0 }))
    .rejects.toThrow('Invalid playback counters.')

  const readMetrics = async () => {
    const response = await t.fetch('/media/store', {
      method: 'POST', headers: { Authorization: `Bearer ${serviceToken}` },
      body: JSON.stringify({ op: 'projectMetrics', args: { projectId } }),
    })
    expect(response.status).toBe(200)
    return response.json()
  }
  expect(await readMetrics()).toEqual({
    windowDays: 7, readiness: { sampleCount: 2, averageSeconds: 3 },
    playback: { originBytes: 320, cacheBytes: 300, deliveryBytes: 620, playerErrors: 4 },
  })
  vi.setSystemTime(new Date('2026-12-12T00:00:00Z'))
  expect(await readMetrics()).toEqual({
    windowDays: 7, readiness: { sampleCount: 1, averageSeconds: 5 },
    playback: { originBytes: 220, cacheBytes: 300, deliveryBytes: 520, playerErrors: 3 },
  })
})

test('HTTP store requires a service bearer token and uses a fixed allowlist', async () => {
  const { t } = await setup()
  const request = (op: string, token?: string) => t.fetch('/media/store', {
    method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ op, args: source }),
  })
  expect((await request('awaitingUpload')).status).toBe(401)
  expect((await request('awaitingUpload', 'wrong')).status).toBe(401)
  expect((await request('projects:create', serviceToken)).status).toBe(400)
  const accepted = await request('awaitingUpload', serviceToken)
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toBe(true)
})

test('public reports are scoped to the current publication and count at most once per minute', async () => {
  vi.useFakeTimers()
  const today = Date.UTC(2026, 11, 13)
  vi.setSystemTime(today)
  const { t, projectId } = await setup()
  const other = await t.mutation(internal.projects.create, { name: 'Other', ownerFirebaseUid: 'other' })
  const id = '626967e7-4729-47a9-9c39-0249d463e4ab'
  const next = 'a4a1cebb-4739-4200-b236-8cb21b9307ca'
  const target = { projectId, assetId: payload.assetId }
  const report = (playbackId: string) => t.mutation(api.mediaAssets.reportEmbedFailure, { playbackId, reason: 'player' })
  const metrics = async (project = projectId) => (await t.query(internal.mediaAssets.projectMetrics, { projectId: project, today })).playback

  await t.run(async ({ db }) => {
    const asset = await db.query('mediaAssets').unique()
    await db.patch('mediaAssets', asset!._id, { state: 'ready', outputPrefix: 'test/' })
  })
  await report(id)
  expect((await metrics()).playerErrors).toBe(0)
  await t.mutation(internal.mediaAssets.publishAsset, { ...target, playbackId: id })
  await t.mutation(internal.mediaAssets.recordPlayback, { projectId, bytes: 50, errors: 1, cacheBytes: 10 })
  await expect(t.mutation(api.mediaAssets.reportEmbedFailure, {
    playbackId: id, reason: 'player', projectId: other,
  } as never)).rejects.toThrow()
  await report(id)
  await t.mutation(api.mediaAssets.reportEmbedFailure, { playbackId: id, reason: 'stalled' })
  const first = await t.run(async ({ db }) => (await db.query('mediaAssets').unique())!.lastEmbedFailureAt!)
  vi.setSystemTime(first + 59_999)
  await report(id)
  expect(await metrics()).toEqual({ originBytes: 50, cacheBytes: 10, deliveryBytes: 60, playerErrors: 2 })
  vi.setSystemTime(first + 60_000)
  await report(id)
  expect((await metrics()).playerErrors).toBe(3)
  await t.mutation(internal.mediaAssets.unpublishAsset, target)
  await t.mutation(internal.mediaAssets.publishAsset, { ...target, playbackId: next })
  await report(id)
  expect((await metrics()).playerErrors).toBe(3)
  await report(next)
  await t.mutation(internal.mediaAssets.deleteAsset, { ...target, jobId: 'delete' })
  vi.setSystemTime(first + 121_000)
  await report(next)
  expect((await metrics()).playerErrors).toBe(4)
  expect((await metrics(other)).playerErrors).toBe(0)
})
