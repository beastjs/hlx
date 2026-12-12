/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, expect, test, vi } from 'vitest'
import { internal } from './_generated/api'
import crons from './crons'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const origin = 'https://hlx-origin-staging.livesnapsnow.com/internal/health'
const media = 'https://hlx-media-staging.phtn458.workers.dev/v1/limits'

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
