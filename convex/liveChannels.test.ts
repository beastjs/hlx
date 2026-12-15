/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const identity = (subject: string) => ({ issuer: 'https://securetoken.google.com/live-test', subject })
const channels = api.liveChannels
const session = internal.liveChannels.session

beforeEach(() => {
  vi.stubEnv('FIREBASE_PROJECT_ID', 'live-test')
  vi.stubEnv('CONVEX_CLOUD_URL', 'https://live-test.convex.cloud')
  vi.useFakeTimers()
  vi.setSystemTime(1_800_000_000_000)
})
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers() })

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'A', ownerFirebaseUid: 'a' })
  const other = await t.mutation(internal.projects.create, { name: 'B', ownerFirebaseUid: 'b' })
  await t.mutation(internal.projects.addMember, { projectId, firebaseUid: 'member' })
  const owner = t.withIdentity(identity('a'))
  const created = await owner.action(channels.issue, { projectId, target: { name: '  First show  ' } })
  const { channelId, playbackId, revision } = created
  const password = created.streamKey.split('pass=')[1]!
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password))
  const keyHash = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
  const begin = { playbackId, connectionId: 'first', operation: { kind: 'begin' as const, keyHash } }
  return { t, owner, projectId, other, target: { channelId, revision }, created, begin }
}

test('only the channel project owner can list, create, rotate and revoke', async () => {
  const { t, owner, projectId, other, target } = await setup()
  const foreign = t.withIdentity(identity('b'))
  for (const caller of [t, foreign, t.withIdentity(identity('member')), t.withIdentity({ ...identity('a'), issuer: 'wrong' })]) {
    await expect(caller.query(channels.list, { projectId })).rejects.toThrow('Only project owners')
    await expect(caller.action(channels.issue, { projectId, target: { name: 'Show' } })).rejects.toThrow('Only project owners')
    await expect(caller.action(channels.issue, { projectId, target })).rejects.toThrow('Only project owners')
    await expect(caller.mutation(channels.revoke, { projectId, ...target })).rejects.toThrow('Only project owners')
  }
  await expect(foreign.action(channels.issue, { projectId: other, target })).rejects.toThrow('Channel not found')
  await expect(foreign.mutation(channels.revoke, { projectId: other, ...target })).rejects.toThrow('Channel not found')
  expect((await foreign.query(channels.list, { projectId: other })).channels).toEqual([])
  for (const name of ['   ', 'x'.repeat(81), 'hlx_live_secret']) {
    await expect(owner.action(channels.issue, { projectId, target: { name } })).rejects.toThrow('channel name')
  }
})

test('only the issuance response contains the secret and each key is bound to its channel', async () => {
  const { t, owner, projectId, target, created, begin } = await setup()
  expect(created.streamKey).toMatch(/^[a-f0-9]{32}\?user=encoder&pass=hlx_live_[a-f0-9]{64}$/)
  const row = await t.run(ctx => ctx.db.get('liveChannels', target.channelId))
  expect(row?.keyHash).toBe(begin.operation.keyHash)
  expect(JSON.stringify(row)).not.toContain('hlx_live_')
  const page = await owner.query(channels.list, { projectId })
  expect(page.channels[0]).toEqual({ ...target, playbackId: created.playbackId, name: 'First show',
    revokedAt: null, issuedAt: row!.issuedAt, activeUntil: null })
  const next = await owner.action(channels.issue, { projectId, target: { name: 'Next' } })
  expect(await t.mutation(session, { ...begin, playbackId: next.playbackId })).toBe(false)
})

test('rotation and revocation end active sessions and stale commands cannot touch replacements', async () => {
  const { t, owner, projectId, target, created, begin } = await setup()
  expect(await t.mutation(session, begin)).toBe(true)
  const rotated = await owner.action(channels.issue, { projectId, target })
  expect(rotated.playbackId).toBe(created.playbackId)
  expect(rotated.streamKey).not.toBe(created.streamKey)
  expect(await t.mutation(session, begin)).toBe(false)
  expect(await t.mutation(session, { ...begin, operation: { kind: 'renew' } })).toBe(false)
  await expect(owner.mutation(channels.revoke, { projectId, ...target })).rejects.toThrow('key changed')
  await expect(owner.action(channels.issue, { projectId, target })).rejects.toThrow('key changed')
  const next = { ...target, revision: rotated.revision }
  const hash = await t.run(async ctx => (await ctx.db.get('liveChannels', target.channelId))!.keyHash!)
  const second = { ...begin, connectionId: 'second', operation: { ...begin.operation, keyHash: hash } }
  expect(await t.mutation(session, second)).toBe(true)
  await owner.mutation(channels.revoke, { projectId, ...next })
  expect(await t.mutation(session, second)).toBe(false)
  expect(await t.mutation(session, { ...second, operation: { kind: 'renew' } })).toBe(false)
  const [revoked] = (await owner.query(channels.list, { projectId })).channels
  expect(revoked).toMatchObject({ revokedAt: expect.any(Number), activeUntil: null })
  const newKey = await owner.action(channels.issue, { projectId, target: { ...target, revision: revoked!.revision } })
  expect(newKey.playbackId).toBe(created.playbackId)
  expect(await t.mutation(session, second)).toBe(false)
})

test('concurrent publishers are excluded and expired or delayed calls cannot affect a successor', async () => {
  const { t, begin } = await setup()
  expect(await t.mutation(session, begin)).toBe(true)
  const second = { ...begin, connectionId: 'second' }
  expect(await t.mutation(session, second)).toBe(false)
  vi.advanceTimersByTime(16_000)
  expect(await t.mutation(session, { ...begin, operation: { kind: 'renew' } })).toBe(false)
  expect(await t.mutation(session, second)).toBe(true)
  expect(await t.mutation(session, { ...begin, operation: { kind: 'end' } })).toBe(false)
  expect(await t.mutation(session, { ...second, operation: { kind: 'renew' } })).toBe(true)
  expect(await t.mutation(session, { ...second, operation: { kind: 'end' } })).toBe(true)
  expect(await t.mutation(session, begin)).toBe(true)
})

test('a channel restored to another deployment requires a new publishing key', async () => {
  const { t, begin } = await setup()
  vi.stubEnv('CONVEX_CLOUD_URL', 'https://another-test.convex.cloud')
  expect(await t.mutation(session, begin)).toBe(false)
})

test('relay accepts only the dedicated credential', async () => {
  const { t, begin } = await setup()
  const call = (token: string) => t.fetch('/live/session', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(begin) })
  vi.stubEnv('HLX_LIVE_RELAY_TOKEN', '')
  expect((await call('')).status).toBe(503)
  vi.stubEnv('HLX_LIVE_RELAY_TOKEN', 'a'.repeat(64))
  vi.stubEnv('HLX_MEDIA_SERVICE_TOKEN', 'a'.repeat(64))
  expect((await call('a'.repeat(64))).status).toBe(503)
  vi.stubEnv('HLX_MEDIA_SERVICE_TOKEN', 'b'.repeat(64))
  expect((await call('b'.repeat(64))).status).toBe(401)
  expect(await (await call('a'.repeat(64))).json()).toBe(true)
})

test('the dashboard and authenticated relay must agree on the encrypted endpoint', async () => {
  const { t, owner, projectId, begin } = await setup()
  const token = 'a'.repeat(64)
  const endpoint = 'rtmps://ingest.example.com:443/live'
  vi.stubEnv('HLX_LIVE_RELAY_TOKEN', token)
  vi.stubEnv('HLX_LIVE_INGEST_URL', endpoint)
  const request = (url?: string, method = 'GET') => t.fetch('/live/session', {
    method, headers: { Authorization: 'Bearer ' + token, ...(url ? { 'HLX-Live-Ingest': url } : {}) },
    body: method === 'POST' ? JSON.stringify(begin) : undefined,
  })
  expect((await owner.query(channels.list, { projectId })).ingestUrl).toBe(endpoint)
  expect((await request()).status).toBe(409)
  expect((await request(undefined, 'POST')).status).toBe(409)
  expect((await request('rtmps://another.example.com/live')).status).toBe(409)
  expect(await (await request(endpoint)).json()).toBe(true)
  expect(await (await request(endpoint, 'POST')).json()).toBe(true)
  vi.stubEnv('HLX_LIVE_INGEST_URL', 'rtmp://ingest.example.com/live')
  expect((await request()).status).toBe(503)
  await expect(owner.query(channels.list, { projectId })).rejects.toThrow('RTMPS')
})
