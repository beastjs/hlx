import { expect, test } from 'bun:test'
import { publicWatch } from './public-watch'

const id = '1'.repeat(32)
const other = '2'.repeat(32)
const files = { html: 'viewer', javascript: new Blob(['viewer js']), fonts: {} }
const req = (path: string, options?: RequestInit) => new Request('https://watch.example.test' + path, options)

test('a public viewer requires an explicit channel and only serves its routes', async () => {
  expect(() => publicWatch('', files)).toThrow('approved staging playback ID')
  const handler = publicWatch(id, files, async () => { throw new Error('Unexpected fetch') })
  expect(await (await handler(req('/watch/' + id))).text()).toBe('viewer')
  for (const path of ['/', '/api/live', '/watch/' + other, '/api/live/' + other,
    '/live/' + other + '/index.m3u8', '/v3/config/global/get', '/live/' + id + '/nested/index.m3u8',
    '/live/session', '/fonts/constructor']) {
    expect((await handler(req(path))).status).toBe(404)
  }
  expect((await handler(req('/watch/' + id, { method: 'POST' }))).status).toBe(405)
})

test('status is same-origin and media comes only from the private HLS origin without caching', async () => {
  const seen: string[] = []
  const handler = publicWatch(id, files, async (input, options) => {
    seen.push(String(input))
    expect(options?.redirect).toBe('error')
    if (String(input).includes('/api/live/')) return Response.json({
      startedAt: '2026-12-15T04:40:00Z', manifestUrl: 'http://127.0.0.1:8888/hidden', extra: 'not public',
    })
    expect(new Headers(options?.headers).has('Authorization')).toBe(false)
    return new Response('#EXTM3U', { headers: { 'Set-Cookie': 'nope' } })
  })
  const status = await handler(req('/api/live/' + id))
  expect(await status.json()).toEqual({ startedAt: '2026-12-15T04:40:00Z', manifestUrl: '/live/' + id + '/index.m3u8' })
  const media = await handler(req('/live/' + id + '/index.m3u8', { headers: { Authorization: 'must not forward' } }))
  expect(await media.text()).toBe('#EXTM3U')
  expect(media.headers.get('cache-control')).toBe('no-store')
  expect(media.headers.get('set-cookie')).toBeNull()
  const session = '01234567-0123-0123-0123-0123456789ab'
  const segment = await handler(req('/live/' + id + '/video1_seg0.mp4?session=' + session + '&pass=not-forwarded'))
  expect(segment.status).toBe(200)
  expect(seen).toEqual([
    'http://127.0.0.1:3080/api/live/' + id,
    'http://127.0.0.1:8888/live/' + id + '/index.m3u8?cookieCheck=1',
    'http://127.0.0.1:8888/live/' + id + '/video1_seg0.mp4?session=' + session,
  ])
})
