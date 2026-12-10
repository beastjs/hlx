import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { file, serve, SQL, type Server } from 'bun'
import { randomUUID } from 'node:crypto'
import { createMediaRoutes, type IdentifyDashboard } from './api'
import { createDashboardIdentity } from './identity'
import { createMediaStore } from './store'

const databaseUrl = process.env.HLX_MEDIA_TEST_DB_URL
const appOrigin = 'https://app.example.test'
const projectA = 'project-a'
const projectB = 'project-b'

const identifyDashboard: IdentifyDashboard = async (token, projectId) => {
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

  beforeAll(async () => {
    db = new SQL(databaseUrl!, { max: 1 })
    await db`CREATE SCHEMA ${db(schema)}`
    schemaCreated = true
    await db`SELECT set_config('search_path', ${schema}, false)`
    const migration = await file(new URL('./migrations/001_media.sql', import.meta.url)).text()
    await db.unsafe(migration).simple()
    server = serve({
      hostname: '127.0.0.1',
      port: 0,
      routes: createMediaRoutes(createMediaStore(db, appOrigin), identifyDashboard, appOrigin),
      fetch: () => new Response(null, { status: 404 }),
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
})
