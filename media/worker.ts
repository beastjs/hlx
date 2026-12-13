import { file, Glob } from 'bun'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { InvalidVideo, transcode } from '../spike/transcode'
import type { JobStore, MediaJob, TranscodeResult } from './jobs'
import type { ProjectCapacity } from './quota'
import type { R2Storage } from './r2'

const maxAttempts = 3
const concurrentObjects = 8

// Stop taking work on the first failure. Wait for every request already in
// flight before removing files, cleaning a prefix or settling a reservation.
async function processObjects<T>(items: T[], operation: (item: T) => Promise<void>) {
  let next = 0
  let failed = false
  async function run() {
    while (!failed && next < items.length) {
      try {
        await operation(items[next++]!)
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  const workers = Array.from({ length: Math.min(items.length, concurrentObjects) }, run)
  const failure = (await Promise.allSettled(workers)).find(result => result.status === 'rejected')
  if (failure) throw failure.reason
}

export function mediaContentType(key: string) {
  if (key.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl'
  if (key.endsWith('.jpg')) return 'image/jpeg'
  return 'video/mp4'
}

export async function deletePrefix(
  storage: Pick<R2Storage, 'list' | 'delete'>, bucket: string, prefix: string, signal?: AbortSignal,
) {
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await storage.list(bucket, prefix, cursor)
    await processObjects(page.keys, async key => {
      signal?.throwIfAborted()
      if (key.startsWith(prefix)) await storage.delete(bucket, key)
    })
    cursor = page.nextPageToken
  } while (cursor)
}

export function outputPrefix(job: MediaJob) {
  return `projects/${job.projectId}/assets/${job.assetId}/attempts/${job.id}-${job.attempt}/`
}

function maintainLease(jobs: JobStore, job: MediaJob) {
  const controller = new AbortController()
  const heartbeat = setInterval(() => {
    void jobs.renew(job).then(ok => { if (!ok) controller.abort() }).catch(() => controller.abort())
  }, 10_000)
  return { controller, stop: () => clearInterval(heartbeat) }
}

export async function processCleanup(
  jobs: JobStore, job: MediaJob, storage: Pick<R2Storage, 'list' | 'delete' | 'abortMultipart'>,
  outputBucket: string,
) {
  const { controller: lease, stop } = maintainLease(jobs, job)
  let success = false
  try {
    if (job.bucket && job.objectKey) {
      if (job.multipartId && !job.generation) await storage.abortMultipart(job.bucket, job.objectKey, job.multipartId)
      lease.signal.throwIfAborted()
      await storage.delete(job.bucket, job.objectKey, job.generation ?? undefined)
    }
    await deletePrefix(storage, outputBucket, `projects/${job.projectId}/assets/${job.assetId}/attempts/`, lease.signal)
    success = !lease.signal.aborted
  } catch {
    console.warn('Media cleanup failed and may be retried.')
  } finally {
    stop()
  }
  await jobs.finishCleanup(job, success)
}

export async function processTranscode(
  jobs: JobStore,
  job: MediaJob,
  storage: Pick<R2Storage, 'read' | 'write' | 'list' | 'delete'>,
  outputBucket: string,
  capacity: ProjectCapacity,
  encode = transcode,
) {
  const directory = await mkdtemp(join(tmpdir(), 'hlx-worker-'))
  const prefix = outputPrefix(job)
  const { controller: lease, stop } = maintainLease(jobs, job)

  let outcome: TranscodeResult
  let reserved = false
  let writeUncertain = false
  try {
    if (job.attempt > maxAttempts) throw new Error('Processing attempts exhausted.')
    if (!job.bucket || !job.objectKey || !job.generation) throw new InvalidVideo('The uploaded source is missing.')
    const download = AbortSignal.any([lease.signal, AbortSignal.timeout(5 * 60_000)])
    const response = await storage.read(job.bucket, job.objectKey, job.generation, download)
    if (!response?.body) throw new InvalidVideo('The uploaded source is missing.')
    const source = join(directory, 'source.mp4')
    const output = join(directory, 'media')
    // Bun and Node declare different extensions on this WHATWG stream.
    const stream = response.body as unknown as Parameters<typeof Readable.fromWeb>[0]
    await pipeline(Readable.fromWeb(stream), createWriteStream(source), { signal: download })
    await encode(source, output, lease.signal)
    const files: { entry: string; body: Blob }[] = []
    for await (const entry of new Glob('**/*').scan({ cwd: output, onlyFiles: true })) {
      files.push({ entry, body: file(join(output, entry)) })
    }
    const bytes = files.reduce((total, { body }) => total + body.size, 0)
    const reservation = await capacity.reserve(job.projectId, reading => jobs.reserveOutput(job, bytes, reading))
    if (reservation.kind === 'lease_lost') lease.abort()
    reserved = reservation.kind === 'accepted'
    lease.signal.throwIfAborted()
    if (reservation.kind === 'storage_limit') {
      outcome = { state: 'failed', reason: 'The encoded video would exceed this project’s storage limit.' }
    } else {
      if (!reserved) throw new Error('Unexpected output reservation result.')
      await processObjects(files, async ({ entry, body }) => {
        lease.signal.throwIfAborted()
        try {
          await storage.write(outputBucket, `${prefix}${entry}`, body, mediaContentType(entry), lease.signal)
        } catch (error) {
          // A successful sibling must never clear another PUT's uncertain result.
          writeUncertain = true
          throw error
        }
      })
      lease.signal.throwIfAborted()
      outcome = { state: 'ready', prefix }
    }
  } catch (reason) {
    outcome = reason instanceof InvalidVideo
      ? { state: 'failed', reason: reason.message }
      : job.attempt >= maxAttempts ? { state: 'failed', reason: 'The video could not be processed after retries.' }
        : { state: 'queued' }
  } finally {
    stop()
    await rm(directory, { recursive: true, force: true })
  }

  const kept = !lease.signal.aborted && await jobs.finishTranscode(job, outcome) && outcome.state === 'ready'
  // A reported database error can leave a commit result uncertain. Only clean after a definite outcome.
  if (kept) {
    for (let attempt = 1; attempt < job.attempt; attempt++) {
      const earlier = { ...job, attempt }
      try {
        await deletePrefix(storage, outputBucket, outputPrefix(earlier))
        await jobs.releaseOutput(earlier)
      } catch { console.warn('An earlier processing attempt could not be cleaned up.') }
    }
  } else if (reserved) {
    try {
      await deletePrefix(storage, outputBucket, prefix)
      // A lost write response can precede a successful R2 commit. Retain the hold until later cleanup.
      if (!writeUncertain) await jobs.releaseOutput(job)
    } catch { console.warn('An incomplete output could not be cleaned up.') }
  }
}

