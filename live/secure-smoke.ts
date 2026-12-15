import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { broadcast, startRelay } from './relay'
import { secureIngest, verifyListener } from './tls'

const password = 'hlx_live_' + randomBytes(32).toString('hex')
const playbackId = randomBytes(16).toString('hex')
const hash = createHash('sha256').update(password).digest('hex')
const key = playbackId + '?user=encoder&pass=' + password
const dir = await mkdtemp(join(tmpdir(), 'hlx-rtmps-'))
const ca = join(dir, 'ca.pem')
const server = 'rtmps://127.0.0.1:8443/live'
const temporary = new Set<ReturnType<typeof broadcast>>()

function send(streamKey: string, url = server) {
  const encoder = broadcast(streamKey, { server: url, ca })
  temporary.add(encoder)
  return encoder
}

async function rejected(encoder: ReturnType<typeof broadcast>) {
  for (let i = 0; i < 80 && encoder.exitCode === null; i++) await Bun.sleep(100)
  assert(encoder.exitCode !== null && encoder.exitCode !== 0, 'Publisher did not disconnect.')
}

async function exercise() {
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' })
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=HLX temporary CA',
    '-keyout', 'ca.key', '-out', 'ca.pem', '-addext', 'basicConstraints=critical,CA:TRUE')
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=ingest.test', '-keyout', 'server.key', '-out', 'server.csr')
  await writeFile(join(dir, 'ext'), 'subjectAltName=DNS:ingest.test,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '1', '-extfile', 'ext', '-out', 'server.pem')
  const env = { HLX_LIVE_INGEST_URL: 'rtmps://ingest.test:8443/live', HLX_LIVE_RTMPS_BIND: '127.0.0.1:8443',
    HLX_LIVE_TLS_CERT: join(dir, 'server.pem'), HLX_LIVE_TLS_KEY: join(dir, 'server.key') }
  const tls = secureIngest(env)
  assert.throws(() => secureIngest({ ...env, HLX_LIVE_TLS_KEY: join(dir, 'ca.key') }), /do not match/)
  assert.throws(() => secureIngest({ ...env, HLX_LIVE_INGEST_URL: 'rtmps://wrong.test/live' }), /hostname/)
  const root = await readFile(ca)
  let valid = true
  let attempts = 0
  let renewals = 0
  let session = ''
  const relay = await startRelay(async ({ playbackId: id, operation, connectionId }) => {
    if (id !== playbackId) return false
    if (operation.kind === 'begin') {
      attempts++
      if (!valid || operation.keyHash !== hash || session) return false
      session = connectionId
      return true
    }
    if (connectionId !== session) return false
    if (operation.kind === 'end') session = ''
    else renewals++
    return valid
  }, tls, root)
  try {
    await assert.rejects(verifyListener(tls))
    await assert.rejects(verifyListener({ ...tls, hostname: 'wrong.test' }, root))
    await rejected(send(key, server.replace('rtmps:', 'rtmp:')))
    assert.equal(attempts, 0)
    await rejected(send(key.replace(password, 'hlx_live_' + '0'.repeat(64))))
    assert.equal(attempts, 1)
    console.log('Verified the temporary CA and hostname. Rejected untrusted TLS, plaintext and an invalid stream key.')
    const encoder = send(key)
    for (let i = 0; i < 100 && !renewals && encoder.exitCode === null; i++) await Bun.sleep(100)
    assert(renewals && (await relay.status(playbackId)).startedAt, 'RTMPS session did not renew.')
    const url = (await relay.status(playbackId)).manifestUrl
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
    assert(response.ok && (await response.text()).includes('#EXT-X-STREAM-INF:'))
    const decoder = Bun.spawn(['ffmpeg', '-nostdin', '-loglevel', 'error', '-i', url,
      '-map', '0:v', '-frames:v', '10', '-f', 'null', '-'],
    { signal: AbortSignal.timeout(20_000), stdout: 'ignore', stderr: 'ignore' })
    assert.equal(await decoder.exited, 0, 'HLS decode failed.')
    assert.equal(encoder.exitCode, null)
    console.log('Decoded HLS during the encrypted broadcast.')
    valid = false
    const start = Date.now()
    await rejected(encoder)
    console.log('Revoked RTMPS publisher disconnected in', Date.now() - start, 'ms.')
    await rejected(send(key))
    assert.equal((await relay.status(playbackId)).startedAt, null)
    assert.equal(attempts, 3)
    console.log('Reconnection with the revoked key was denied.')
  } finally { await relay.stop() }
}

try { await exercise() }
finally {
  for (const child of temporary) if (child.exitCode === null) child.kill()
  await Promise.all([...temporary].map(child => child.exited))
  await rm(dir, { recursive: true, force: true })
}
