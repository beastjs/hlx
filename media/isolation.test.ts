import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { createConvexStore, digest, type MediaRpc } from './convex-store'
import { backendMatches, checkBackend, edgeMatches, production, productionReady, staging } from './deployment'
import { acceptsEdgeOrigin, edgeOriginHeader } from './edge-headers'
import { checkDashboard, checkRunner } from './preflight'
import { createR2 } from './r2'
import { createR2Ingest } from './r2-ingest'
import { createProjectCapacity } from './quota'

const target = {
  ...production,
  firebaseWebKeySha256: digest('web-fixture'), r2AccessIdSha256: digest('access-fixture'),
}
const dashboard = {
  PUBLIC_HLX_MEDIA_ORIGIN: target.media, PUBLIC_CONVEX_URL: 'https://' + production.convex + '.convex.cloud',
  PUBLIC_FIREBASE_PROJECT_ID: target.firebase, PUBLIC_FIREBASE_APP_ID: target.firebaseAppId,
  PUBLIC_FIREBASE_AUTH_DOMAIN: target.firebase + '.firebaseapp.com', PUBLIC_FIREBASE_API_KEY: 'web-fixture',
  PUBLIC_FIREBASE_STORAGE_BUCKET: target.firebase + '.firebasestorage.app', PUBLIC_FIREBASE_MESSAGING_SENDER_ID: target.firebaseAppId.split(':')[1]!,
}
const runner = {
  HLX_ENVIRONMENT: 'production', FIREBASE_PROJECT_ID: target.firebase, CONVEX_URL: dashboard.PUBLIC_CONVEX_URL,
  CONVEX_SITE_URL: 'https://' + production.convex + '.convex.site', HLX_APP_ORIGIN: target.app,
  HLX_MEDIA_PUBLIC_ORIGIN: target.media, HLX_MEDIA_HOST: '127.0.0.1', HLX_MEDIA_PORT: '3051',
  HLX_SOURCE_BUCKET: target.originals, HLX_OUTPUT_BUCKET: target.renditions, HLX_R2_ENDPOINT: target.endpoint,
  HLX_R2_ACCESS_KEY_ID: 'access-fixture', HLX_R2_SECRET_ACCESS_KEY: 'fixture-secret',
  HLX_MEDIA_SERVICE_TOKEN: 'prod_service_' + 'a'.repeat(64),
  HLX_EDGE_METADATA_TOKEN: 'prod_edge_' + 'b'.repeat(64),
  HLX_PLAYBACK_SECRET: 'prod_playback_' + 'c'.repeat(64),
}

test('the production dashboard, tunnel and runner must agree on the environment', () => {
  const config = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
  const app = config('wrangler.jsonc')
  const edge = config('wrangler.media-linux.jsonc')
  expect(app.env.production.assets.directory).toBe('./dist-production')
  expect(app.assets.directory).toBe('./dist')
  expect(new URL(target.app).hostname.split('.')[0]).toBe(app.env.production.name)
  expect(new URL(target.media).hostname.split('.')[0]).toBe(edge.env.production.name)
  const bindings = { ...edge.env.production.vars, HLX_EDGE_METADATA_TOKEN: runner.HLX_EDGE_METADATA_TOKEN }
  expect(edgeMatches(target.media, bindings, target)).toBe(true)
  expect(edgeMatches(target.media, edge.vars, target)).toBe(false)
  expect(edgeMatches(staging.media, bindings, target)).toBe(false)
  for (const value of [staging.upstream, target.upstream + '/other', 'http://127.0.0.1:3050']) {
    expect(edgeMatches(target.media, { ...bindings, HLX_MEDIA_UPSTREAM: value }, target)).toBe(false)
  }
  expect(edgeMatches(target.media, { ...bindings, HLX_EDGE_METADATA_TOKEN: 'staging' }, target)).toBe(false)
  expect(edgeMatches(staging.media, { ...edge.vars, HLX_MEDIA_UPSTREAM: staging.upstream }, target)).toBe(true)
})

test('production dashboard settings accept only the eight documented public values', () => {
  const template = parseEnv(readFileSync('infra/production-dashboard.env.example', 'utf8'))
  expect(template).toEqual({ ...dashboard, PUBLIC_FIREBASE_API_KEY: '' })
  expect(() => checkDashboard(template, target)).toThrow()
  expect(() => checkDashboard({ ...dashboard, PATH: '/usr/bin' }, target)).not.toThrow()
  expect(() => checkDashboard({ ...dashboard, PUBLIC_EXTRA: 'fixture' }, target)).toThrow('PUBLIC_EXTRA')
})

test('the production service template requires separate provider assignments and credentials', () => {
  const template = parseEnv(readFileSync('infra/production-media.env.example', 'utf8'))
  expect(Object.keys(template).sort()).toEqual(Object.keys(runner).sort())
  expect(template.FIREBASE_PROJECT_ID).toBe(production.firebase)
  expect(template.CONVEX_URL).toBe(runner.CONVEX_URL)
  expect(template.CONVEX_SITE_URL).toBe(runner.CONVEX_SITE_URL)
  expect(() => checkRunner(template, true, target)).toThrow()
  expect(() => checkRunner(template, false, target)).toThrow()
  for (const key of [
    'HLX_MEDIA_SERVICE_TOKEN', 'HLX_PLAYBACK_SECRET',
    'HLX_EDGE_METADATA_TOKEN', 'HLX_R2_ACCESS_KEY_ID', 'HLX_R2_SECRET_ACCESS_KEY',
  ] as const) {
    expect(template[key]).toBe('')
    template[key] = runner[key]
  }
  expect(() => checkRunner(template, true, target)).not.toThrow()
})

test('reserving a production Convex deployment isolates both URLs before other providers are ready', () => {
  const reserved = { ...target, firebase: '', firebaseAppId: '', firebaseWebKeySha256: '', r2AccessIdSha256: '' }
  const beta = { CONVEX_CLOUD_URL: 'https://' + staging.convex + '.convex.cloud', FIREBASE_PROJECT_ID: staging.firebase }
  expect(productionReady(reserved)).toBe(false)
  expect(backendMatches(beta, reserved)).toBe(true)
  expect(backendMatches({ ...beta, CONVEX_CLOUD_URL: runner.CONVEX_URL }, reserved)).toBe(false)
  expect(() => checkRunner({ CONVEX_URL: runner.CONVEX_URL }, false, reserved)).toThrow()
  expect(() => checkRunner({ CONVEX_SITE_URL: runner.CONVEX_SITE_URL }, false, reserved)).toThrow()
  expect(() => checkDashboard(dashboard, reserved)).toThrow()
  expect(() => checkRunner(runner, true, reserved)).toThrow()
})

test('the production Firebase assignment alone cannot enable media access', () => {
  const pending = { ...production, r2AccessIdSha256: '' }
  expect(production.firebaseWebKeySha256).toMatch(/^[a-f0-9]{64}$/)
  expect(productionReady(pending)).toBe(false)
  expect(() => checkRunner(runner, true, pending)).toThrow('R2')
  expect(() => checkDashboard(dashboard, pending)).toThrow('R2')
  expect(() => checkRunner({ FIREBASE_PROJECT_ID: production.firebase }, false, pending)).toThrow()
  expect(backendMatches({ CONVEX_CLOUD_URL: runner.CONVEX_URL, FIREBASE_PROJECT_ID: production.firebase }, pending)).toBe(false)
})

test('the production R2 credential alone cannot start a staging runner', () => {
  expect(productionReady()).toBe(true)
  expect(() => checkRunner({ HLX_R2_ACCESS_KEY_ID: runner.HLX_R2_ACCESS_KEY_ID }, false, target)).toThrow('Production resources')
  expect(() => checkRunner({ HLX_R2_ACCESS_KEY_ID: 'staging-fixture' }, false, target)).not.toThrow()
})

test('missing or mixed production settings fail before runner or dashboard startup', () => {
  expect(productionReady({ ...target, convex: '' })).toBe(false)
  expect(productionReady({ ...target, convex: staging.convex })).toBe(false)
  expect(productionReady({ ...target, convex: 'next-goldfish-589' })).toBe(false)
  expect(productionReady({ ...target, firebase: staging.firebase })).toBe(false)
  expect(() => checkDashboard(dashboard, target)).not.toThrow()
  expect(() => checkRunner(runner, true, target)).not.toThrow()
  for (const name of Object.keys(dashboard)) {
    expect(() => checkDashboard({ ...dashboard, [name]: 'staging' }, target)).toThrow(name)
  }
  for (const name of Object.keys(runner)) {
    expect(() => checkRunner({ ...runner, [name]: '' }, true, target)).toThrow(name)
  }
  expect(() => checkRunner(runner, false, target)).toThrow()
  expect(() => checkRunner({ ...runner, HLX_SOURCE_BUCKET: 'hlx-staging-originals' }, true, target)).toThrow()
  expect(() => checkRunner({ ...runner, HLX_R2_ACCESS_KEY_ID: 'wrong' }, true, target)).toThrow()
  expect(() => checkRunner({ ...runner, FIREBASE_AUTH_EMULATOR_HOST: 'localhost' }, true, target)).toThrow()
  expect(() => checkRunner({ ...runner, HLX_MEDIA_SERVICE_TOKEN: runner.HLX_PLAYBACK_SECRET }, true, target)).toThrow()
})

test('a copied service credential or Firebase binding cannot enable production RPC on another deployment', () => {
  const backend = { ...runner, CONVEX_CLOUD_URL: runner.CONVEX_URL }
  const other = { ...backend, CONVEX_CLOUD_URL: 'https://' + staging.convex + '.convex.cloud' }
  expect(checkBackend(backend, target)).toBe(true)
  expect(checkBackend({ ...backend, HLX_MEDIA_SERVICE_TOKEN: 'd'.repeat(64) }, target)).toBe(false)
  expect(backendMatches({ ...backend, FIREBASE_PROJECT_ID: staging.firebase }, target)).toBe(false)
  expect(backendMatches(other, target)).toBe(false)
  expect(checkBackend({ ...other, FIREBASE_PROJECT_ID: staging.firebase }, target)).toBe(false)
})

test('an edge routed to the other runner is refused before media access', () => {
  const from = (origin: string) => new Request('https://runner.invalid', { headers: { [edgeOriginHeader]: origin } })
  expect(acceptsEdgeOrigin(from(staging.media), target.media)).toBe(false)
  expect(acceptsEdgeOrigin(from(target.media), staging.media)).toBe(false)
  expect(acceptsEdgeOrigin(from(target.media), target.media)).toBe(true)
  expect(acceptsEdgeOrigin(from(staging.media), staging.media)).toBe(true)
  const direct = new Request('https://runner.invalid')
  expect(acceptsEdgeOrigin(direct, target.media)).toBe(false)
  expect(acceptsEdgeOrigin(direct, staging.media)).toBe(false)
  expect(acceptsEdgeOrigin(direct, 'http://127.0.0.1:3050')).toBe(true)
  expect(acceptsEdgeOrigin(from(staging.media + ', ' + target.media), staging.media)).toBe(false)
})

test('the production backup bucket is outside both media runners', async () => {
  const storage = createR2('http://127.0.0.1:1', 'fixture', 'fixture', [target.originals, target.renditions])
  for (const name of ['HLX_SOURCE_BUCKET', 'HLX_OUTPUT_BUCKET']) {
    expect(() => checkRunner({ [name]: target.backups }, false, target)).toThrow()
    expect(() => checkRunner({ ...runner, [name]: target.backups }, true, target)).toThrow(name)
  }
  await expect(storage.list(target.backups, 'convex/')).rejects.toThrow('storage scope')
})

test('restored staging jobs cannot read, delete or abort uploads in staging buckets', async () => {
  const storage = createR2('http://127.0.0.1:1', 'fixture', 'fixture', [target.originals, target.renditions])
  const bucket = 'hlx-staging-originals'
  for (const operation of [
    () => storage.read(bucket, 'key'), () => storage.delete(bucket, 'key', 'etag'),
    () => storage.abortMultipart(bucket, 'key', 'multipart'), () => storage.list('hlx-staging-renditions', 'projects/'),
    () => storage.write('hlx-staging-renditions', 'key', new Blob(), 'video/mp4'),
  ]) await expect(operation()).rejects.toThrow('storage scope')
})

test('copied staging key and upload rows cannot authorize production requests', async () => {
  const hashes = new Set<string>()
  const rpc = (async (op, { tokenHash }: { tokenHash: string }) => {
    if (op === 'issueKey') hashes.add(tokenHash)
    else if (op === 'resolveKey') return hashes.has(tokenHash) ? 'project' : null
    else if (op === 'getUpload') return hashes.has(tokenHash) ? { completed: true } : null
    else throw new Error('Unexpected operation')
  }) as MediaRpc
  const beta = createConvexStore(rpc, staging.app)
  const prod = createConvexStore(rpc, target.app)
  const betaKey = await beta.issueKey('project')
  const prodKey = await prod.issueKey('project')
  expect(hashes.has(digest(betaKey.token))).toBe(true)
  expect(await prod.resolveKey(betaKey.token)).toBeNull()
  expect(await beta.resolveKey(prodKey.token)).toBeNull()
  expect(await prod.resolveKey(prodKey.token)).toBe('project')
  const token = 'x'.repeat(43)
  hashes.add(digest(token))
  const request = new Request('https://fixture.invalid', { headers: { Authorization: 'Bearer ' + token } })
  const storage = createR2('http://127.0.0.1:1', 'fixture', 'fixture', [target.originals])
  const capacity = createProjectCapacity(rpc, storage, [])
  const ingest = (origin: string) => createR2Ingest(prod, storage, target.originals, origin, capacity)
  expect((await ingest(staging.media).receivePart(request, 'upload')).status).toBe(201)
  expect((await ingest(target.media).receivePart(request, 'upload')).status).toBe(404)
})
