import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { projectAuth, projectBackend, type Authorize } from './project'

const playbackId = 'a'.repeat(32)
const encoder = { action: 'publish', user: 'encoder', protocol: 'rtmp', password: 'hlx_live_' + 'b'.repeat(64),
  id: crypto.randomUUID(), path: 'live/' + playbackId }

async function request(url: string, body: object) {
  const result = await fetch(url, { method: 'POST', body: JSON.stringify(body) })
  return result.status
}

test('project mode rejects unconfigured or unsafe backend targets', () => {
  for (const site of ['', 'http://remote.invalid', 'https://example.convex.site/other', 'https://user@example.convex.site']) {
    expect(() => projectBackend(site, 'a'.repeat(64))).toThrow()
  }
  expect(() => projectBackend('https://test.convex.site', 'short')).toThrow()
})

test('the callback isolates control, viewer and publishing permissions and never forwards the raw password', async () => {
  const requests: Parameters<Authorize>[0][] = []
  const auth = projectAuth('control', async () => new Response(), async input => {
    requests.push(input)
    return false
  }, () => {})
  try {
    expect(await request(auth.url, { action: 'api', user: 'operator', password: 'control' })).toBe(204)
    expect(await request(auth.url, { ...encoder, action: 'api' })).toBe(403)
    expect(await request(auth.url, { action: 'read', protocol: 'hls', path: encoder.path })).toBe(204)
    for (const invalid of [{ protocol: 'hls' }, { user: 'operator' }, { password: 'other' },
      { path: 'live/main' }, { id: '../invalid' }, { action: 'read' }]) {
      expect(await request(auth.url, { ...encoder, ...invalid })).toBe(403)
    }
    expect(requests).toHaveLength(0)
    expect(await request(auth.url, encoder)).toBe(403)
    expect(requests).toEqual([{ playbackId, connectionId: encoder.id, operation: {
      kind: 'begin', keyHash: createHash('sha256').update(encoder.password).digest('hex'),
    } }])
  } finally { await auth.close() }
})

test.each([false, true])('revocation disconnects the matching publishers without viewer traffic (secure %s)', async secure => {
  const second = crypto.randomUUID()
  const kicked: string[] = []
  const ended: string[] = []
  let stopped = false
  const auth = projectAuth('control', async (path, method) => {
    if (method === 'POST') kicked.push(path)
    return new Response(null, { status: 200 })
  }, async ({ connectionId, operation }) => {
    if (operation.kind === 'end') ended.push(connectionId)
    if (operation.kind === 'renew' && connectionId === second) throw new Error('Service unavailable')
    return operation.kind === 'begin'
  }, () => { stopped = true }, secure)
  try {
    expect(await request(auth.url, encoder)).toBe(204)
    expect(await request(auth.url, { ...encoder, id: second, path: 'live/' + 'c'.repeat(32) })).toBe(204)
    for (let i = 0; i < 40 && ended.length < 2; i++) await Bun.sleep(100)
    expect(kicked.sort()).toEqual([encoder.id, second].map(id => (secure ? '/rtmps' : '/rtmp') + '/conns/kick/' + id).sort())
    expect(ended.sort()).toEqual([encoder.id, second].sort())
    expect(stopped).toBe(false)
  } finally { await auth.close() }
})
