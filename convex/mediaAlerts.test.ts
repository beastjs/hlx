/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const firebaseProjectId = 'hlx-alert-test'
const issuer = `https://securetoken.google.com/${firebaseProjectId}`
const now = Date.parse('2026-12-11T01:00:00Z')

beforeEach(() => {
  vi.stubEnv('FIREBASE_PROJECT_ID', firebaseProjectId)
  vi.useFakeTimers()
  vi.setSystemTime(now)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'Alert project', ownerFirebaseUid: 'owner' })
  const otherProject = await t.mutation(internal.projects.create, { name: 'Other project', ownerFirebaseUid: 'other' })
  const asOwner = t.withIdentity({ issuer, subject: 'owner' })
  return { t, projectId, otherProject, asOwner }
}

async function addJob(t: Awaited<ReturnType<typeof setup>>['t'], projectId: Id<'projects'>, assetId: string,
  state: 'queued' | 'running', availableAt: number, kind: 'transcode' | 'cleanup' = 'transcode', deletedAt: number | null = null,
) {
  await t.run(async ({ db }) => {
    await db.insert('mediaAssets', { projectId, assetId, state: state === 'queued' ? 'queued' : 'processing', createdAt: availableAt, deletedAt })
    await db.insert('mediaJobs', { jobId: `job-${assetId}`, assetId, kind, state, attempts: state === 'queued' ? 0 : 1, availableAt })
  })
}

test('encode alerts observe grace periods, project ownership, recovery and deletion', async () => {
  const { t, projectId, otherProject, asOwner } = await setup()
  await t.mutation(internal.projects.addMember, { projectId, firebaseUid: 'member' })
  await addJob(t, projectId, 'stalled-queued', 'queued', now - 301_000)
  await addJob(t, projectId, 'stalled-lease', 'running', now - 61_000)
  await addJob(t, projectId, 'warm-queue', 'queued', now - 1000)
  await addJob(t, projectId, 'warm-lease', 'running', now + 45_000)
  await addJob(t, projectId, 'cleanup', 'queued', now - 400_000, 'cleanup', now)

  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toEqual([])
  await t.mutation(internal.mediaAlerts.scan, {})
  const started = await asOwner.query(api.mediaAlerts.list, { projectId })
  expect(started.map(alert => alert.assetId).sort()).toEqual(['stalled-lease', 'stalled-queued'])
  expect(started.every(alert => alert.kind === 'stalled_encode' && alert.eventType === null && alert.status === null)).toBe(true)
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toEqual(started)

  await expect(asOwner.query(api.mediaAlerts.list, { projectId: otherProject })).rejects.toThrow('Only project owners')
  const asOther = t.withIdentity({ issuer, subject: 'other' })
  await expect(asOther.query(api.mediaAlerts.list, { projectId })).rejects.toThrow('Only project owners')
  expect(await asOther.query(api.mediaAlerts.list, { projectId: otherProject })).toEqual([])
  await expect(t.withIdentity({ issuer, subject: 'member' }).query(api.mediaAlerts.list, { projectId })).rejects.toThrow('Only project owners')
  await expect(t.query(api.mediaAlerts.list, { projectId })).rejects.toThrow('Only project owners')

  expect(await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })).toMatchObject({ assetId: 'stalled-queued' })
  expect((await asOwner.query(api.mediaAlerts.list, { projectId })).map(alert => alert.assetId)).toEqual(['stalled-lease'])
  await t.mutation(internal.mediaAssets.deleteAsset, { projectId, assetId: 'stalled-lease', jobId: 'cleanup-stalled' })
  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toEqual([])

  vi.setSystemTime(now + 106_000)
  await t.mutation(internal.mediaAlerts.scan, {})
  const reopened = (await asOwner.query(api.mediaAlerts.list, { projectId })).find(alert => alert.assetId === 'stalled-queued')
  expect(reopened).toMatchObject({ id: started.find(alert => alert.assetId === 'stalled-queued')?.id, attempts: 1 })
})

test('a subsequent scan reaches queued work past an inspected batch', async () => {
  const { t, projectId, asOwner } = await setup()
  await t.run(async ({ db }) => {
    for (let i = 0; i < 50; i++) {
      await db.insert('mediaJobs', { jobId: `missing-${i}`, assetId: `missing-${i}`, kind: 'transcode', state: 'queued', attempts: 0, availableAt: now - 303_000 })
    }
  })
  await addJob(t, projectId, 'later-candidate', 'queued', now - 301_000)
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toEqual([])
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toMatchObject([{ assetId: 'later-candidate' }])
})

test('running encodes alert after 45 minutes despite renewed leases and clear when finished or requeued', async () => {
  const { t, projectId, asOwner } = await setup()
  await addJob(t, projectId, 'finishing', 'queued', now - 1000)
  await addJob(t, projectId, 'retrying', 'queued', now - 1000)
  await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })
  await t.mutation(internal.mediaJobs.claimJob, { kind: 'transcode' })

  const end = now + 45 * 60_000 + 1000
  vi.setSystemTime(end - 2000)
  // Simulate both workers renewing their heartbeats throughout the encode.
  await t.run(async ({ db }) => {
    for (const jobId of ['job-finishing', 'job-retrying']) {
      const job = await db.query('mediaJobs').withIndex('by_job_id', index => index.eq('jobId', jobId)).unique()
      if (!job) throw new Error('The transcode job was not claimed.')
      await db.patch('mediaJobs', job._id, { availableAt: end + 45_000 })
    }
  })
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toEqual([])
  vi.setSystemTime(end)
  await t.mutation(internal.mediaAlerts.scan, {})
  expect((await asOwner.query(api.mediaAlerts.list, { projectId })).map(alert => alert.assetId).sort()).toEqual(['finishing', 'retrying'])

  expect(await t.mutation(internal.mediaJobs.finishTranscode, {
    jobId: 'job-finishing', attempt: 1, eventId: 'ready', result: { state: 'ready', prefix: 'output/' },
  })).toBe(true)
  expect(await t.mutation(internal.mediaJobs.finishTranscode, {
    jobId: 'job-retrying', attempt: 1, eventId: 'unused', result: { state: 'queued' },
  })).toBe(true)
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toEqual([])
})

test('terminal webhook failures alert immediately and deduplicate with recent legacy failures', async () => {
  const { t, projectId, asOwner } = await setup()
  await t.run(async ({ db }) => {
    for (const [eventId, state, availableAt] of [
      ['terminal', 'sending', now + 20_000], ['retry', 'sending', now + 20_000],
      ['legacy', 'failed', now - 60_000], ['old', 'failed', now - 8 * 86_400_000],
    ] as const) {
      await db.insert('mediaEvents', { eventId, projectId, assetId: `${eventId}-asset`, type: 'asset.ready', body: '{}' })
      await db.insert('mediaWebhookDeliveries', { eventId, state, attempts: 1, availableAt })
    }
    await db.insert('mediaWebhookAttempts', { eventId: 'legacy', attempt: 1, status: 410, outcome: 'failed' })
  })

  const terminal = { eventId: 'terminal', attempt: 1, status: 503, outcome: 'failed' as const }
  expect(await t.mutation(internal.mediaWebhooks.finishWebhook, terminal)).toBe(true)
  expect(await t.mutation(internal.mediaWebhooks.finishWebhook, terminal)).toBe(true)
  expect(await t.mutation(internal.mediaWebhooks.finishWebhook, { ...terminal, eventId: 'retry', outcome: 'retry' })).toBe(true)
  const immediate = await asOwner.query(api.mediaAlerts.list, { projectId })
  expect(immediate).toMatchObject([{ kind: 'failed_webhook', assetId: 'terminal-asset', eventType: 'asset.ready', status: 503, attempts: 1 }])

  await t.mutation(internal.mediaAlerts.scan, {})
  const recovered = await asOwner.query(api.mediaAlerts.list, { projectId })
  expect(recovered).toHaveLength(2)
  expect(recovered).toEqual(expect.arrayContaining([
    immediate[0], expect.objectContaining({ kind: 'failed_webhook', assetId: 'legacy-asset', status: 410 }),
  ]))
  await t.mutation(internal.mediaAlerts.scan, {})
  expect(await asOwner.query(api.mediaAlerts.list, { projectId })).toEqual(recovered)
})
