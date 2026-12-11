/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const hourMs = 3_600_000
const baseHour = Date.parse('2026-12-11T01:00:00Z')

beforeEach(() => {
  vi.stubEnv('FIREBASE_PROJECT_ID', 'hlx-quota-test')
  vi.useFakeTimers()
  vi.setSystemTime(baseHour + 1000)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'Quota project', ownerFirebaseUid: 'owner' })
  return { t, projectId, snapshot: (hourStart = baseHour) => t.query(internal.mediaQuotas.snapshot, { projectId, hourStart }) }
}

function source(assetId: string, sizeBytes: number) {
  return { assetId, sizeBytes, bucket: 'sources', objectKey: `${assetId}/source.mp4`,
    uploadId: `upload-${assetId}`, multipartId: `multipart-${assetId}`, tokenHash: `token-${assetId}` }
}

async function addLegacyPending(t: Awaited<ReturnType<typeof setup>>['t'], projectId: Id<'projects'>, assetId: string,
  sizeBytes: number, cleanup?: 'running' | 'done',
) {
  await t.run(async ({ db }) => {
    await db.insert('mediaAssets', { projectId, assetId, state: 'awaiting_upload', createdAt: baseHour, deletedAt: cleanup ? baseHour : null })
    await db.insert('mediaUploads', { ...source(assetId, sizeBytes), nextOffset: sizeBytes, partsRecorded: 1 })
    if (cleanup) await db.insert('mediaJobs', { assetId, jobId: `cleanup-${assetId}`, kind: 'cleanup', state: cleanup,
      attempts: 1, availableAt: baseHour + 30_000 })
  })
}

test('hourly usage counts legacy and deleted uploads and resets at the UTC hour', async () => {
  const { t, projectId, snapshot } = await setup()
  expect(await snapshot()).toEqual({ revision: 0, reservedBytes: 0, usedUploads: 0, uploadLimit: 20, storageLimitBytes: 10_000_000_000 })
  await expect(t.mutation(internal.mediaQuotas.setLimits, { projectId, uploadLimit: 2, storageLimitBytes: -1 }))
    .rejects.toThrow('Media quota limits must be nonnegative safe integers.')
  await expect(t.mutation(internal.mediaQuotas.setLimits, { projectId, uploadLimit: 20_001, storageLimitBytes: 100 }))
    .rejects.toThrow('The hourly limit cannot exceed 20000 upload sessions.')
  await t.mutation(internal.mediaQuotas.setLimits, { projectId, uploadLimit: 2, storageLimitBytes: 100 })
  const other = await t.mutation(internal.projects.create, { name: 'Other', ownerFirebaseUid: 'other' })
  await addLegacyPending(t, projectId, 'deleted-legacy', 500, 'done')
  await addLegacyPending(t, other, 'other-legacy', 500)
  expect(await snapshot()).toMatchObject({ usedUploads: 1, reservedBytes: 0, uploadLimit: 2, storageLimitBytes: 100 })

  const first = { projectId, ...source('accepted', 30), revision: (await snapshot()).revision, storedBytes: 0 }
  expect(await t.mutation(internal.mediaUploads.createUpload, first)).toEqual({ kind: 'accepted' })
  expect(await t.mutation(internal.mediaUploads.createUpload, first)).toEqual({ kind: 'accepted' })
  const second = { ...first, ...source('blocked', 30) }
  expect(await t.mutation(internal.mediaUploads.createUpload, second)).toEqual({ kind: 'stale' })
  expect(await t.mutation(internal.mediaAssets.deleteAsset, { projectId, assetId: 'accepted', jobId: 'clean-accepted' })).toBe(true)
  expect(await snapshot()).toMatchObject({ usedUploads: 2, reservedBytes: 30 })
  expect(await t.mutation(internal.mediaUploads.createUpload, { ...second, revision: (await snapshot()).revision }))
    .toEqual({ kind: 'upload_limit', resetAt: baseHour + hourMs })
  expect(await t.query(internal.mediaUploads.getUpload, { uploadId: second.uploadId, tokenHash: second.tokenHash })).toBeNull()

  vi.setSystemTime(baseHour + hourMs)
  const next = await snapshot(baseHour + hourMs)
  expect(next.usedUploads).toBe(0)
  expect(await t.mutation(internal.mediaUploads.createUpload, { ...second, revision: next.revision })).toEqual({ kind: 'accepted' })
})

test('legacy reservations constrain storage until completion or successful cleanup and invalidate the reading', async () => {
  const { t, projectId, snapshot } = await setup()
  await t.mutation(internal.mediaQuotas.setLimits, { projectId, uploadLimit: 20, storageLimitBytes: 100 })
  await addLegacyPending(t, projectId, 'legacy', 30)
  await addLegacyPending(t, projectId, 'deleting-legacy', 20, 'running')
  await addLegacyPending(t, projectId, 'cleaned-legacy', 200, 'done')
  const before = await snapshot()
  expect(before.reservedBytes).toBe(50)
  const input = { projectId, ...source('new', 15), revision: before.revision, storedBytes: 36 }
  expect(await t.mutation(internal.mediaUploads.createUpload, input)).toEqual({ kind: 'storage_limit' })
  expect(await t.mutation(internal.mediaUploads.createUpload, { ...input, storedBytes: 35 })).toEqual({ kind: 'accepted' })

  const beforeFinish = await snapshot()
  expect(beforeFinish.reservedBytes).toBe(65)
  await t.mutation(internal.mediaUploads.finishUpload, { bucket: 'sources', objectKey: 'legacy/source.mp4',
    size: 30, generation: 'version', jobId: 'transcode-legacy', eventId: 'legacy-failed' })
  const afterFinish = await snapshot()
  expect(afterFinish).toMatchObject({ reservedBytes: 35, revision: beforeFinish.revision + 1 })
  expect(await t.mutation(internal.mediaJobs.finishCleanup, { jobId: 'cleanup-deleting-legacy', attempt: 1, success: true })).toBe(true)
  expect(await snapshot()).toMatchObject({ reservedBytes: 15, revision: afterFinish.revision + 1 })
  expect(await t.mutation(internal.mediaUploads.createUpload, { ...input, ...source('stale', 1), revision: afterFinish.revision, storedBytes: 65 }))
    .toEqual({ kind: 'stale' })
})

test('output reservations fence leases and are released only after commit or explicit cleanup', async () => {
  const { t, projectId, snapshot } = await setup()
  await t.mutation(internal.mediaQuotas.setLimits, { projectId, uploadLimit: 20, storageLimitBytes: 100 })
  await t.run(async ({ db }) => {
    await db.insert('mediaAssets', { projectId, assetId: 'asset', state: 'processing', createdAt: baseHour, deletedAt: null })
    await db.insert('mediaJobs', { jobId: 'transcode', assetId: 'asset', kind: 'transcode', state: 'running', attempts: 1,
      availableAt: baseHour + 30_000 })
  })
  const first = { jobId: 'transcode', attempt: 1, sizeBytes: 20, revision: (await snapshot()).revision, storedBytes: 80 }
  expect(await t.mutation(internal.mediaQuotas.reserveOutput, { ...first, attempt: 2 })).toEqual({ kind: 'lease_lost' })
  expect(await t.mutation(internal.mediaQuotas.reserveOutput, { ...first, storedBytes: 81 })).toEqual({ kind: 'storage_limit' })
  expect(await t.mutation(internal.mediaQuotas.reserveOutput, first)).toEqual({ kind: 'accepted' })
  expect(await t.mutation(internal.mediaQuotas.reserveOutput, first)).toEqual({ kind: 'accepted' })
  expect(await snapshot()).toMatchObject({ reservedBytes: 20, revision: first.revision + 1 })
  expect(await t.mutation(internal.mediaJobs.finishTranscode, { jobId: first.jobId, attempt: 1, eventId: 'unused', result: { state: 'queued' } })).toBe(true)
  expect((await snapshot()).reservedBytes).toBe(20)

  vi.setSystemTime(baseHour + 5000)
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })).toMatchObject({ attempt: 2 })
  const second = { ...first, attempt: 2, sizeBytes: 10, storedBytes: 70 }
  expect(await t.mutation(internal.mediaQuotas.reserveOutput, second)).toEqual({ kind: 'stale' })
  expect(await t.mutation(internal.mediaQuotas.reserveOutput, { ...second, revision: (await snapshot()).revision })).toEqual({ kind: 'accepted' })
  expect((await snapshot()).reservedBytes).toBe(30)

  expect(await t.mutation(internal.mediaJobs.finishTranscode, { jobId: first.jobId, attempt: 2, eventId: 'ready', result: { state: 'ready', prefix: 'output/' } })).toBe(true)
  expect((await snapshot()).reservedBytes).toBe(20)
  await t.mutation(internal.mediaQuotas.releaseOutput, { jobId: first.jobId, attempt: 1 })
  const released = await snapshot()
  expect(released.reservedBytes).toBe(0)
  await t.mutation(internal.mediaQuotas.releaseOutput, { jobId: first.jobId, attempt: 1 })
  expect(await snapshot()).toEqual(released)
})

test('a tracked incomplete upload keeps its reservation through a failed cleanup and releases once on success', async () => {
  const { t, projectId, snapshot } = await setup()
  const upload = { projectId, ...source('unfinished', 60), revision: 0, storedBytes: 0 }
  expect(await t.mutation(internal.mediaUploads.createUpload, upload)).toEqual({ kind: 'accepted' })
  await t.mutation(internal.mediaAssets.deleteAsset, { projectId, assetId: upload.assetId, jobId: 'cleanup' })
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'cleanup' })).toMatchObject({ attempt: 1 })
  expect(await t.mutation(internal.mediaJobs.finishCleanup, { jobId: 'cleanup', attempt: 1, success: false })).toBe(true)
  const held = await snapshot()
  expect(held.reservedBytes).toBe(60)

  vi.setSystemTime(baseHour + 5000)
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'cleanup' })).toMatchObject({ attempt: 2 })
  const done = { jobId: 'cleanup', attempt: 2, success: true }
  expect(await t.mutation(internal.mediaJobs.finishCleanup, done)).toBe(true)
  expect(await t.mutation(internal.mediaJobs.finishCleanup, done)).toBe(true)
  expect(await snapshot()).toMatchObject({ usedUploads: 1, reservedBytes: 0, revision: held.revision + 1 })
})
