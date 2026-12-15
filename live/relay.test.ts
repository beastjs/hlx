import { hlsDiagnostic } from './relay'
import { expect, test } from 'bun:test'
import { configuration, manifest, viewer } from './relay'

test('the local relay binds only loopback and has a bounded, in-memory HLS window', () => {
  const settings = configuration('test-key', 'internal-key')
  expect(settings).toMatchObject({
    rtmpAddress: '127.0.0.1:1935', apiAddress: '127.0.0.1:9997',
    hlsAddress: new URL(manifest).host, hlsAllowOrigins: [viewer],
    rtsp: false, webrtc: false, srt: false, moq: false,
    hlsVariant: 'fmp4', hlsSegmentCount: 7, hlsAlwaysRemux: true,
  })
  expect(settings).not.toHaveProperty('hlsDirectory')
})

test('only the encoder can publish, with separate control and anonymous viewer permissions', () => {
  const settings = configuration('test-key', 'internal-key')
  expect(settings.paths).toEqual({ 'live/main': { source: 'publisher', overridePublisher: false } })
  expect(settings.authInternalUsers).toEqual([
    { user: 'encoder', pass: 'test-key', permissions: [{ action: 'publish', path: 'live/main' }] },
    { user: 'any', permissions: [{ action: 'read', path: 'live/main' }] },
    { user: 'operator', pass: 'internal-key', permissions: [{ action: 'api' }] },
  ])
})

test('RTMPS accepts only a server URL without stream credentials and explicit listener settings', async () => {
  const { ingestUrl } = await import('./ingest')
  const { secureIngest } = await import('./tls')
  const url = 'rtmps://ingest.example.com:443/live'
  expect(ingestUrl(undefined)).toBeNull()
  expect(ingestUrl(url)).toBe(url)
  for (const value of ['', url.replace('rtmps', 'rtmp'), url + '?pass=key', url + '/channel',
    url.replace('ingest', 'secret@ingest'), url.replace('443', '65536'), 'rtmps://x..com/live', 'rtmps://127.0.0.1/live']) {
    expect(() => ingestUrl(value)).toThrow()
  }
  const values = { HLX_LIVE_INGEST_URL: url, HLX_LIVE_TLS_KEY: '/key', HLX_LIVE_TLS_CERT: '/cert' }
  expect(() => secureIngest(values)).toThrow('HLX_LIVE_RTMPS_BIND')
  for (const address of ['localhost:8443', '0.0.0.0:0', '127.0.0.1:8443:1234', ':443', '0.0.0.0:70000']) {
    expect(() => secureIngest({ ...values, HLX_LIVE_RTMPS_BIND: address })).toThrow('IPv4')
  }
})

test('temporary diagnostics retain HLS causes without leaking stream keys or ids', () => {
  const token = 'hlx_live_' + 'a'.repeat(64)
  const id = 'b'.repeat(32)
  expect(hlsDiagnostic('2026/12/15 07:35:00 ERR [RTMP] pass=' + token)).toBeUndefined()
  expect(hlsDiagnostic('2026/12/15 07:35:00 INF [HLS] session opened')).toBeUndefined()
  const message = hlsDiagnostic('2026/12/15 07:35:00 ERR [HLS] [muxer live/' + id +
    '] muxer instance crashed: invalid DTS https://example.test/live?pass=' + token)
  expect(message).toContain('muxer instance crashed: invalid DTS')
  expect(message).not.toContain(id)
  expect(message).not.toContain(token)
})
