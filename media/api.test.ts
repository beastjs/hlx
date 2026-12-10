import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { file, Glob, serve, spawn, SQL, which, type Server } from 'bun'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMediaRoutes, type IdentifyDashboard } from './api'
import { createDashboardIdentity } from './identity'
import { createMediaStore } from './store'
import { createIngest } from './ingest'
import { createJobStore } from './jobs'
import { processCleanup, processTranscode } from './worker'
import { createPlayback } from './playback'
import { configureWebhook, deliverWebhook } from './webhooks'

const databaseUrl = process.env.HLX_MEDIA_TEST_DB_URL
const appOrigin = 'https://app.example.test'
const projectA = 'project-a'
const projectB = 'project-b'
const uploadProject = 'project-uploads'

const identifyDashboard: IdentifyDashboard = async (token, projectId) => {
  if (token === 'owner-upload' && projectId === uploadProject) return { kind: 'member', projectId, role: 'owner' }
  if (token === 'owner-a' && projectId === projectA) return { kind: 'member', projectId, role: 'owner' }
  if (token === 'member-a' && projectId === projectA) return { kind: 'member', projectId, role: 'member' }
  if (token === 'owner-b' && projectId === projectB) return { kind: 'member', projectId, role: 'owner' }
  if (['owner-a', 'member-a', 'owner-b'].includes(token)) return { kind: 'noMembership' }
  return { kind: 'invalidToken' }
}

test('Firebase Admin rejects a token issued for a different Firebase project', async () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const header = encode({ alg: 'RS256', kid: 'fixture', typ: 'JWT' })
  const payload = encode({
    aud: 'wrong-project', iss: 'https://securetoken.google.com/wrong-project', sub: 'fixture-user',
    iat: now, exp: now + 3600, auth_time: now,
  })

  const identify = createDashboardIdentity('test-hlx-project', 'http://127.0.0.1:1')
  expect(await identify(`${header}.${payload}.c2ln`, projectA)).toEqual({ kind: 'invalidToken' })
})

describe.skipIf(!databaseUrl)('Postgres media API', () => {
  const schema = `p02_${randomUUID().replaceAll('-', '')}`
  let db: SQL | undefined
  let server: Server<undefined> | undefined
  let schemaCreated = false
  const bucket = 'fixture-originals'
  const uploads = new Map<string, { size: number; origin: string | null }>()
  const outputObjects = new Map<string, string>()

  beforeAll(async () => {
    db = new SQL(databaseUrl!, { max: 1 })
    await db`CREATE SCHEMA ${db(schema)}`
    schemaCreated = true
    await db`SELECT set_config('search_path', ${schema}, false)`
    for (const migration of [...new Glob('migrations/*.sql').scanSync(import.meta.dir)].sort()) {
      await db.unsafe(await file(join(import.meta.dir, migration)).text()).simple()
    }
    const store = createMediaStore(db, appOrigin)
    const ingest = createIngest(store, {
      async beginUpload(_bucket, key, size, origin) {
        uploads.set(key, { size, origin })
        return `https://upload.example.test/${key}`
      },
      async metadata(_bucket, key, generation) {
        const declared = uploads.get(key)
        return declared ? { size: declared.size + (generation === '9' ? 1 : 0) } : null
      },
      async delete(_bucket, key) { uploads.delete(key) },
    }, bucket, async request => request.headers.get('Authorization') === 'Bearer fixture-push')
    const playback = createPlayback(store, { async read(_bucket, key) {
      const value = outputObjects.get(key)
      return value === undefined ? null : new Response(value, { headers: { 'Content-Length': String(Buffer.byteLength(value)) } })
    } }, { bucket: 'outputs', mediaOrigin: 'https://media.example.test', secret: 'fixture-signing-key-with-enough-length' })
    server = serve({
      hostname: '127.0.0.1',
      port: 0,
      routes: createMediaRoutes(store, identifyDashboard, appOrigin, ingest, playback),
      fetch: playback.media,
    })
  })

  afterAll(async () => {
    await server?.stop(true)
    if (db) {
      try {
        if (schemaCreated) await db`DROP SCHEMA ${db(schema)} CASCADE`
      } finally {
        await db.close()
      }
    }
  })

  function request(path: string, token: string, method = 'GET', origin?: string) {
    const headers = new Headers({ Authorization: `Bearer ${token}` })
    if (origin) headers.set('Origin', origin)
    return fetch(new URL(path, server!.url), { method, headers })
  }

  test('queues one job for duplicate finalization and rejects an unexpected size', async () => {
    const target = new URL(`/v1/uploads?projectId=${uploadProject}`, server!.url)
    const create = (sizeBytes: number) => fetch(target, {
      method: 'POST', headers: { Authorization: 'Bearer owner-upload', Origin: appOrigin }, body: JSON.stringify({ sizeBytes }),
    })
    expect((await create(2_000_000_001)).status).toBe(400)

    async function fixture(generation: string) {
      const response = await create(32)
      expect(response.status).toBe(201)
      const upload = await response.json() as { uploadId: string; assetId: string; uploadUrl: string }
      const objectId = new URL(upload.uploadUrl).pathname.slice(1)
      expect(uploads.get(objectId)?.origin).toBe(appOrigin)
      const notify = (token: string) => fetch(new URL('/internal/gcs/finalized', server!.url), {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ message: { attributes: {
          eventType: 'OBJECT_FINALIZE', bucketId: bucket, objectId, objectGeneration: generation,
        } } }),
      })
      expect((await notify('wrong')).status).toBe(401)
      const results = await Promise.all([notify('fixture-push'), notify('fixture-push')])
      expect(results.map(result => result.status)).toEqual([204, 204])
      const [asset] = await db!`SELECT state FROM media_assets WHERE id = ${upload.assetId}`
      const jobs = await db!`SELECT id FROM media_jobs WHERE asset_id = ${upload.assetId}`
      return { state: asset.state, jobs: jobs.length }
    }

    expect(await fixture('4')).toEqual({ state: 'queued', jobs: 1 })
    expect(await fixture('9')).toEqual({ state: 'failed', jobs: 0 })
  })

  test('checks project access in both credential paths and changes assets once', async () => {
    const a = randomUUID()
    const b = randomUUID()
    const pending = randomUUID()
    await db!`
      INSERT INTO media_assets (id, project_id, state, output_prefix, ready_at) VALUES
      (${a}, ${projectA}, 'ready', 'test/a', now()), (${b}, ${projectB}, 'ready', 'test/b', now()),
      (${pending}, ${projectA}, 'queued', NULL, NULL)
    `

    const preflight = await request('/v1/assets', '', 'OPTIONS', appOrigin)
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(appOrigin)
    expect((await request(`/v1/assets?projectId=${projectA}`, 'invalid')).status).toBe(401)
    expect((await request(`/v1/assets?projectId=${projectA}`, 'owner-a', 'GET', 'https://other.example.test')).status).toBe(403)
    expect((await request(`/v1/assets/${a}?projectId=${projectA}`, 'owner-b')).status).toBe(403)
    expect((await request(`/v1/assets/${a}?projectId=${projectA}`, 'member-a')).status).toBe(200)

    const keys = `/v1/api-keys?projectId=${projectA}`
    expect((await request(keys, 'member-a', 'POST')).status).toBe(403)
    const issued = await request(keys, 'owner-a', 'POST')
    expect(issued.status).toBe(201)
    expect(issued.headers.get('Cache-Control')).toBe('no-store')
    const { id, token } = await issued.json() as { id: string; token: string }
    const [stored] = await db!`SELECT token_hash FROM media_api_keys WHERE id = ${id}`
    expect(stored.token_hash).toMatch(/^[a-f0-9]{64}$/)
    expect((await request(keys, token, 'POST')).status).toBe(403)

    const assets = await (await request('/v1/assets', token)).json() as { data: { id: string }[] }
    expect(assets.data.map(asset => asset.id).sort()).toEqual([a, pending].sort())
    expect((await request(`/v1/assets?after=${b}`, token)).status).toBe(400)
    expect((await request(`/v1/assets/${b}`, token)).status).toBe(404)
    expect((await request(`/v1/assets/${b}/publish`, token, 'POST')).status).toBe(404)
    expect((await request(`/v1/assets/${b}`, token, 'DELETE')).status).toBe(404)
    expect((await request(`/v1/assets/${pending}/publish`, token, 'POST')).status).toBe(409)

    const publish = `/v1/assets/${a}/publish`
    const [first, second] = await Promise.all([request(publish, token, 'POST'), request(publish, token, 'POST')])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const published = await first.json() as { playbackId: string; embedUrl: string }
    expect(published.embedUrl).toBe(`${appOrigin}/embed/${published.playbackId}`)
    expect(await second.json()).toEqual(published)

    const assetPath = `/v1/assets/${a}`
    const deletions = await Promise.all([request(assetPath, token, 'DELETE'), request(assetPath, token, 'DELETE')])
    expect(deletions.map(response => response.status)).toEqual([204, 204])
    expect((await request(assetPath, token)).status).toBe(404)
    const jobs = await db!`SELECT id FROM media_jobs WHERE asset_id = ${a} AND kind = 'cleanup'`
    expect(jobs).toHaveLength(1)

    const keyPath = `/v1/api-keys/${id}?projectId=${projectA}`
    expect((await request(keyPath, 'owner-b', 'DELETE')).status).toBe(403)
    expect((await request(keyPath, 'owner-a', 'DELETE')).status).toBe(204)
    expect((await request('/v1/assets', token)).status).toBe(401)
  })

  test('paginates active assets even when the preceding cursor is deleted', async () => {
    await db!`
      INSERT INTO media_assets (id, project_id)
      SELECT gen_random_uuid(), ${projectB} FROM generate_series(1, 51)
    `
    const path = `/v1/assets?projectId=${projectB}`
    const first = await (await request(path, 'owner-b')).json() as { data: { id: string }[]; nextCursor: string | null }
    expect(first.data).toHaveLength(50)
    expect(first.nextCursor).toBe(first.data[49].id)
    expect((await request(`/v1/assets/${first.nextCursor}?projectId=${projectB}`, 'owner-b', 'DELETE')).status).toBe(204)

    const second = await (await request(`${path}&after=${first.nextCursor}`, 'owner-b')).json() as {
      data: { id: string }[]; nextCursor: string | null
    }
    expect(second.data).toHaveLength(2)
    expect(second.nextCursor).toBeNull()
    expect(second.data.every(asset => first.data.every(previous => previous.id !== asset.id))).toBe(true)
  })

  test.skipIf(!which('ffmpeg') || !which('ffprobe'))('transcodes, retries and fences a reclaimed attempt', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'hlx-worker-test-'))
    const store = createMediaStore(db!, appOrigin)
    const jobs = createJobStore(db!)
    const inputs = new Map<string, Blob>()
    const outputs = new Map<string, Blob>()
    let transient = true
    const storage = {
      async read(_bucket: string, key: string) { return new Response(inputs.get(key)) },
      async write(_bucket: string, key: string, body: Blob) {
        if (transient) { transient = false; throw new Error('fixture write failure') }
        outputs.set(key, new Blob([await body.arrayBuffer()]))
      },
      async list(_bucket: string, prefix: string) {
        return { keys: [...outputs.keys()].filter(key => key.startsWith(prefix)), nextPageToken: undefined }
      },
      async delete(_bucket: string, key: string) { outputs.delete(key) },
    }

    await db!`UPDATE media_jobs SET state = 'done' WHERE kind = 'transcode'`
    async function queue(key: string, content: Blob) {
      const assetId = randomUUID()
      inputs.set(key, content)
      await store.createUpload({ assetId, projectId: 'worker-test', uploadId: randomUUID(), bucket, objectKey: key, sizeBytes: content.size })
      await store.finishUpload(bucket, key, '2', content.size)
      return assetId
    }

    try {
      for (const [key, size] of [['landscape', '1280x720'], ['portrait', '360x640']]) {
        const source = join(directory, `${key}.mp4`)
        const ffmpeg = spawn(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24`,
          '-t', '1', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', source])
        expect(await ffmpeg.exited).toBe(0)
        const content = new Blob([await file(source).arrayBuffer()])
        const assetId = await queue(key, content)
        let job = (await jobs.claim('transcode'))!
        expect(job.assetId).toBe(assetId)
        if (key === 'landscape') {
          await processTranscode(jobs, job, storage, 'outputs')
          expect((await store.getAsset('worker-test', assetId))?.state).toBe('queued')
          await db!`UPDATE media_jobs SET available_at = now() WHERE id = ${job.id}`
          job = (await jobs.claim('transcode'))!
        }
        await db!`UPDATE media_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = ${job.id}`
        const reclaimed = (await jobs.claim('transcode'))!
        expect(reclaimed.attempt).toBe(job.attempt + 1)
        expect(await jobs.finishTranscode(job, { state: 'ready', prefix: 'stale' })).toBe(false)
        await processTranscode(jobs, reclaimed, storage, 'outputs')
        expect((await store.getAsset('worker-test', assetId))?.state).toBe('ready')
        const manifest = [...outputs.entries()].find(([path]) => path.includes(assetId) && path.endsWith('master.m3u8'))
        expect(await manifest?.[1].text()).toContain(`RESOLUTION=${size}`)
        expect(await db!`SELECT id FROM media_events WHERE asset_id = ${assetId} AND type = 'asset.ready'`).toHaveLength(1)
      }
      const corrupt = await queue('corrupt', new Blob(['invalid MP4']))
      await processTranscode(jobs, (await jobs.claim('transcode'))!, storage, 'outputs')
      expect((await store.getAsset('worker-test', corrupt))?.state).toBe('failed')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 20_000)

  test('scopes playback grants, caches only public media, and removes deleted output', async () => {
    await db!`UPDATE media_jobs SET state = 'done' WHERE kind = 'cleanup'`
    const id = randomUUID()
    const prefix = `projects/${projectA}/assets/${id}/attempts/first/`
    outputObjects.set(`${prefix}master.m3u8`, '#EXTM3U')
    await db!`INSERT INTO media_assets (id, project_id, state, output_prefix, ready_at)
      VALUES (${id}, ${projectA}, 'ready', ${prefix}, now())`
    const privateRoute = `/v1/assets/${id}/playback?projectId=${projectA}`
    expect((await request(privateRoute, 'owner-b', 'POST')).status).toBe(403)
    const response = await request(privateRoute, 'owner-a', 'POST')
    expect(response.status).toBe(200)
    const { manifestUrl } = await response.json() as { manifestUrl: string }
    const path = new URL(manifestUrl).pathname
    expect((await request(path, '')).headers.get('Cache-Control')).toBe('no-store')
    expect((await request(path, '')).status).toBe(200)
    expect((await request(path.replace(`/private/${id}/`, `/private/${randomUUID()}/`), '')).status).toBe(403)
    expect((await request(path.replace(/\/\d+\./, '/1.'), '')).status).toBe(403)
    const publication = await request(`/v1/assets/${id}/publish?projectId=${projectA}`, 'owner-a', 'POST')
    const { playbackId } = await publication.json() as { playbackId: string }
    const publicPath = `/media/public/${playbackId}/master.m3u8`
    expect((await request(publicPath, '')).headers.get('Cache-Control')).toContain('s-maxage=60')
    expect((await request(`/v1/assets/${id}?projectId=${projectA}`, 'owner-a', 'DELETE')).status).toBe(204)
    expect((await request(publicPath, '')).status).toBe(404)
    expect((await request(path, '')).status).toBe(404)

    const jobs = createJobStore(db!)
    await processCleanup(jobs, (await jobs.claim('cleanup'))!, {
      async list(_bucket, prefix) { return { keys: [...outputObjects.keys()].filter(key => key.startsWith(prefix)), nextPageToken: undefined } },
      async delete(_bucket, key) { outputObjects.delete(key) },
    }, 'outputs')
    expect(outputObjects.has(`${prefix}master.m3u8`)).toBe(false)
  })

  test('signs both webhook events and retries with the same payload', async () => {
    const secret = 'fixture-webhook-secret-with-enough-length'
    const projectId = 'webhook-project'
    await configureWebhook(db!, projectId, 'https://receiver.example.test/hlx', secret)
    for (const type of ['asset.ready', 'asset.failed']) {
      const assetId = randomUUID()
      const id = randomUUID()
      const payload = { id, type, createdAt: new Date().toISOString(), data: { assetId, status: type.split('.')[1] } }
      await db!`INSERT INTO media_assets (id, project_id) VALUES (${assetId}, ${projectId})`
      await db!`INSERT INTO media_events (id, asset_id, type, payload) VALUES (${id}, ${assetId}, ${type}, ${JSON.stringify(payload)}::text::jsonb)`
    }
    const bodies: string[] = []
    const send = (async (url, options) => {
      expect(url).toBe('https://receiver.example.test/hlx')
      const body = options?.body as string
      const [timestamp, signature] = new Headers(options?.headers).get('HLX-Signature')!.split(',')
      const expected = createHmac('sha256', secret).update(`${timestamp.slice(2)}.${body}`).digest('hex')
      expect(signature).toBe(`v1=${expected}`)
      bodies.push(body)
      return new Response(null, { status: bodies.length === 1 ? 503 : 204 })
    }) as typeof fetch
    expect(await deliverWebhook(db!, send)).toBe(true)
    expect(await deliverWebhook(db!, send)).toBe(true)
    await db!`UPDATE media_webhook_deliveries SET available_at = now() WHERE state = 'pending'`
    expect(await deliverWebhook(db!, send)).toBe(true)
    expect(await deliverWebhook(db!, send)).toBe(false)
    expect(bodies[2]).toBe(bodies[0])
    expect(new Set(bodies.map(body => JSON.parse(body).type))).toEqual(new Set(['asset.ready', 'asset.failed']))
    expect(await db!`SELECT event_id FROM media_webhook_attempts`).toHaveLength(3)
  })
})
