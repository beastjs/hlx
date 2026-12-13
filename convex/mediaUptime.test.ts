/// <reference types="vite/client" />

import { createHash } from 'node:crypto'
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { internal } from './_generated/api'
import crons from './crons'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const origin = 'https://hlx-origin-staging.livesnapsnow.com/internal/health'
const media = 'https://hlx-media-staging.phtn458.workers.dev/v1/limits'
const relay = 'https://relay.example.invalid/uptime?stage=1'
const relayToken = 'test-only-relay-token'

beforeEach(() => {
  vi.stubEnv('CONVEX_CLOUD_URL', 'https://wooden-sockeye-108.convex.cloud')
  vi.stubEnv('HLX_STAGING_UPTIME_ALERT_URL', undefined)
  vi.stubEnv('HLX_STAGING_UPTIME_ALERT_TOKEN', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test('the five-minute uptime cron preserves the one-minute alert scan', () => {
  expect(crons.crons).toMatchObject({
    'Verify staging playback, backup and cleanup': { name: 'mediaUptime:checkService', schedule: { type: 'interval', minutes: 5 } },
    'Verify staging upload to ready': { name: 'mediaUptime:checkUpload', schedule: { type: 'hourly', minuteUTC: 37 } },
    'Scan for media alerts': { name: 'mediaAlerts:scan', schedule: { type: 'interval', minutes: 1 } },
    'Verify staging uptime': { name: 'mediaUptime:check', args: [{}], schedule: { type: 'interval', minutes: 5 } },
  })
})

test('a copied staging flag cannot probe or send alerts on another deployment', async () => {
  const t = convexTest(schema, modules)
  vi.stubEnv('CONVEX_CLOUD_URL', 'https://other-123.convex.cloud')
  vi.stubEnv('HLX_STAGING_UPTIME_ENABLED', 'true')
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  expect(await t.action(internal.mediaUptime.check, {})).toBeNull()
  await expect(t.action(internal.mediaUptime.testAlert, {})).rejects.toThrow('disabled')
  expect(send).not.toHaveBeenCalled()
})

test('the probes are disabled unless the staging flag is exactly true', async () => {
  const t = convexTest(schema, modules)
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  for (const flag of [undefined, 'false', 'TRUE']) {
    vi.stubEnv('HLX_STAGING_UPTIME_ENABLED', flag)
    expect(await t.action(internal.mediaUptime.check, {})).toBeNull()
  }
  expect(fetchMock).not.toHaveBeenCalled()
})

test('a transient origin failure retries only that probe and records both statuses', async () => {
  const t = convexTest(schema, modules)
  vi.stubEnv('HLX_STAGING_UPTIME_ENABLED', 'true')
  vi.useFakeTimers()
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const cancel = vi.fn()
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 503 }))
    .mockResolvedValueOnce(Response.json({ error: 'A bearer token is required.' }, { status: 401 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetchMock)

  const checked = expect(t.action(internal.mediaUptime.check, {})).resolves.toBeNull()
  await vi.runAllTimersAsync()
  await checked

  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([origin, media, origin])
  expect(cancel).toHaveBeenCalledOnce()
  for (const [, options] of fetchMock.mock.calls) {
    expect(options).toMatchObject({
      method: 'GET', redirect: 'error', cache: 'no-store', headers: { 'Cache-Control': 'no-cache, no-store' },
      signal: expect.any(AbortSignal),
    })
  }
  expect(log).toHaveBeenCalledWith('HLX staging uptime passed (origin 204, media 401).')
})

test('a persistent media challenge mismatch reports only the fixed probe failure', async () => {
  const t = convexTest(schema, modules)
  vi.stubEnv('HLX_STAGING_UPTIME_ENABLED', 'true')
  vi.useFakeTimers()
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const fetchMock = vi.fn((url: string) => Promise.resolve(url === origin
    ? new Response(null, { status: 204 })
    : Response.json({ error: 'Unexpected upstream body' }, { status: 401 })))
  vi.stubGlobal('fetch', fetchMock)

  const checked = expect(t.action(internal.mediaUptime.check, {})).rejects.toThrow(
    'HLX staging uptime failed (media limits did not return HTTP 401 with the missing bearer token error).',
  )
  await vi.runAllTimersAsync()
  await checked
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([origin, media, media])
  expect(log).toHaveBeenCalledWith('HLX staging origin probe passed (204).')
})

function notificationBackend() {
  vi.stubEnv('HLX_STAGING_UPTIME_ENABLED', 'true')
  vi.stubEnv('HLX_STAGING_UPTIME_ALERT_URL', relay)
  vi.stubEnv('HLX_STAGING_UPTIME_ALERT_TOKEN', relayToken)
  vi.useFakeTimers()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  return convexTest(schema, modules)
}

async function check(t: ReturnType<typeof notificationBackend>, failure?: string) {
  const answer = expect(t.action(internal.mediaUptime.check, {}))
  const checked = failure ? answer.rejects.toThrow(failure) : answer.resolves.toBeNull()
  await vi.runAllTimersAsync()
  await checked
}

test('an outage sends once even when affected probes change and recovery re-arms it', async () => {
  const t = notificationBackend()
  let failing: 'origin' | 'media' | null = 'origin'
  const fetchMock = vi.fn(async (url: string, _options?: RequestInit) => {
    if (url === relay) return Response.json({ messageId: 'test-receipt' })
    if ((url === origin && failing === 'origin') || (url === media && failing === 'media')) return new Response(null, { status: 503 })
    return url === origin ? new Response(null, { status: 204 }) : Response.json({ error: 'A bearer token is required.' }, { status: 401 })
  })
  vi.stubGlobal('fetch', fetchMock)
  const notifications = () => fetchMock.mock.calls.filter(([url]) => url === relay)

  await check(t, 'origin health did not return HTTP 204')
  expect(notifications()).toHaveLength(1)
  const options = notifications()[0]?.[1]
  expect(options).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal),
    headers: { Authorization: `Bearer ${relayToken}`, 'Content-Type': 'application/json' } })
  expect(JSON.parse(String(options?.body))).toEqual({ failed: ['origin'], checkedAt: expect.any(Number), test: false })

  failing = 'media'
  await check(t, 'media limits did not return HTTP 401')
  expect(notifications()).toHaveLength(1)
  failing = null
  await check(t)
  failing = 'media'
  await check(t, 'media limits did not return HTTP 401')
  expect(notifications()).toHaveLength(2)
  expect(JSON.parse(String(notifications()[1]?.[1]?.body))).toEqual({ failed: ['media'], checkedAt: expect.any(Number), test: false })
})

test('an unconfirmed relay response stays retryable and a successful retry suppresses the next send', async () => {
  const t = notificationBackend()
  let sends = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === relay) {
      sends += 1
      return sends === 1 ? Response.json({ unexpected: 'upstream body' }) : Response.json({ messageId: 'retry-receipt' })
    }
    return url === origin ? new Response(null, { status: 503 }) : Response.json({ error: 'A bearer token is required.' }, { status: 401 })
  }))
  await check(t, 'The staging uptime notification relay did not accept the alert.')
  await check(t, 'origin health did not return HTTP 204')
  await check(t, 'origin health did not return HTTP 204')
  expect(sends).toBe(2)
})

test('an alert lease fences concurrent attempts and stale observations', async () => {
  const t = notificationBackend()
  const base = Date.now()
  const observe = internal.mediaUptimeState.observe
  const settle = internal.mediaUptimeState.settle

  expect(await t.mutation(observe, { checkedAt: base, failing: true, attemptId: 'first' })).toBe(true)
  expect(await t.mutation(observe, { checkedAt: base, failing: true, attemptId: 'second' })).toBe(false)
  vi.setSystemTime(base + 31_000)
  expect(await t.mutation(observe, { checkedAt: base + 31_000, failing: true, attemptId: 'reclaimed' })).toBe(true)
  await t.mutation(settle, { attemptId: 'first', messageId: 'stale receipt' })
  const [during] = await t.run(ctx => ctx.db.query('mediaUptimeState').take(1))
  expect(during?.outage).toEqual({ attempt: { id: 'reclaimed', expiresAt: expect.any(Number) } })
  await t.mutation(settle, { attemptId: 'reclaimed', messageId: 'valid receipt' })
  expect(await t.mutation(observe, { checkedAt: base + 32_000, failing: true, attemptId: 'third' })).toBe(false)
  await t.mutation(observe, { checkedAt: base + 33_000, failing: false })
  expect(await t.mutation(observe, { checkedAt: base + 32_000, failing: true, attemptId: 'stale failure' })).toBe(false)
  expect(await t.mutation(observe, { checkedAt: base + 34_000, failing: true, attemptId: 'new outage' })).toBe(true)
})

test('a partial relay configuration fails visibly after checking both probe endpoints', async () => {
  const t = notificationBackend()
  vi.stubEnv('HLX_STAGING_UPTIME_ALERT_TOKEN', undefined)
  const fetchMock = vi.fn(async (url: string) => url === origin
    ? new Response(null, { status: 204 })
    : Response.json({ error: 'A bearer token is required.' }, { status: 401 }))
  vi.stubGlobal('fetch', fetchMock)
  await check(t, 'Configure both staging uptime notification settings.')
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([origin, media])
})

test('the test action uses the real relay path without creating outage state', async () => {
  const t = notificationBackend()
  const fetchMock = vi.fn(async (_url: string, _options?: RequestInit) => Response.json({ messageId: 'test-receipt' }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('HLX_STAGING_UPTIME_ENABLED', 'false')
  await expect(t.action(internal.mediaUptime.testAlert, {})).rejects.toThrow('Staging uptime checks are disabled.')
  expect(fetchMock).not.toHaveBeenCalled()
  vi.stubEnv('HLX_STAGING_UPTIME_ENABLED', 'true')
  expect(await t.action(internal.mediaUptime.testAlert, {})).toEqual({ messageId: 'test-receipt' })
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([relay])
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ failed: ['origin'], checkedAt: expect.any(Number), test: true })
  expect(await t.run(ctx => ctx.db.query('mediaUptimeState').take(1))).toEqual([])
})

const stagingOrigin = new URL(media).origin
const playbackId = crypto.randomUUID()

test('service probes need explicit opt-in and the correct non-production deployment', async () => {
  const t = notificationBackend()
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const [flag, cloud, environment] of [
    ['false', 'wooden-sockeye-108', 'staging'],
    ['true', 'other-123', 'staging'],
    ['true', 'wooden-sockeye-108', 'production'],
  ]) {
    vi.stubEnv('HLX_STAGING_MONITORING_ENABLED', flag)
    vi.stubEnv('CONVEX_CLOUD_URL', 'https://' + cloud + '.convex.cloud')
    vi.stubEnv('HLX_ENVIRONMENT', environment)
    await t.action(internal.mediaUptime.checkService, {})
    await t.action(internal.mediaUptime.checkUpload, {})
  }
  expect(send).not.toHaveBeenCalled()
  expect(await t.run(ctx => ctx.db.query('mediaUptimeState').collect())).toEqual([])
})

test('playback, stale backup and failed cleanup notify independently and re-arm after recovery', async () => {
  const t = notificationBackend()
  vi.stubEnv('HLX_STAGING_MONITORING_ENABLED', 'true')
  vi.stubEnv('HLX_STAGING_PLAYBACK_ID', playbackId)
  const base = stagingOrigin + '/media/public/' + playbackId + '/'
  const box = (name: string) => '\x00\x00\x00\x09' + name + 'x'
  const notifications: string[] = []
  let stale = true
  let broken = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === relay) {
      notifications.push(...JSON.parse(String(init.body)).failed)
      return Response.json({ messageId: 'accepted' })
    }
    if (url === 'https://relay.example.invalid/backup' && new Headers(init.headers).get('Authorization') === 'Bearer ' + relayToken) {
      return new Response(null, { status: stale ? 503 : 204 })
    }
    if (url === stagingOrigin + '/v1/playbacks/' + playbackId) return Response.json({ manifestUrl: base + 'master.m3u8' })
    if (url === base + 'master.m3u8') return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nv0/index.m3u8')
    if (url === base + 'v0/index.m3u8') return new Response('#EXTM3U\n#EXT-X-MAP:URI="init_0.mp4"\n#EXTINF:2,\nsegment-00000.m4s\n#EXT-X-ENDLIST')
    if (url === base + 'v0/init_0.mp4') return new Response(box('ftyp') + box('moov'))
    if (url === base + 'v0/segment-00000.m4s') return new Response((box('moof') + box('mdat')).slice(0, broken ? -1 : undefined))
    throw new Error('Unexpected probe target')
  })
  const run = () => t.action(internal.mediaUptime.checkService, {})
  await expect(run()).rejects.toThrow('failed: backup')
  broken = true
  const alert = await t.run(async ({ db }) => {
    const projectId = await db.insert('projects', { name: 'Example' })
    return await db.insert('mediaAlerts', { projectId, kind: 'failed_cleanup', sourceId: 'job', assetId: 'video',
      attempts: 8, detectedAt: Date.now(), status: null, eventType: null, resolvedAt: null })
  })
  await expect(run()).rejects.toThrow('failed: playback, backup, cleanup')
  await expect(run()).rejects.toThrow('failed: playback, backup, cleanup')
  expect(notifications.sort()).toEqual(['backup', 'cleanup', 'playback'])
  await t.run(ctx => ctx.db.patch('mediaAlerts', alert, { resolvedAt: Date.now() }))
  broken = stale = false
  await expect(run()).resolves.toBeNull()
  stale = true
  await expect(run()).rejects.toThrow('failed: backup')
  expect(notifications).toEqual(['backup', 'cleanup', 'playback', 'backup'])
})

async function uploadMonitor() {
  const t = notificationBackend()
  vi.setSystemTime(Date.parse('2026-12-13T00:37:00Z'))
  const key = 'hlx_' + 'a'.repeat(43)
  const tokenHash = createHash('sha256').update(key).digest('hex')
  const projectId = await t.run(async ({ db }) => {
    const projectId = await db.insert('projects', { name: 'HLX Staging Monitor' })
    await db.insert('mediaApiKeys', { projectId, keyId: 'monitor', tokenHash })
    return projectId
  })
  vi.stubEnv('HLX_STAGING_MONITORING_ENABLED', 'true')
  vi.stubEnv('HLX_STAGING_UPLOAD_PROJECT_ID', projectId)
  vi.stubEnv('HLX_STAGING_UPLOAD_API_KEY', key)
  vi.stubEnv('HLX_STAGING_UPLOAD_MP4', btoa('0000ftypfixture'))
  return { t, key, projectId, tokenHash }
}

test('the upload reservation excludes other projects, unknown credentials, webhooks and active assets', async () => {
  const { t, projectId, tokenHash } = await uploadMonitor()
  const claim = (hash = tokenHash) => t.mutation(internal.mediaUptimeState.claimUpload, { projectId, tokenHash: hash })
  expect(await claim('wrong')).toBe('unsafe')
  await t.run(ctx => ctx.db.patch('projects', projectId, { name: 'Customer' }))
  expect(await claim()).toBe('unsafe')
  const hook = await t.run(async ({ db }) => {
    await db.patch('projects', projectId, { name: 'HLX Staging Monitor' })
    return db.insert('mediaWebhookEndpoints', { projectId, url: 'https://example.invalid', secret: 'fake' })
  })
  expect(await claim()).toBe('unsafe')
  await t.run(async ({ db }) => {
    await db.delete('mediaWebhookEndpoints', hook)
    await db.insert('mediaAssets', { projectId, assetId: 'existing', state: 'ready', createdAt: 0, deletedAt: null })
  })
  expect(await claim()).toBe('unsafe')
})

test('a timed-out upload is retired once, then the next hourly private upload recovers', async () => {
  const { t, key, projectId } = await uploadMonitor()
  const uploadId = crypto.randomUUID()
  const assetId = crypto.randomUUID()
  const uploadUrl = stagingOrigin + '/v1/upload-parts/' + uploadId
  const api = (path: string) => stagingOrigin + '/v1/' + path + '?projectId=' + projectId
  const calls: string[] = []
  let deleted = false
  let ready = false
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const token = new Headers(init.headers).get('Authorization')
    if (url === relay) {
      calls.push(...JSON.parse(String(init.body)).failed)
      return Response.json({ messageId: 'accepted' })
    }
    if (url === uploadUrl && token === 'Bearer session' && init.method === 'PUT') {
      calls.push('put')
      return new Response(null, { status: 201 })
    }
    if (token !== 'Bearer ' + key) throw new Error()
    if (url === api('uploads') && init.method === 'POST') {
      deleted = false
      calls.push('create')
      return Response.json({ assetId, uploadId, uploadUrl, uploadToken: 'session' }, { status: 201 })
    }
    if (url !== api('assets/' + assetId)) throw new Error()
    if (init.method === 'DELETE') {
      deleted = true
      calls.push('delete')
      return new Response(null, { status: 204 })
    }
    if (deleted) {
      calls.push('verify')
      return new Response(null, { status: 404 })
    }
    return Response.json({ id: assetId, state: ready ? 'ready' : 'processing', playbackId: null })
  })
  const run = () => t.action(internal.mediaUptime.checkUpload, {})
  const started = Date.now()
  const timeout = expect(run()).rejects.toThrow('HLX staging upload check failed.')
  await vi.runAllTimersAsync()
  await timeout
  expect(Date.now() - started).toBe(120_000)
  await run()
  expect(calls).toEqual(['create', 'put', 'delete', 'verify', 'upload'])
  ready = true
  vi.setSystemTime(Date.now() + 3_600_000)
  await run()
  expect(calls.slice(5)).toEqual(['create', 'put', 'delete', 'verify'])
  expect((await t.run(ctx => ctx.db.query('mediaUptimeState').unique()))?.outage).toBeUndefined()
})
