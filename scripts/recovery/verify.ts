import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { createMediaRoutes } from '../../media/api'
import { createPlayback } from '../../media/playback'
import { app, host, media, outputs, secret, type Sandbox } from './local'

// Compare documents rather than ZIP bytes. Export order and timestamps can change.
export function tables(zip: string) {
  const unzip = (...args: string[]) => execFileSync('unzip', args, { encoding: 'utf8' }).trim()
  const data = new Map<string, Record<string, any>[]>()
  for (const path of unzip('-Z1', zip).split('\n')) {
    const name = /^([a-zA-Z]\w*)\/documents.jsonl$/.exec(path)?.[1]
    if (!name) continue
    const jsonl = unzip('-p', zip, path)
    const rows = jsonl ? jsonl.split('\n').map(line => JSON.parse(line)) : []
    data.set(name, rows.sort((a, b) => a._id.localeCompare(b._id)))
  }
  assert.equal(data.get('projects')?.length, 2)
  assert.equal(data.get('mediaAssets')?.length, 2)
  return data
}

export function dashboard(dir: string) {
  return Bun.serve({ hostname: host, port: Number(new URL(app).port), fetch(request) {
    const path = new URL(request.url).pathname
    if (path.startsWith('/embed/')) return new Response(Bun.file(join(dir, 'dist/index.html')))
    if (!path.startsWith('/static/')) return new Response(null, { status: 404 })
    return new Response(Bun.file(join(dir, 'dist', path)))
  } })
}

// Mount only the read paths used by the drill. No background dispatch or ingest.
export function readOnly(s: Sandbox) {
  const playback = createPlayback(s.store, s.storage, { bucket: outputs, mediaOrigin: media, secret: secret() })
  const routes = createMediaRoutes(s.store, async () => ({ kind: 'invalidToken' }), app, s.ingest, playback,
    async () => ({}), s.capacity.usage, media)
  return Bun.serve({ hostname: host, port: Number(new URL(media).port), routes: {
    '/v1/limits': routes['/v1/limits'],
    '/v1/assets/:assetId': { GET: routes['/v1/assets/:assetId'].GET },
    '/v1/playbacks/:playbackId': routes['/v1/playbacks/:playbackId'],
  }, fetch: playback.media })
}

export async function play(embed: string) {
  const id = new URL(embed).pathname.split('/').at(-1)!
  assert.equal(embed, app + '/embed/' + id)
  const probe = Bun.spawn(['node', 'scripts/pilot-playback.mjs', id, '1', '1', '--local-recovery'],
    { stdout: 'pipe', stderr: 'inherit', env: { PATH: process.env.PATH, HOME: process.env.HOME } })
  const json = await new Response(probe.stdout).text()
  assert.equal(await probe.exited, 0, 'Browser playback failed: ' + json)
  const result = JSON.parse(json)
  assert(result.passed && result.statuses[200] > 2 && result.requestFailures === 0)
  console.log('Chrome reached ended', result.position, 'seconds,', result.statuses[200], 'media responses')
}

export async function read(path: string, status: number, token?: string) {
  const response = await fetch(media + '/v1/' + path, {
    headers: token ? { Authorization: 'Bearer ' + token } : {}, redirect: 'error',
  })
  assert.equal(response.status, status, 'Unexpected status for ' + path.split('/')[0])
  return response.json()
}
