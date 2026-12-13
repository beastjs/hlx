import { expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { receiver } from '../public/examples/hlx-receiver.mjs'

test('the example receiver authenticates raw bytes and deduplicates across restarts', async () => {
  const secret = 'local-only-secret-for-webhook-testing'
  const db = new Database(':memory:')
  const raw = JSON.stringify({ id: 'event-1', type: 'asset.ready', data: { assetId: 'video-1' } }, null, 2)
  const now = Math.floor(Date.now() / 1000)
  function send(body = raw, timestamp = now) {
    const digest = createHmac('sha256', secret).update(timestamp + '.' + raw).digest('hex')
    const request = new Request('https://receiver.invalid/events', {
      method: 'POST', body, headers: { 'HLX-Signature': `t=${timestamp},v1=${digest}` },
    })
    return receiver(secret, db)(request)
  }
  try {
    expect((await send(raw + ' ')).status).toBe(401)
    expect((await send(raw, now - 310)).status).toBe(401)
    expect((await send()).status).toBe(204)
    expect((await send(raw, now + 1)).status).toBe(204)
    expect(db.query('SELECT * FROM events').all()).toEqual([{ id: 'event-1', payload: raw }])
  } finally {
    db.close()
  }
})

test('the uploader never defaults a project key to staging', async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', 'public/examples/hlx-upload.mjs', 'package.json'], {
    env: { HLX_API_KEY: 'fixture' }, stdout: 'ignore', stderr: 'pipe',
  })
  const message = await new Response(child.stderr).text()
  expect(await child.exited).not.toBe(0)
  expect(message).toContain('Set HLX_API_KEY and HLX_MEDIA_ORIGIN')
})

test('uploader keeps parts scoped, advances on 308 and publishes only on request', async () => {
  const origin = 'https://media.invalid'
  const oldKey = process.env.HLX_API_KEY
  const oldOrigin = process.env.HLX_MEDIA_ORIGIN
  const originalFetch = globalThis.fetch
  const ranges: string[] = []
  const published: string[] = []
  const uploadUrl = origin + '/v1/upload-parts/session'
  const file = new Blob([new Uint8Array(8 * 1024 * 1024 + 3)])
  process.env.HLX_API_KEY = 'project-test'
  process.env.HLX_MEDIA_ORIGIN = origin
  globalThis.fetch = (async (input: URL | string, options: RequestInit) => {
    const headers = new Headers(options.headers)
    if (String(input) === uploadUrl) {
      expect(headers.get('Authorization')).toBe('Bearer part-test')
      expect(options.redirect).toBe('manual')
      expect(options.method).toBe('PUT')
      ranges.push(headers.get('Content-Range')!)
      if ((options.body as ArrayBuffer).byteLength === 3) return new Response(null, { status: 201 })
      return new Response(null, { status: 308, headers: { Range: 'bytes=0-8388607' } })
    }
    expect(headers.get('Authorization')).toBe('Bearer project-test')
    switch (String(input)) {
      case origin + '/v1/uploads':
        expect(JSON.parse(String(options.body))).toEqual({ sizeBytes: file.size })
        return Response.json({ assetId: 'video', uploadUrl, uploadToken: 'part-test' }, { status: 201 })
      case origin + '/v1/assets/video':
        return Response.json({ id: 'video', state: 'ready', embedUrl: null })
      case origin + '/v1/assets/video/publish':
        published.push(String(input))
        return Response.json({ id: 'video', state: 'ready', embedUrl: 'https://player.invalid/embed/demo' })
      default:
        throw new Error('Unexpected request')
    }
  }) as typeof fetch
  try {
    const { upload } = await import('../public/examples/hlx-upload.mjs')
    expect((await upload(file)).embedUrl).toBeNull()
    expect(published).toHaveLength(0)
    expect(ranges).toEqual(['bytes 0-8388607/8388611', 'bytes 8388608-8388610/8388611'])
    expect((await upload(file, true)).embedUrl).toBe('https://player.invalid/embed/demo')
    expect(published).toHaveLength(1)
  } finally {
    globalThis.fetch = originalFetch
    if (oldKey === undefined) delete process.env.HLX_API_KEY
    else process.env.HLX_API_KEY = oldKey
    if (oldOrigin === undefined) delete process.env.HLX_MEDIA_ORIGIN
    else process.env.HLX_MEDIA_ORIGIN = oldOrigin
  }
})
