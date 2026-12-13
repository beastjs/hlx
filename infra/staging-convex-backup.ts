import { Encrypter } from 'age-encryption'
import { jsonToConvex, type JSONValue } from 'convex/values'

type Env = {
  BACKUPS: R2Bucket
  HLX_BACKUP_AGE_RECIPIENT: string
  CONVEX_DEPLOY_KEY: string
}

type Snapshot = { id: string; state: string; startedAt?: bigint }

const source = 'https://wooden-sockeye-108.convex.cloud'
const prefix = 'convex/staging/'
const snapshotTimeoutMs = 4 * 60_000

function manilaDay(timestamp: number) {
  // Manila uses UTC+08:00 year-round.
  return new Date(timestamp + 8 * 60 * 60_000).toISOString().slice(0, 10)
}

function convexRequest(key: string, path: string, options: RequestInit = {}, timeoutMs = 20_000) {
  const headers = new Headers(options.headers)
  headers.set('Authorization', `Convex ${key}`)
  return fetch(new URL(path, source), { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
}

// Use the snapshot endpoints and encoded system query from the Convex CLI.
async function latestSnapshot(key: string): Promise<Snapshot | null> {
  const response = await convexRequest(key, '/api/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '_system/cli/exports:getLatest', format: 'convex_encoded_json', args: [{}] }),
  })
  if (!response.ok) throw new Error(`Could not read Convex snapshot state (HTTP ${response.status}).`)
  const result = await response.json<{ status: string; value: JSONValue }>()
  if (result.status !== 'success') throw new Error('Convex rejected the snapshot state query.')
  const snapshot = jsonToConvex(result.value)
  if (snapshot === null) return null
  if (typeof snapshot !== 'object' || !('_id' in snapshot) || !('state' in snapshot) ||
    typeof snapshot._id !== 'string' || typeof snapshot.state !== 'string') {
    throw new Error('Convex returned an invalid snapshot state.')
  }
  return { id: snapshot._id, state: snapshot.state, startedAt: typeof snapshot.start_ts === 'bigint' ? snapshot.start_ts : undefined }
}

async function requestSnapshot(key: string, day: string) {
  const previous = await latestSnapshot(key)
  let previousId = previous?.id
  const response = await convexRequest(key, '/api/export/request/zip?includeStorage=false', { method: 'POST' })
  if (response.ok) {
    await response.body?.cancel()
  } else {
    const error = await response.json<{ code?: string }>().catch(() => null)
    if (error?.code !== 'ExportInProgress') throw new Error(`Convex could not start an export (HTTP ${response.status}).`)
    // A concurrent operator export can serve this backup if it belongs to the same day.
    previousId = undefined
  }

  const deadline = Date.now() + snapshotTimeoutMs
  while (Date.now() < deadline) {
    const current = await latestSnapshot(key)
    if (current && current.id !== previousId) {
      if (current.state === 'failed' || current.state === 'canceled') throw new Error(`Convex snapshot ${current.state}.`)
      if (current.state === 'completed' && current.startedAt !== undefined) {
        if (manilaDay(Number(current.startedAt / 1_000_000n)) !== day) throw new Error('The Convex snapshot belongs to a different backup day.')
        return current.startedAt.toString()
      }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 5000))
  }
  throw new Error('Convex did not finish the snapshot within the backup window.')
}

async function storeEncryptedSnapshot(env: Env, key: string, snapshot: string, scheduledAt: string) {
  const response = await convexRequest(env.CONVEX_DEPLOY_KEY, `/api/export/zip/${snapshot}`, {}, 8 * 60_000)
  const sourceBytes = Number(response.headers.get('Content-Length'))
  if (!response.ok || !response.body || response.headers.get('Content-Type')?.split(';')[0] !== 'application/zip' ||
    !Number.isSafeInteger(sourceBytes) || sourceBytes < 22) {
    await response.body?.cancel()
    throw new Error(`Convex did not return a ZIP with a known length (HTTP ${response.status}).`)
  }

  const encrypter = new Encrypter()
  encrypter.addRecipient(env.HLX_BACKUP_AGE_RECIPIENT)
  const encrypted = await encrypter.encrypt(response.body)
  const stream = new FixedLengthStream(encrypted.size(sourceBytes))
  const transfer = new AbortController()
  const piping = encrypted.pipeTo(stream.writable, { signal: transfer.signal }).catch(error => {
    if (!transfer.signal.aborted) throw error
  })
  const upload = env.BACKUPS.put(key, stream.readable, {
    onlyIf: { etagDoesNotMatch: '*' },
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: { snapshot, scheduledAt, sourceBytes: String(sourceBytes) },
  }).then(object => {
    if (!object) transfer.abort()
    return object
  }, error => {
    transfer.abort()
    throw error
  })
  const [object] = await Promise.all([upload, piping])
  return object
}

// Use snapshot time, since copying an old archive can refresh the R2 upload time.
async function backupFresh(bucket: R2Bucket, now: number) {
  const dayMs = 86_400_000
  for (const day of [manilaDay(now), manilaDay(now - dayMs)]) {
    const object = await bucket.head(prefix + day + '.zip.age')
    if (!object) continue
    const snapshot = object.customMetadata?.snapshot
    const bytes = Number(object.customMetadata?.sourceBytes)
    if (!snapshot || !/^\d{18,20}$/.test(snapshot) || !Number.isSafeInteger(bytes) ||
      bytes < 22 || object.size <= bytes) return false
    const started = Number(BigInt(snapshot) / 1_000_000n)
    return manilaDay(started) === day && started <= now && now - started <= dayMs + 15 * 60_000
  }
  return false
}

export default {
  async fetch(request, env) {
    const headers = { 'Cache-Control': 'no-store' }
    if (new URL(request.url).pathname !== '/freshness') return new Response(null, { status: 404, headers })
    if (request.method !== 'GET') return new Response(null, { status: 405, headers })
    const fresh = await backupFresh(env.BACKUPS, Date.now()).catch(() => false)
    return new Response(null, { status: fresh ? 204 : 503, headers })
  },

  async scheduled(controller, env) {
    const day = manilaDay(controller.scheduledTime)
    const key = `${prefix}${day}.zip.age`
    if (await env.BACKUPS.head(key)) return

    const snapshot = await requestSnapshot(env.CONVEX_DEPLOY_KEY, day)
    const object = await storeEncryptedSnapshot(env, key, snapshot, new Date(controller.scheduledTime).toISOString())
    if (object) console.log('Encrypted Convex staging backup stored.', { key, snapshot, bytes: object.size })
  },
} satisfies ExportedHandler<Env>
