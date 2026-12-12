/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const issuer = 'https://securetoken.google.com/webhook-test'
const serviceToken = 'test-service-credential-over-32-bytes'
const secret = 'webhook-secret-at-least-32-bytes'
const url = 'https://hooks.example.test/private/path?key=hidden'
const eventId = 'test-event'
const body = JSON.stringify({ id: eventId, type: 'asset.ready', data: { assetId: 'asset' } })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-12T01:00:00Z'))
  vi.stubEnv('FIREBASE_PROJECT_ID', 'webhook-test')
  vi.stubEnv('HLX_MEDIA_SERVICE_TOKEN', serviceToken)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'Test', ownerFirebaseUid: 'owner' })
  const owner = t.withIdentity({ issuer, subject: 'owner' })
  await t.mutation(internal.mediaWebhooks.configureWebhook, { projectId, url, secret })
  await t.run(async ({ db }) => {
    await db.insert('mediaEvents', { projectId, eventId, assetId: 'asset', type: 'asset.ready', body })
    await db.insert('mediaWebhookDeliveries', { eventId, state: 'pending', attempts: 0, availableAt: Date.now() })
  })
  async function rpc(op: string, args = {}) {
    const result = await t.fetch('/media/store', {
      method: 'POST', headers: { Authorization: 'Bearer ' + serviceToken }, body: JSON.stringify({ op, args }),
    })
    expect(result.status).toBe(200)
    return result.json()
  }
  const alerts = () => owner.query(api.mediaAlerts.list, { projectId })
  const replay = (expectedAttempts: number) => owner.mutation(api.mediaWebhooks.replay, { projectId, eventId, expectedAttempts })
  const history = () => owner.query(api.mediaWebhooks.history, { projectId })
  return { t, projectId, owner, rpc, alerts, replay, history }
}

test('six failures, a replay retry and recovery preserve the payload, fence stale completions and resolve the alert', async () => {
  const { rpc, alerts, history, replay } = await setup()
  await expect(replay(0)).rejects.toThrow('latest failed')
  for (let attempt = 1; attempt <= 6; attempt++) {
    expect(await rpc('claimWebhook')).toMatchObject({ eventId, attempt, body, url, secret })
    expect(await rpc('finishWebhook', { eventId, attempt, status: 503, outcome: attempt < 6 ? 'retry' : 'failed' })).toBe(true)
    vi.setSystemTime(Date.now() + 5000 * 2 ** attempt + 1000)
  }
  expect(await rpc('claimWebhook')).toBeNull()
  expect(await alerts()).toMatchObject([{ eventId, attempts: 6, status: 503 }])
  await replay(6)
  await expect(replay(6)).rejects.toThrow('latest failed')
  expect(await alerts()).toHaveLength(1)
  const replayJob = await rpc('claimWebhook')
  expect(replayJob).toMatchObject({ attempt: 1, body, secret, url })
  expect(await rpc('finishWebhook', { eventId, attempt: 1, status: 204, outcome: 'delivered' })).toBe(false)
  await expect(replay(7)).rejects.toThrow('latest failed')
  expect(await rpc('finishWebhook', { eventId: replayJob.eventId, attempt: 1, status: null, outcome: 'retry' })).toBe(true)
  const pending = (await history()).events[0]!
  expect(pending.state).toBe('pending')
  expect(pending.retryAt! - Date.now()).toBeCloseTo(10000, -2)
  vi.setSystemTime(pending.retryAt! + 1)
  const retry = await rpc('claimWebhook')
  expect(retry).toMatchObject({ attempt: 2, body, secret, url })
  expect(await rpc('finishWebhook', { eventId: retry.eventId, attempt: 2, status: 204, outcome: 'delivered' })).toBe(true)
  expect(await alerts()).toEqual([])
  await expect(replay(8)).rejects.toThrow('latest failed')
  const page = await history()
  expect(page.endpointOrigin).toBe('https://hooks.example.test')
  expect(page.events[0]).toMatchObject({ eventId, state: 'delivered', attempts: 8 })
  expect(page.events[0]!.recent).toHaveLength(6)
  expect(page.events[0]!.recent.slice(0, 3)).toMatchObject([
    { attempt: 8, replay: true, status: 204 }, { attempt: 7, replay: true, status: null }, { attempt: 6, replay: false, status: 503 },
  ])
  for (const value of [secret, 'private/path', 'key=hidden', '"body"']) expect(JSON.stringify(page)).not.toContain(value)
})

test('only the owning project can inspect events and replay, and a failed replay updates a single alert', async () => {
  const { t, owner, projectId, alerts, replay, rpc } = await setup()
  const otherId = await t.mutation(internal.projects.create, { name: 'Other', ownerFirebaseUid: 'member' })
  await t.mutation(internal.projects.addMember, { projectId, firebaseUid: 'member' })
  const member = t.withIdentity({ issuer, subject: 'member' })
  await rpc('claimWebhook')
  await rpc('finishWebhook', { eventId, attempt: 1, status: 400, outcome: 'failed' })
  const args = { projectId, eventId, expectedAttempts: 1 }
  for (const caller of [t, member, t.withIdentity({ issuer: 'wrong', subject: 'owner' })]) {
    await expect(caller.query(api.mediaWebhooks.history, { projectId })).rejects.toThrow('Only project owners')
    await expect(caller.mutation(api.mediaWebhooks.replay, args)).rejects.toThrow('Only project owners')
  }
  expect((await member.query(api.mediaWebhooks.history, { projectId: otherId, eventId })).events).toEqual([])
  await expect(member.mutation(api.mediaWebhooks.replay, { ...args, projectId: otherId })).rejects.toThrow('not found')
  await expect(t.mutation(internal.mediaWebhooks.disconnectWebhook, { projectId, expectedUrl: 'https://old.invalid/' })).rejects.toThrow('changed')
  await t.mutation(internal.mediaWebhooks.disconnectWebhook, { projectId, expectedUrl: url })
  expect((await owner.query(api.mediaWebhooks.history, { projectId })).endpointOrigin).toBeNull()
  await expect(replay(1)).rejects.toThrow('No webhook endpoint')
  await t.mutation(internal.mediaWebhooks.configureWebhook, { projectId, url, secret })
  await replay(1)
  const job = await rpc('claimWebhook')
  await rpc('finishWebhook', { eventId: job.eventId, attempt: 1, status: 410, outcome: 'failed' })
  expect(await alerts()).toMatchObject([{ eventId, attempts: 2, status: 410 }])
  await expect(replay(1)).rejects.toThrow('latest failed')
  await replay(2)
  expect((await rpc('claimWebhook')).body).toBe(body)
  expect(await rpc('finishWebhook', { eventId: job.eventId, attempt: 1, status: 204, outcome: 'delivered' })).toBe(false)
  expect(await alerts()).toHaveLength(1)
})

test('paged history and alert lookup include older events without inventing deliveries', async () => {
  const { t, owner, projectId, history } = await setup()
  await t.run(async ({ db }) => {
    for (let i = 0; i < 15; i++) {
      await db.insert('mediaEvents', { projectId, eventId: 'older-' + i, assetId: 'asset', type: 'asset.failed', body: '{}' })
    }
  })
  const page = await history()
  expect(page.events).toHaveLength(15)
  expect(page.events.every(event => !event.state && !event.recent.length)).toBe(true)
  const last = await owner.query(api.mediaWebhooks.history, { projectId, cursor: page.nextCursor! })
  expect(last.events).toMatchObject([{ eventId }])
  expect(await owner.query(api.mediaWebhooks.history, { projectId, eventId })).toEqual(last)
})
