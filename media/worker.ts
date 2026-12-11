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

export function mediaContentType(key: string) {
  if (key.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl'
  if (key.endsWith('.jpg')) return 'image/jpeg'
  return 'video/mp4'
}

export async function deletePrefix(storage: Pick<R2Storage, 'list' | 'delete'>, bucket: string, prefix: string) {
  let cursor: string | undefined
  do {
    const page = await storage.list(bucket, prefix, cursor)
    for (const key of page.keys) {
      if (key.startsWith(prefix)) await storage.delete(bucket, key)
    }
    cursor = page.nextPageToken
  } while (cursor)
}

export function outputPrefix(job: MediaJob) {
  return `projects/${job.projectId}/assets/${job.assetId}/attempts/${job.id}-${job.attempt}/`
}

export async function processCleanup(
  jobs: JobStore, job: MediaJob, storage: Pick<R2Storage, 'list' | 'delete' | 'abortMultipart'>,
  outputBucket: string,
) {
  const heartbeat = setInterval(() => { void jobs.renew(job).catch(() => undefined) }, 10_000)
  let success = false
  try {
    if (job.bucket && job.objectKey) {
      if (job.multipartId && !job.generation) await storage.abortMultipart(job.bucket, job.objectKey, job.multipartId)
      await storage.delete(job.bucket, job.objectKey, job.generation ?? undefined)
    }
    await deletePrefix(storage, outputBucket, `projects/${job.projectId}/assets/${job.assetId}/attempts/`)
    success = true
  } catch {
    console.warn('Media cleanup failed and may be retried.')
  } finally {
    clearInterval(heartbeat)
  }
  await jobs.finishCleanup(job, success)
}

export async function processTranscode(
  jobs: JobStore,
  job: MediaJob,
  storage: Pick<R2Storage, 'read' | 'write' | 'list' | 'delete'>,
  outputBucket: string,
  capacity: ProjectCapacity,
) {
  const directory = await mkdtemp(join(tmpdir(), 'hlx-worker-'))
  const prefix = outputPrefix(job)
  const lease = new AbortController()
  const heartbeat = setInterval(() => {
    void jobs.renew(job).then(ok => { if (!ok) lease.abort() }).catch(() => lease.abort())
  }, 10_000)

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
    await transcode(source, output, lease.signal)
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
      for (const { entry, body } of files) {
        lease.signal.throwIfAborted()
        writeUncertain = true
        await storage.write(outputBucket, `${prefix}${entry}`, body, mediaContentType(entry), lease.signal)
        writeUncertain = false
      }
      outcome = { state: 'ready', prefix }
    }
  } catch (reason) {
    outcome = reason instanceof InvalidVideo
      ? { state: 'failed', reason: reason.message }
      : job.attempt >= maxAttempts ? { state: 'failed', reason: 'The video could not be processed after retries.' }
        : { state: 'queued' }
  } finally {
    clearInterval(heartbeat)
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

