import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { createMediaRpc, createConvexJobs, createConvexStore } from '../../media/convex-store'
import { createProjectCapacity } from '../../media/quota'
import { createR2 } from '../../media/r2'
import { createR2Ingest } from '../../media/r2-ingest'

export const originals = 'drill-originals'
export const outputs = 'drill-renditions'
export const host = '127.0.0.1'
export const app = 'http://127.0.0.1:34300'
export const media = 'http://127.0.0.1:34301'
export const secret = () => randomBytes(32).toString('hex')
const root = join(import.meta.dir, '../..')
const binaries = join(homedir(), '.cache/convex/binaries')
const children = new Set<Bun.Subprocess>()

// Never inherit deployment selectors, service credentials or an operator's HOME.
function environment(dir: string) {
  return { HOME: dir, PATH: join(root, 'node_modules/.bin') + ':' + process.env.PATH,
    CONVEX_AGENT_MODE: 'anonymous', CONVEX_DISABLE_TELEMETRY: '1' }
}

function run(dir: string, args: string[], input?: string) {
  return execFileSync(args[0]!, args.slice(1), { cwd: dir, env: environment(dir), input,
    encoding: 'utf8', timeout: 90_000, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
}

function start(dir: string, cmd: string[], log: string) {
  const child = Bun.spawn(cmd, { cwd: dir, env: environment(dir), stdout: Bun.file(log), stderr: Bun.file(log + '.err') })
  children.add(child)
  return child
}

async function stop(child: Bun.Subprocess) {
  if (child.exitCode === null) child.kill('SIGINT')
  const timeout = setTimeout(() => child.kill('SIGKILL'), 8000)
  try { await child.exited } finally { clearTimeout(timeout); children.delete(child) }
}

export async function shutdown() {
  await Promise.all([...children].map(stop))
}

async function waitFor(child: Bun.Subprocess, ready: () => boolean | Promise<boolean>, what: string) {
  const limit = Date.now() + 60_000
  while (child.exitCode === null && Date.now() < limit) {
    if (await ready()) return
    await Bun.sleep(200)
  }
  throw new Error('Could not start ' + what + '. Check prerequisites and loopback ports.')
}

export function checkout(dir: string, revision: string) {
  mkdirSync(dir, { recursive: true })
  // Tracked source only. Do not copy .env, .convex or the working tree.
  const archive = execFileSync('git', ['archive', revision], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
  execFileSync('tar', ['-xf', '-'], { cwd: dir, input: archive })
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'))
  for (const file of ['.env', '.env.local', '.convex', 'convex.json']) assert(!existsSync(join(dir, file)))
}

export function build(dir: string) {
  execFileSync('rsbuild', ['build'], { cwd: dir, env: { ...environment(dir), PUBLIC_HLX_MEDIA_ORIGIN: media },
    timeout: 90_000, stdio: 'pipe' })
}

export async function sandbox(dir: string, role: 'source' | 'restore', moto: string) {
  const port = role === 'source' ? 34310 : 34320
  // Fail before any request if a different service is using a drill port.
  for (const number of [port, port + 1, port + 2]) {
    const probe = Bun.serve({ hostname: host, port: number, fetch: () => new Response(null, { status: 503 }) })
    await probe.stop(true)
  }
  const cloud = 'http://' + host + ':' + port
  const site = 'http://' + host + ':' + (port + 1)
  const endpoint = 'http://' + host + ':' + (port + 2)
  const version = readdirSync(binaries).filter(v => v.startsWith('precompiled-') &&
    existsSync(join(binaries, v, 'convex-local-backend'))).sort().at(-1)
  assert(version, 'Cache a Convex local backend before running this drill.')
  mkdirSync(join(dir, '.cache/convex'), { recursive: true })
  symlinkSync(binaries, join(dir, '.cache/convex/binaries'))
  const local = join(dir, '.env.local')
  const log = join(dir, 'convex.log')
  const convex = start(dir, ['convex', 'dev', '--local-cloud-port', String(port), '--local-site-port', String(port + 1),
    '--local-backend-version', version, '--typecheck', 'disable', '--codegen', 'disable', '--tail-logs', 'disable'], log)
  const logs = () => [log, log + '.err'].map(path => existsSync(path) ? readFileSync(path, 'utf8') : '').join('\n')
  await waitFor(convex, () => existsSync(local) && logs().includes('FIREBASE_PROJECT_ID'), role + ' Convex')
  function cli(args: string[], input?: string) {
    const config = readFileSync(local, 'utf8').split(/\r?\n/)
    assert(config.some(line => line.startsWith('CONVEX_DEPLOYMENT=anonymous:')))
    assert(config.includes('CONVEX_URL=' + cloud) && config.includes('CONVEX_SITE_URL=' + site))
    assert.equal(convex.exitCode, null)
    return run(dir, ['convex', ...args], input)
  }
  const token = secret()
  cli(['env', 'set', 'FIREBASE_PROJECT_ID', 'hlx-recovery-local'])
  cli(['env', 'set', 'HLX_MEDIA_SERVICE_TOKEN'], token + '\n')
  await waitFor(convex, () => logs().includes('Convex functions ready'), role + ' functions')
  const rpc = createMediaRpc(site, token)
  assert.equal(await rpc('hasPending'), false)
  const server = start(dir, [moto, '-H', host, '-p', String(port + 2)], join(dir, 's3.log'))
  await waitFor(server, () => fetch(endpoint).then(r => r.ok, () => false), role + ' S3')
  const credentials = { accessKeyId: 'drill', secretAccessKey: secret() }
  const s3 = new S3Client({ endpoint, credentials, region: 'us-east-1', forcePathStyle: true })
  for (const Bucket of [originals, outputs]) await s3.send(new CreateBucketCommand({ Bucket }))
  s3.destroy()
  const storage = createR2(endpoint, credentials.accessKeyId, credentials.secretAccessKey, [originals, outputs])
  const capacity = createProjectCapacity(rpc, storage, [originals, outputs])
  const store = createConvexStore(rpc, app)
  return {
    store, rpc, storage, capacity, jobs: createConvexJobs(rpc),
    ingest: createR2Ingest(store, storage, originals, media, capacity),
    execute: (name: string, args: object) => JSON.parse(cli(['run', name, JSON.stringify(args)]) || 'null'),
    query: (code: string) => JSON.parse(cli(['run', '--inline-query', code])),
    snapshot: (path: string) => cli(['export', '--path', path]),
    restore(path: string) {
      assert.equal(role, 'restore')
      cli(['import', path]) // No replacement flags. A populated table must fail.
    },
    close: () => Promise.all([stop(convex), stop(server)]),
  }
}

export type Sandbox = Awaited<ReturnType<typeof sandbox>>
