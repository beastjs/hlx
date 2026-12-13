import { expect, setSystemTime, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transcode } from '../spike/transcode'
import { createHmac } from 'node:crypto'
import { createDashboardIdentity } from './identity'
import { deliverConvexWebhook } from './container'
import { processCleanup } from './worker'
import { createConvexJobs, createConvexStore, type MediaRpc } from './convex-store'
import { createMediaRoutes } from './api'
import { createPlayback } from './playback'
import { createProjectCapacity, type UploadQuotaDecision } from './quota'
import { createR2Ingest } from './r2-ingest'

test('Firebase Admin rejects the wrong project before querying Convex', async () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const header = encode({ alg: 'RS256', kid: 'fixture', typ: 'JWT' })
  const payload = encode({ aud: 'wrong-project', iss: 'https://securetoken.google.com/wrong-project', sub: 'user',
    iat: now, exp: now + 3600, auth_time: now })
  const identify = createDashboardIdentity('test-hlx-project', 'http://127.0.0.1:1')
  expect(await identify(`${header}.${payload}.c2ln`, 'fixture')).toEqual({ kind: 'invalidToken' })
})

test('signs the exact webhook body and retries a transient response', async () => {
  const secret = 'local-fixture-signing-secret-with-32-bytes'
  const body = '{"id":"fixture-event","type":"asset.ready"}'
  const results: object[] = []
  let attempt = 0
  const rpc = (async (operation: string, args: object) => {
    if (operation === 'claimWebhook') {
      attempt++
      return attempt < 3 ? { eventId: 'fixture-event', attempt, body, secret, url: 'https://fixture.invalid' } : null
    }
    if (operation === 'finishWebhook') results.push(args)
    return null
  }) as MediaRpc

  const deliver = (async (url, options) => {
    expect(url).toBe('https://fixture.invalid')
    expect(options?.body).toBe(body)
    const value = new Headers(options?.headers).get('HLX-Signature')!
    const [timestamp, signature] = value.split(',')
    expect(signature).toBe(`v1=${createHmac('sha256', secret).update(`${timestamp.slice(2)}.${body}`).digest('hex')}`)
    return new Response(null, { status: attempt === 1 ? 503 : 204 })
  }) as typeof fetch

  expect(await deliverConvexWebhook(rpc, deliver)).toBe(true)
  expect(await deliverConvexWebhook(rpc, deliver)).toBe(true)
  expect(await deliverConvexWebhook(rpc, deliver)).toBe(false)
  expect(results).toEqual([
    { eventId: 'fixture-event', attempt: 1, status: 503, outcome: 'retry' },
    { eventId: 'fixture-event', attempt: 2, status: 204, outcome: 'delivered' },
  ])
})

test('capacity reads all project object pages again when a reservation revision changes', async () => {
  const pages: [string, string | undefined][] = []
  let revision = 0
  const rpc = (async (operation: string, args: { projectId: string }) => {
    expect(operation).toBe('quotaSnapshot')
    expect(args.projectId).toBe('project-a')
    return { revision: revision++, reservedBytes: 5, usedUploads: 2, uploadLimit: 20, storageLimitBytes: 100 }
  }) as MediaRpc
  const capacity = createProjectCapacity(rpc, {
    async list(bucket, prefix, cursor) {
      expect(prefix).toBe('projects/project-a/')
      pages.push([bucket, cursor])
      const more = bucket === 'output' && !cursor
      return { keys: [], bytes: 10, nextPageToken: more ? 'next' : undefined }
    },
  }, ['source', 'output', 'output'])
  const result = await capacity.reserve('project-a', async reading => {
    expect(reading.storedBytes).toBe(30)
    return { kind: reading.revision === 0 ? 'stale' : 'accepted' }
  })
  expect(result.kind).toBe('accepted')
  expect(pages).toEqual([
    ['source', undefined], ['output', undefined], ['output', 'next'],
    ['source', undefined], ['output', undefined], ['output', 'next'],
  ])
  expect(await capacity.usage('project-a')).toMatchObject({
    uploadLimit: 20, usedUploads: 2, storageLimitBytes: 100, storageUsedBytes: 35,
  })
})

const origin = 'https://dashboard.invalid'
const mediaOrigin = 'https://media.invalid'

function testRoutes(rpc: MediaRpc) {
  const writes: string[] = []
  const store = createConvexStore(rpc, origin)
  const storage = {
    list: async () => ({ keys: [], bytes: 40, nextPageToken: undefined }),
    createMultipart: async () => { writes.push('begin'); return 'multipart' },
    abortMultipart: async () => { writes.push('abort') },
    uploadPart: async () => 'etag', completeMultipart: async () => undefined,
    read: async () => null, head: async () => null, delete: async () => undefined,
  }
  const capacity = createProjectCapacity(rpc, storage, ['source', 'output'])
  const ingest = createR2Ingest(store, storage, 'source', mediaOrigin, capacity)
  const playback = createPlayback(store, storage, { bucket: 'output', mediaOrigin, secret: 'local-only-playback-secret-32-bytes' })
  const routes = createMediaRoutes(store, async token => ({ kind: 'member', projectId: 'project-a', role: token === 'owner' ? 'owner' : 'member' }),
    origin, ingest, playback, async () => ({}), capacity.usage, mediaOrigin)
  return { routes, writes }
}

test('misrouted uploads are rejected before any credential lookup or storage write', async () => {
  const calls: string[] = []
  const { routes, writes } = testRoutes((async (op: string) => { calls.push(op) }) as MediaRpc)
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, routes })
  try {
    const response = await fetch(new URL('/v1/uploads', server.url), {
      method: 'POST', headers: { 'HLX-Media-Origin': 'https://another.invalid', Authorization: 'Bearer hlx_fixture' },
      body: JSON.stringify({ sizeBytes: 100 }),
    })
    expect(response.status).toBe(403)
    expect(calls).toEqual([])
    expect(writes).toEqual([])
  } finally {
    await server.stop(true)
  }
})

test('only dashboard owners can issue or revoke keys and the store receives only the token hash', async () => {
  const calls: object[] = []
  const { routes } = testRoutes((async (op: string, args: object) => {
    if (op === 'resolveKey') return 'project-a'
    calls.push({ op, args })
    return true
  }) as MediaRpc)
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, routes })
  try {
    const send = (token: string, id?: string, project = 'project-a') =>
      fetch(new URL(`/v1/api-keys${id ? '/' + id : ''}?projectId=${project}`, server.url), {
        method: id ? 'DELETE' : 'POST', headers: { Authorization: `Bearer ${token}` },
      })
    for (const id of [undefined, crypto.randomUUID()]) {
      expect((await send('member', id)).status).toBe(403)
      expect((await send('hlx_developer', id)).status).toBe(403)
      expect((await send('owner', id, 'project-b')).status).toBe(403)
    }
    expect(calls).toHaveLength(0)
    const created = await send('owner')
    expect(created.status).toBe(201)
    expect(created.headers.get('Cache-Control')).toBe('no-store')
    const { id, token } = await created.json()
    expect(token).toMatch(/^hlx_[a-zA-Z0-9_-]{43}$/)
    expect((await send('owner', id)).status).toBe(204)
    expect(calls).toEqual([
      { op: 'issueKey', args: { projectId: 'project-a', keyId: id, tokenHash: new Bun.CryptoHasher('sha256').update(token).digest('hex') } },
      { op: 'revokeKey', args: { projectId: 'project-a', keyId: id } },
    ])
  } finally {
    await server.stop(true)
  }
})

test('unpublish accepts members and keys, scopes access, and returns a private asset', async () => {
  const assetId = crypto.randomUUID()
  const requests: object[] = []
  let outcome = 'unpublished'
  const { routes } = testRoutes((async (operation: string, args: object) => {
    if (operation === 'resolveKey') return 'project-a'
    if (operation !== 'unpublishAsset') throw new Error(operation)
    requests.push(args)
    return { kind: outcome, asset: { id: assetId, createdAt: new Date().toISOString(), state: 'ready', playbackId: null, failureReason: null } }
  }) as MediaRpc)
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, routes })
  try {
    const post = (token: string, query = '') => fetch(new URL(`/v1/assets/${assetId}/unpublish${query}`, server.url), {
      method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}` },
    })
    expect((await post('')).status).toBe(401)
    expect((await post('hlx_key', '?projectId=other')).status).toBe(403)
    expect(requests).toHaveLength(0)
    const member = await post('firebase-token', '?projectId=project-a')
    expect(member.status).toBe(200)
    expect(member.headers.get('Access-Control-Allow-Origin')).toBe(origin)
    expect(member.headers.get('Cache-Control')).toBe('no-store')
    expect(await member.json()).toMatchObject({ id: assetId, state: 'ready', playbackId: null, embedUrl: null })
    expect((await post('hlx_key')).status).toBe(200)
    expect(requests).toEqual(Array(2).fill({ projectId: 'project-a', assetId }))
    outcome = 'missing'
    expect((await post('hlx_key')).status).toBe(404)
    outcome = 'notReady'
    expect((await post('hlx_key')).status).toBe(409)
  } finally {
    await server.stop(true)
  }
})

test('dashboard and developer upload quota failures map to HTTP responses and abort the multipart', async () => {
  let decision: UploadQuotaDecision = { kind: 'upload_limit', resetAt: Date.now() + 70_000 }
  const { routes, writes } = testRoutes((async (operation: string) => {
    if (operation === 'quotaSnapshot') return { revision: 0, reservedBytes: 0, usedUploads: 1, uploadLimit: 1, storageLimitBytes: 100 }
    if (operation === 'resolveKey') return 'project-a'
    if (operation === 'createUpload') return decision
    throw new Error(`Unexpected operation ${operation}`)
  }) as MediaRpc)
  function post(token: string) {
    return routes['/v1/uploads'].POST(new Request(mediaOrigin + '/v1/uploads?projectId=project-a', {
      method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sizeBytes: 25 }),
    }))
  }
  const rateLimited = await post('firebase-token')
  expect(rateLimited.status).toBe(429)
  expect(Number(rateLimited.headers.get('Retry-After'))).toBeGreaterThan(0)
  expect(rateLimited.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After')
  decision = { kind: 'storage_limit' }
  const full = await post('hlx_developer-token')
  expect(full.status).toBe(409)
  expect((await full.json()).error).toContain('storage limit')
  expect(writes).toEqual(['begin', 'abort', 'begin', 'abort'])
})

test('issued private playback URLs work only until the 35-minute grant expires', async () => {
  const store = createConvexStore((async (op: string) => {
    if (op !== 'privateOutput') throw new Error(op)
    return { prefix: 'output/', projectId: 'project-a' }
  }) as MediaRpc, origin)
  const playback = createPlayback(store, { read: async () => new Response('media') },
    { bucket: 'output', mediaOrigin, secret: 'local-only-playback-secret-32-bytes' })
  const start = Date.UTC(2026, 11, 12)
  const expiry = start + 35 * 60 * 1000
  try {
    setSystemTime(start)
    const grant = await playback.privateGrant('project-a', crypto.randomUUID())
    expect(grant?.expiresAt).toBe(new Date(expiry).toISOString())
    for (const url of [grant!.manifestUrl, grant!.posterUrl]) {
      setSystemTime(expiry - 1)
      const response = await playback.media(new Request(url))
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      setSystemTime(expiry)
      expect((await playback.media(new Request(url))).status).toBe(403)
    }
  } finally {
    setSystemTime()
  }
})

test('a signed replay after exhaustion keeps the event identity and permits receiver deduplication', async () => {
  const eventId = crypto.randomUUID()
  const secret = 'webhook-receiver-test-secret-32-bytes'
  const body = JSON.stringify({ id: eventId, type: 'asset.ready', data: { assetId: crypto.randomUUID() } })
  const receipt = 'replay:6:' + eventId
  const results: object[] = []
  const processed = new Set<string>()
  const timestamps: number[] = []
  let effects = 0
  const rpc = (async (operation: string, args: object) => {
    if (operation === 'claimWebhook') {
      const replay = results.length === 6
      return { eventId: replay ? receipt : eventId, attempt: replay ? 1 : results.length + 1,
        url: 'https://receiver.invalid', secret, body }
    }
    if (operation === 'finishWebhook') results.push(args)
    return null
  }) as MediaRpc
  const receiver = (async (_url, options) => {
    const signature = new Headers(options?.headers).get('HLX-Signature') ?? ''
    const timestamp = Math.floor(Date.now() / 1000)
    const expected = createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex')
    if (signature !== 't=' + timestamp + ',v1=' + expected || options?.body !== body) return new Response(null, { status: 401 })
    timestamps.push(timestamp)
    const { id } = JSON.parse(options.body)
    if (!processed.has(id)) {
      processed.add(id)
      effects++
    }
    return new Response(null, { status: results.length < 6 ? 503 : 204 })
  }) as typeof fetch
  try {
    for (let i = 0; i < 7; i++) {
      setSystemTime(Date.UTC(2026, 11, 12, 0, i))
      await deliverConvexWebhook(rpc, receiver)
    }
  } finally {
    setSystemTime()
  }
  expect(new Set(timestamps).size).toBe(7)
  expect(effects).toBe(1)
  expect(results.slice(0, 5)).toEqual(Array.from({ length: 5 }, (_, i) => ({ eventId, attempt: i + 1, status: 503, outcome: 'retry' })))
  expect(results.slice(-2)).toEqual([
    { eventId, attempt: 6, status: 503, outcome: 'failed' },
    { eventId: receipt, attempt: 1, status: 204, outcome: 'delivered' },
  ])
})

test('cleanup aborts unfinished multipart uploads and only reports success after all objects are removed', async () => {
  const calls: string[] = []
  const jobs = createConvexJobs((async (op: string, args: { success: boolean }) => {
    if (op === 'finishCleanup') calls.push('finish ' + args.success)
    return true
  }) as MediaRpc)
  const job = { projectId: 'a', assetId: 'abandoned', id: 'cleanup', attempt: 1,
    bucket: 'input', objectKey: 'upload/source.mp4', multipartId: 'transfer', generation: null }
  let unavailable = true
  const storage = {
    async abortMultipart(bucket: string, key: string, id: string) {
      calls.push(['abort', bucket, key, id].join(' '))
      if (unavailable) throw new Error('Storage unavailable')
    },
    async delete(bucket: string, key: string) { calls.push('delete ' + bucket + '/' + key) },
    async list(_bucket: string, prefix: string) {
      return { keys: [prefix + 'poster.jpg', 'another-project/poster.jpg'], bytes: 42, nextPageToken: undefined }
    },
  }
  await processCleanup(jobs, job, storage, 'output')
  expect(calls).toEqual(['abort input upload/source.mp4 transfer', 'finish false'])
  unavailable = false
  await processCleanup(jobs, { ...job, attempt: 2 }, storage, 'output')
  expect(calls.slice(2)).toEqual([
    'abort input upload/source.mp4 transfer',
    'delete input/upload/source.mp4',
    'delete output/projects/a/assets/abandoned/attempts/poster.jpg',
    'finish true',
  ])
})

test.skipIf(!Bun.which('ffmpeg') || !Bun.which('ffprobe'))('single-rendition HLS references a numbered, playable init file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hlx-rendition-'))
  try {
    const source = join(dir, 'fixture.mp4')
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=320x180:r=8',
      '-t', '2', '-an', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', source])
    await transcode(source, dir)
    const playlist = await Bun.file(join(dir, 'v0/index.m3u8')).text()
    expect(playlist).toContain('#EXT-X-MAP:URI="init_0.mp4"')
    expect(Bun.file(join(dir, 'v0/init_0.mp4')).size).toBeGreaterThan(8)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
