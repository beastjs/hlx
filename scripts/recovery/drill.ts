import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from 'age-encryption'
import { receiver } from '../../public/examples/hlx-receiver.mjs'
import { deliverConvexWebhook } from '../../media/container'
import { digest } from '../../media/convex-store'
import { processCleanup } from '../../media/worker'
import { build, checkout, originals, outputs, sandbox, secret, shutdown, type Sandbox } from './local'
import { fixture, original, publish, rebuild } from './media'
import { dashboard, play, read, readOnly, tables } from './verify'

const endpoint = 'https://receiver.invalid/events'
const olderDashboard = 'cffc07f'
const seconds = (start: number) => Math.round(performance.now() - start) / 1000

async function exercise(dir: string) {
  const python = execFileSync('uvx', ['--from', 'moto[server]==5.1.17', 'python', '-c', 'import sys;print(sys.executable)'],
    { encoding: 'utf8', timeout: 180_000 }).trim()
  const moto = join(dirname(python), 'moto_server')
  const src = join(dir, 'source')
  const dst = join(dir, 'restore')
  const previous = join(dir, 'rollback')
  checkout(src, 'HEAD')
  checkout(dst, 'HEAD')
  checkout(previous, olderDashboard)
  build(src)
  build(previous)
  const clip = join(dir, 'video.mp4')
  const retire = join(dir, 'retire.mp4')
  fixture(clip, true)
  fixture(retire, false)

  console.log('Seeding disposable local Convex and S3 source')
  const source = await sandbox(src, 'source', moto)
  const projectId = source.execute('projects:create', { name: 'Recovery', ownerFirebaseUid: 'owner' })
  const other = source.execute('projects:create', { name: 'Other', ownerFirebaseUid: 'other' })
  source.execute('projects:addMember', { projectId, firebaseUid: 'former' })
  const active = await source.store.issueKey(projectId)
  const revoked = await source.store.issueKey(projectId)
  const secondary = await source.store.issueKey(other)
  const deleted = await publish(source, projectId, retire)
  const signingKey = secret()
  await source.rpc('configureWebhook', { projectId, url: endpoint, secret: signingKey })
  const video = await publish(source, projectId, clip)

  const web = dashboard(src)
  const before = readOnly(source)
  await play(video.embed)
  await before.stop(true)
  const checksum = digest(await Bun.file(clip).bytes())
  const snapshot = join(dir, 'snapshot.zip')
  const captured = performance.now()
  source.snapshot(snapshot)
  const rows = tables(snapshot)
  const uploads = rows.get('mediaUploads')!
  const member = rows.get('users')!.find(u => u.subject === 'former')!
  const pending = rows.get('mediaWebhookDeliveries')!
  assert.equal(pending.length, 1)
  assert.equal(pending[0].state, 'pending')
  assert(member && rows.get('memberships')!.some(m => m.userId === member._id && m.projectId === projectId))
  const identity = await generateIdentity()
  const recipient = await identityToRecipient(identity)
  async function seal(name: string, data: Uint8Array) {
    const writer = new Encrypter()
    writer.addRecipient(recipient)
    await Bun.write(join(dir, name + '.age'), await writer.encrypt(data))
  }
  async function open(name: string) {
    const reader = new Decrypter()
    reader.addIdentity(identity)
    return reader.decrypt(await Bun.file(join(dir, name + '.age')).bytes())
  }
  await seal('snapshot', await Bun.file(snapshot).bytes())
  const corrupt = await Bun.file(join(dir, 'snapshot.age')).bytes()
  corrupt[corrupt.length - 1] ^= 1
  const check = new Decrypter()
  check.addIdentity(identity)
  await assert.rejects(check.decrypt(corrupt), 'Modified snapshot must fail authentication')
  for (const upload of uploads) {
    assert.equal(upload.bucket, originals)
    const data = await original(source, upload.objectKey, upload.generation)
    assert.equal(data.length, upload.sizeBytes)
    await seal(upload.assetId, data)
  }
  await Promise.all([snapshot, clip, retire].map(file => rm(file)))

  // The receiver's durable event history survives independently of HLX.
  const db = new Database(join(dir, 'events.sqlite'))
  const receive = receiver(signingKey, db)
  const dispatch = async (s: Sandbox) => {
    const send = (async (url: string, init: RequestInit) => {
      assert.equal(url, endpoint)
      const result = await receive(new Request(url, init))
      assert.equal(result.status, 204)
      return result
    }) as typeof fetch
    assert(await deliverConvexWebhook(s.rpc, send))
    const events = db.query('SELECT id FROM events').all()
    assert.deepEqual(events, [{ id: pending[0].eventId }])
  }
  const reconcile = async (s: Sandbox, changes: { keyId: string; userId: string; assetId: string }) => {
    assert(await s.store.revokeKey(projectId, changes.keyId))
    s.execute('projects:removeMember', { projectId, userId: changes.userId })
    assert(await s.store.deleteAsset(projectId, changes.assetId))
    const job = await s.jobs.claim('cleanup')
    assert(job && job.assetId === changes.assetId)
    await processCleanup(s.jobs, job, s.storage, outputs)
  }
  const changes = { keyId: revoked.id, userId: member._id, assetId: deleted.id }
  await reconcile(source, changes)
  await seal('changes', new TextEncoder().encode(JSON.stringify(changes)))
  await dispatch(source)
  await source.close()
  const started = performance.now()
  const age = seconds(captured)
  console.log('Source stopped. Snapshot age (seconds)', age)
  assert(age <= 86400)
  const target = await sandbox(dst, 'restore', moto)
  const zip = join(dir, 'decrypted.zip')
  await Bun.write(zip, await open('snapshot'))
  target.restore(zip)
  const copy = join(dir, 'comparison.zip')
  target.snapshot(copy)
  assert(isDeepStrictEqual(tables(copy), rows), 'Restored documents differ from the original snapshot')
  console.log('Verified tables', rows.size, 'documents', [...rows.values()].flat().length, 'seconds', seconds(started))

  // A snapshot alone would resurrect both the project key and the deleted embed.
  assert.equal(await target.store.resolveKey(revoked.token), projectId)
  assert(await target.store.publicOutput(deleted.playback))
  await reconcile(target, JSON.parse(new TextDecoder().decode(await open('changes'))))
  const members = target.query('return (await ctx.db.query("memberships").collect()).map(m => m.role)')
  assert.deepEqual(members, ['owner', 'owner'])
  const saved = uploads.find(u => u.assetId === video.id)!
  const output = await target.store.publicOutput(video.playback)
  assert(output && output.projectId === projectId)
  const restored = join(dir, 'restored.mp4')
  const recovered = await open(video.id)
  assert.equal(digest(recovered), checksum)
  await Bun.write(restored, recovered)
  const bytes = await rebuild(target, restored, saved.objectKey, saved.generation, output.prefix)
  assert.deepEqual((await target.storage.list(originals, 'projects/')).keys, [saved.objectKey])
  const objects = await target.storage.list(outputs, 'projects/')
  assert(objects.keys.length && objects.keys.every(key => key.startsWith(output.prefix)))
  assert.equal(objects.bytes! + saved.sizeBytes, bytes)
  // Only the original undelivered event can leave quarantine. Refuse any new work.
  const state = target.query(`return {
    jobs: (await ctx.db.query("mediaJobs").collect()).map(j => j.state),
    deliveries: (await ctx.db.query("mediaWebhookDeliveries").collect()).map(d => [d.eventId, d.state]),
    reserved: (await ctx.db.query("mediaProjectQuotas").collect()).reduce((sum, q) => sum + q.reservedBytes, 0),
    alerts: (await ctx.db.query("mediaAlerts").collect()).filter(a => a.resolvedAt === null).length
  }`)
  assert.deepEqual(state, {
    jobs: ['done', 'done', 'done'], deliveries: [[pending[0].eventId, 'pending']], reserved: 0, alerts: 0,
  })
  await dispatch(target)
  assert.equal(target.query('return (await ctx.db.query("mediaWebhookDeliveries").unique()).state'), 'delivered')
  db.close()
  assert.equal(await target.rpc('hasPending'), false)
  const after = readOnly(target)
  const verify = async () => {
    assert.equal((await read('assets/' + video.id, 200, active.token)).embedUrl, video.embed)
    await read('assets/' + video.id, 401, revoked.token)
    await read('assets/' + video.id, 404, secondary.token)
    await read('assets/' + deleted.id, 404, active.token)
    await read('playbacks/' + deleted.playback, 404)
    assert.equal((await read('limits', 200, active.token)).storageUsedBytes, bytes)
    await play(video.embed)
  }
  await verify()
  const recovery = seconds(started)
  console.log('Recovered in seconds', recovery, 'verified quota bytes', bytes)
  const rollback = performance.now()
  await web.stop(true)
  const fallback = dashboard(previous)
  await verify()
  await fallback.stop(true)
  console.log('Rolled dashboard back to', olderDashboard, 'in seconds', seconds(rollback))
  const current = dashboard(src)
  await verify()
  await current.stop(true)
  await after.stop(true)
  assert(recovery <= 1800)
  console.log('Returned to current dashboard. Recovery checks passed.')
}

process.umask(0o077)
const dir = await mkdtemp(join(tmpdir(), 'hlx-recovery-'))
async function cleanup() {
  await shutdown()
  await rm(dir, { recursive: true, force: true })
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await cleanup()
    process.exit(1)
  })
}
try {
  await exercise(dir)
} finally {
  await cleanup()
}
