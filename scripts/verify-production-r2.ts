import { createHash, randomUUID } from 'node:crypto'
import { constants, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { production } from '../media/deployment'
import { createR2, type R2Storage } from '../media/r2'

const media = [production.originals, production.renditions]
const excluded = [production.backups, 'hlx-staging-originals', 'hlx-staging-renditions', 'hlx-staging-convex-backups']

export async function verifyStorage(storage: Pick<R2Storage, 'list' | 'write' | 'read' | 'head' | 'delete'>,
  probe: Pick<R2Storage, 'list'>, report: (message: string) => void) {
  const prefix = 'hlx-isolation-check/' + randomUUID() + '/'
  const key = prefix + 'probe.txt'
  // Require a denial from R2 itself before attempting any writes.
  for (const bucket of excluded) {
    try {
      await probe.list(bucket, prefix)
    } catch (error) {
      const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } }
      if (failure?.name !== 'AccessDenied' || failure.$metadata?.httpStatusCode !== 403) throw error
      report(bucket + ' returned 403 AccessDenied')
      continue
    }
    throw new Error('Unexpected list permission on ' + bucket)
  }

  for (const bucket of media) {
    const contents = randomUUID()
    report('Testing ' + bucket + '/' + key)
    // The runner uses If-None-Match: *. Never delete after a rejected write.
    await storage.write(bucket, key, new Blob([contents]), 'text/plain')
    try {
      const object = await storage.head(bucket, key)
      if (object?.size !== contents.length) throw new Error('Size mismatch')
      const response = await storage.read(bucket, key, object.etag)
      if (await response?.text() !== contents) throw new Error('Readback mismatch')
      const listing = await storage.list(bucket, prefix)
      if (listing.keys.length !== 1 || listing.keys[0] !== key) throw new Error('Listing mismatch')
    } finally {
      await storage.delete(bucket, key)
    }
    if (await storage.head(bucket, key) || (await storage.list(bucket, prefix)).keys.length) {
      throw new Error('Cleanup incomplete')
    }
    report(bucket + ' passed write, read, list and cleanup')
  }
}

async function readCredentials() {
  const file = await open(join(homedir(), '.config/hlx/production-r2.env'), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) throw new Error('Unsafe file')
    return parseEnv(await file.readFile('utf8'))
  } finally {
    await file.close()
  }
}

async function main() {
  const env = await readCredentials()
  const id = env.HLX_R2_ACCESS_KEY_ID
  const secret = env.HLX_R2_SECRET_ACCESS_KEY
  if (!id || !secret || !/^[a-f0-9]{32}$/.test(id) || !/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid credentials')
  const fingerprint = createHash('sha256').update(id).digest('hex')
  if (production.r2AccessIdSha256 && production.r2AccessIdSha256 !== fingerprint && !process.argv.includes('--candidate')) {
    console.error('Access ID differs from the production pin. Use --candidate only when verifying a replacement.')
    process.exitCode = 1
    return
  }
  const storage = createR2(production.endpoint, id, secret, media)
  const probe = createR2(production.endpoint, id, secret, excluded)
  await verifyStorage(storage, probe, console.log)
  console.log('Verified access ID SHA-256', fingerprint)
}

if (import.meta.main) {
  try { await main() }
  catch {
    // SDK errors can include request details. Never print the raw exception.
    console.error('R2 verification failed. Check the private credential file, bucket permissions and any reported probe key.')
    process.exitCode = 1
  }
}
