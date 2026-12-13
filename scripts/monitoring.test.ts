import { afterEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import backup from '../infra/staging-convex-backup'
import relay from '../infra/staging-uptime-notify'
import mediaWorker from '../infra/media-tunnel-worker'
import { production, staging } from '../media/deployment'
import { edgeOriginHeader } from '../media/edge-headers'
import { probePlayback, probeUpload } from '../media/staging-probes'

afterEach(() => {
  mock.restore()
  setSystemTime()
})

test('the staging Worker overwrites a supplied production marker before forwarding', async () => {
  const send = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }))
  const request = new Request(staging.media + '/v1/limits', { headers: { [edgeOriginHeader]: production.media } })
  const response = await mediaWorker.fetch(request, {
    HLX_MEDIA_UPSTREAM: staging.upstream, HLX_DASHBOARD_ORIGIN: staging.app,
  }, {} as never)
  expect(response.status).toBe(401)
  const forwarded = send.mock.calls[0]![0] as Request
  expect(forwarded.url).toBe(staging.upstream + '/v1/limits')
  expect(forwarded.headers.get(edgeOriginHeader)).toBe(staging.media)
})

const now = Date.parse('2026-12-13T03:30:00+08:00')
const archive = (time: number) => ({
  size: 350, customMetadata: { snapshot: String(BigInt(time) * 1_000_000n), sourceBytes: '100' },
})

test('backup freshness uses the original snapshot timestamp and Manila day across midnight', async () => {
  setSystemTime(now)
  const today = 'convex/staging/2026-12-13.zip.age'
  const yesterday = 'convex/staging/2026-12-12.zip.age'
  const objects = new Map<string, ReturnType<typeof archive>>()
  const head = mock(async (key: string) => objects.get(key) ?? null)
  const check = () => backup.fetch(new Request('https://backup.internal/freshness'), { BACKUPS: { head } } as never)
  expect((await check()).status).toBe(503)
  expect(head.mock.calls).toEqual([[today], [yesterday]])
  objects.set(yesterday, archive(now - 24.25 * 3_600_000))
  expect((await check()).status).toBe(204)
  setSystemTime(now + 1)
  expect((await check()).status).toBe(503)
  for (const bad of [archive(now + 60_000), archive(now - 86_400_000), { ...archive(now), size: 0 },
    { size: 300, customMetadata: { snapshot: 'broken', sourceBytes: '22' } }]) {
    objects.set(today, bad)
    expect((await check()).status).toBe(503)
  }
  objects.set(today, archive(now))
  expect((await check()).status).toBe(204)
  head.mockRejectedValueOnce(new Error('private storage diagnostic'))
  const failed = await check()
  expect(failed.status).toBe(503)
  expect(await failed.text()).toBe('')
})

function notificationRelay() {
  const send = mock(async (_email: { text: string }) => ({ messageId: 'accepted' }))
  const status = mock(async (_url: string) => new Response(null, { status: 204 }))
  const token = 'test-relay-secret'
  const env = {
    EMAIL: { send }, BACKUP_STATUS: { fetch: status },
    HLX_STAGING_UPTIME_ALERT_TOKEN: token, HLX_STAGING_UPTIME_ALERT_TO: 'operator@example.invalid',
  }
  const call = (path: string, method: string, body?: string, auth = token) =>
    relay.fetch(new Request('https://relay.invalid/' + path, {
      method, body, headers: { Authorization: 'Bearer ' + auth },
    }), env as never)
  return { send, status, call, token }
}

test('only an authenticated GET can request backup status and it forwards no credentials or data', async () => {
  const { send, status, call } = notificationRelay()
  expect((await call('backup', 'GET', undefined, 'wrong')).status).toBe(401)
  expect((await call('backup', 'POST')).status).toBe(405)
  expect(status).not.toHaveBeenCalled()
  const response = await call('backup?private=1', 'GET')
  expect(response.status).toBe(204)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(status.mock.calls).toEqual([['https://backup.internal/freshness']])
  status.mockResolvedValueOnce(new Response('private diagnostics'))
  const failed = await call('backup', 'GET')
  expect(failed.status).toBe(503)
  expect(await failed.text()).toBe('')
  expect(send).not.toHaveBeenCalled()
})

test('the relay sends fixed operator instructions for known signals only', async () => {
  const { send, call, token } = notificationRelay()
  const post = (failed: string[]) => call('uptime', 'POST', JSON.stringify({ failed, checkedAt: now, test: false }))
  for (const invalid of [['__proto__'], ['upload', 'upload'], ['unknown']]) expect((await post(invalid)).status).toBe(400)
  expect(send).not.toHaveBeenCalled()
  expect((await post(['playback', 'upload', 'cleanup', 'backup'])).status).toBe(202)
  const email = send.mock.calls[0]![0]
  expect(email).toMatchObject({ to: 'operator@example.invalid' })
  for (const phrase of ['Published playback', 'Private upload', 'Cleanup failed', 'Backup freshness', 'staging operator']) {
    expect(email.text).toContain(phrase)
  }
  expect(email.text).not.toContain(token)
})

test('a malformed playback or upload URL cannot redirect the monitor or its credentials', async () => {
  const id = crypto.randomUUID()
  const send = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
  send.mockResolvedValueOnce(Response.json({ manifestUrl: 'https://elsewhere.invalid/master.m3u8' }))
  await expect(probePlayback(id)).rejects.toThrow('Unexpected manifest URL')
  send.mockResolvedValueOnce(Response.json({ assetId: id, uploadId: crypto.randomUUID(), uploadToken: 'private',
    uploadUrl: 'https://elsewhere.invalid/upload' }, { status: 201 }))
  send.mockResolvedValueOnce(new Response(null, { status: 204 }))
  send.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(probeUpload('fixture', 'fake', new Uint8Array([1]))).rejects.toThrow('Invalid monitoring upload')
  expect(send.mock.calls.map(([url, init]) => [url, init?.method, init?.redirect])).toEqual([
    [staging.media + '/v1/playbacks/' + id, undefined, 'error'],
    [staging.media + '/v1/uploads?projectId=fixture', 'POST', 'error'],
    [staging.media + '/v1/assets/' + id + '?projectId=fixture', 'DELETE', 'error'],
    [staging.media + '/v1/assets/' + id + '?projectId=fixture', 'GET', 'error'],
  ])
})
