/// <reference types="vite/client" />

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
