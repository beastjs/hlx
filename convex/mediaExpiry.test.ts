/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const issuer = 'https://securetoken.google.com/hlx-expiry'
const start = Date.UTC(2026, 11, 12)
const hour = 3_600_000
const day = 24 * hour
const auth = (id: string) => ({ uploadId: 'upload-' + id, tokenHash: 'hash-' + id })
const part = (id: string, number = 1) => ({ ...auth(id), partNumber: number, offset: (number - 1) * 5, size: 5 })
const source = (id: string) => ({ bucket: 'sources', objectKey: 'source-' + id })
const digest = 'a'.repeat(64)

beforeEach(() => {
  vi.stubEnv('FIREBASE_PROJECT_ID', 'hlx-expiry')
  vi.useFakeTimers()
  vi.setSystemTime(start)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'Expiry', ownerFirebaseUid: 'owner' })
  const owner = t.withIdentity({ issuer, subject: 'owner' })
  const snapshot = () => t.query(internal.mediaQuotas.snapshot, { projectId, hourStart: start })
  async function create(id: string) {
    const result = await t.mutation(internal.mediaUploads.createUpload, {
      ...auth(id), ...source(id), projectId, assetId: id, sizeBytes: 10, multipartId: 'multipart-' + id,
      revision: (await snapshot()).revision, storedBytes: 0,
    })
    expect(result.kind).toBe('accepted')
  }
  const scan = () => t.mutation(internal.mediaUploads.expireInactive, {})
  const get = (id: string) => t.query(internal.mediaUploads.getUpload, auth(id))
  const claim = () => t.mutation(internal.mediaJobs.claimJob, { kind: 'cleanup' })
  const alerts = () => owner.query(api.mediaAlerts.list, { projectId })
  return { t, projectId, owner, snapshot, create, scan, get, claim, alerts }
}

test('a stalled upload expires while a slow upload crosses multiple deadlines and completes', async () => {
  const { t, projectId, snapshot, create, get, scan, claim } = await setup()
  await create('stalled')
  await create('slow')
  const before = await snapshot()
  vi.setSystemTime(start + 23 * hour)
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...part('slow'), digest })).toEqual({ kind: 'accepted' })
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...part('stalled', 2), digest })).toEqual({ kind: 'conflict' })
  expect(await get('stalled')).not.toBeNull()
  expect((await scan()).expired).toBe(0)

  vi.setSystemTime(start + day + 1000)
  expect(await get('stalled')).toBeNull()
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...part('stalled'), digest })).toEqual({ kind: 'missing' })
  expect(await scan()).toEqual({ initialized: 0, expired: 1 })
  expect((await scan()).expired).toBe(0)
  expect(await t.mutation(internal.mediaAssets.deleteAsset, { assetId: 'stalled', projectId, jobId: 'duplicate' })).toBe(true)
  expect(await snapshot()).toEqual(before)
  const cleanup = await claim()
  expect(cleanup).toMatchObject({ ...source('stalled'), assetId: 'stalled', multipartId: 'multipart-stalled', generation: null })
  expect(await claim()).toBeNull()
  expect(await t.mutation(internal.mediaJobs.finishCleanup, { jobId: cleanup!.id, attempt: 1, success: true })).toBe(true)
  expect((await snapshot()).reservedBytes).toBe(10)

  vi.setSystemTime(start + 46 * hour)
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...part('slow'), digest })).toEqual({ kind: 'accepted' })
  vi.setSystemTime(start + 48 * hour)
  expect((await scan()).expired).toBe(0)
  expect(await t.mutation(internal.mediaUploads.recordPart, { ...part('slow'), etag: 'first' })).toBe(5)
  vi.setSystemTime(start + 71 * hour)
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...part('slow'), digest })).toMatchObject({ kind: 'stored' })
  vi.setSystemTime(start + 73 * hour)
  expect((await scan()).expired).toBe(0)
  await t.mutation(internal.mediaUploads.preparePart, { ...part('slow', 2), digest })
  await t.mutation(internal.mediaUploads.recordPart, { ...part('slow', 2), etag: 'second' })
  await t.mutation(internal.mediaUploads.finishUpload, { ...source('slow'), generation: 'gen', size: 10, jobId: 'encode', eventId: 'unused' })
  vi.setSystemTime(start + 6 * day)
  expect((await scan()).expired).toBe(0)
  expect(await get('slow')).toMatchObject({ completed: true })
  expect(await claim()).toBeNull()
  expect((await snapshot()).reservedBytes).toBe(0)
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })).toMatchObject({ assetId: 'slow' })
})

test('expired final parts cannot revive a session or emit a processing event', async () => {
  const { t, create, get, scan, claim } = await setup()
  await create('pending')
  for (const n of [1, 2]) {
    await t.mutation(internal.mediaUploads.preparePart, { ...part('pending', n), digest })
    await t.mutation(internal.mediaUploads.recordPart, { ...part('pending', n), etag: String(n) })
  }
  vi.setSystemTime(start + 23 * hour)
  expect(await t.mutation(internal.mediaUploads.preparePart, { ...part('pending'), digest: 'b'.repeat(64) })).toEqual({ kind: 'conflict' })
  const deadline = await t.run(async ({ db }) => (await db.query('mediaAssets').unique())!.uploadExpiresAt!)
  vi.setSystemTime(deadline)
  expect(await get('pending')).toBeNull()
  expect(await t.query(internal.mediaUploads.getUploadParts, auth('pending'))).toBeNull()
  await t.mutation(internal.mediaUploads.finishUpload, { ...source('pending'), generation: 'late', size: 10, jobId: 'late', eventId: 'late' })
  expect((await scan()).expired).toBe(1)
  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })).toBeNull()
  expect(await t.run(({ db }) => db.query('mediaEvents').first())).toBeNull()
  expect(await claim()).toMatchObject({ assetId: 'pending', generation: null })
})

test('pre-upgrade sessions receive a full grace period and the expiry queue drains in bounded batches', async () => {
  const { t, projectId, scan } = await setup()
  await t.run(async ({ db }) => {
    for (let i = 0; i < 51; i++) {
      await db.insert('mediaAssets', { projectId, state: 'awaiting_upload', assetId: 'old-' + i, createdAt: start - 5 * day, deletedAt: null })
    }
  })
  expect(await scan()).toEqual({ initialized: 50, expired: 0 })
  expect(await scan()).toEqual({ initialized: 1, expired: 0 })
  vi.setSystemTime(start + day - 1000)
  expect((await scan()).expired).toBe(0)
  vi.setSystemTime(start + day + 1000)
  expect((await scan()).expired).toBe(50)
  expect((await scan()).expired).toBe(1)
  expect((await scan()).expired).toBe(0)
})

test('only the owning project can restart exhausted cleanup and only the current lease releases quota', async () => {
  const { t, projectId, owner, snapshot, create, claim, alerts } = await setup()
  const other = await t.mutation(internal.projects.create, { name: 'Other', ownerFirebaseUid: 'member' })
  await t.mutation(internal.projects.addMember, { projectId, firebaseUid: 'member' })
  const member = t.withIdentity({ issuer, subject: 'member' })
  await create('bad')
  const jobId = 'cleanup'
  await t.mutation(internal.mediaAssets.deleteAsset, { projectId, jobId, assetId: 'bad' })
  const before = await snapshot()
  const finish = (attempt: number, success: boolean) => t.mutation(internal.mediaJobs.finishCleanup, { jobId, attempt, success })
  for (let i = 1; i <= 8; i++) {
    expect(await claim()).toMatchObject({ attempt: i })
    expect(await finish(i, false)).toBe(true)
    vi.setSystemTime(Date.now() + 300_000)
  }
  expect(await claim()).toBeNull()
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await alerts()).toMatchObject([{ kind: 'failed_cleanup', attempts: 8, cleanupRetrying: false }])
  const args = { projectId, alertId: (await alerts())[0]!.id, expectedAttempts: 8 }
  for (const caller of [t, member, t.withIdentity({ subject: 'owner', issuer: 'wrong' })]) {
    await expect(caller.mutation(api.mediaAlerts.retryCleanup, args)).rejects.toThrow('Only project owners')
  }
  await expect(member.mutation(api.mediaAlerts.retryCleanup, { ...args, projectId: other })).rejects.toThrow('not found')
  await owner.mutation(api.mediaAlerts.retryCleanup, args)
  await expect(owner.mutation(api.mediaAlerts.retryCleanup, args)).rejects.toThrow('latest failed')
  expect(await alerts()).toMatchObject([{ cleanupRetrying: true }])
  for (let i = 9; i <= 16; i++) {
    expect(await claim()).toMatchObject({ attempt: i })
    if (i < 16) expect(await finish(i, false)).toBe(true)
    vi.setSystemTime(Date.now() + 300_000)
  }
  // The last lease expired without reporting its outcome.
  expect(await claim()).toBeNull()
  expect(await alerts()).toMatchObject([{ id: args.alertId, attempts: 16, cleanupRetrying: false }])
  await expect(owner.mutation(api.mediaAlerts.retryCleanup, args)).rejects.toThrow('latest failed')
  const current = { ...args, expectedAttempts: 16 }
  await owner.mutation(api.mediaAlerts.retryCleanup, current)
  expect(await claim()).toMatchObject({ attempt: 17 })
  expect(await finish(16, true)).toBe(false)
  expect(await snapshot()).toEqual(before)
  expect(await finish(17, true)).toBe(true)
  expect(await finish(17, true)).toBe(true)
  expect(await snapshot()).toMatchObject({ reservedBytes: 0, revision: before.revision + 1 })
  expect(await alerts()).toEqual([])
  await expect(owner.mutation(api.mediaAlerts.retryCleanup, current)).rejects.toThrow('not found')
})

test('the alert scan recovers previously exhausted jobs once and leaves live assets alone', async () => {
  const { t, projectId, create, alerts, owner, claim, get } = await setup()
  await create('lost')
  await create('live')
  await t.mutation(internal.mediaAssets.deleteAsset, { projectId, assetId: 'lost', jobId: 'old' })
  await t.run(async ({ db }) => {
    const job = await db.query('mediaJobs').unique()
    await db.patch('mediaJobs', job!._id, { state: 'failed', attempts: 8 })
    await db.insert('mediaJobs', { assetId: 'live', jobId: 'invalid', kind: 'cleanup', state: 'failed', attempts: 8, availableAt: start })
  })
  await t.mutation(internal.mediaAlerts.scan, {})
  const entries = await alerts()
  expect(entries).toMatchObject([{ assetId: 'lost', kind: 'failed_cleanup', attempts: 8 }])
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await alerts()).toEqual(entries)
  await owner.mutation(api.mediaAlerts.retryCleanup, { projectId, alertId: entries[0]!.id, expectedAttempts: 8 })
  expect(await claim()).toMatchObject({ id: 'old', attempt: 9, assetId: 'lost' })
  expect(await get('live')).not.toBeNull()
})
