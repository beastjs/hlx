import { file, Glob, sleep, SQL, which, write } from 'bun'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InvalidVideo, transcode } from '../spike/transcode'
import { createJobStore, type MediaJob } from './jobs'
import { createStorage, type MediaStorage } from './storage'

const maxAttempts = 3

export function mediaContentType(key: string) {
  if (key.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl'
  if (key.endsWith('.jpg')) return 'image/jpeg'
  return 'video/mp4'
}

export async function deletePrefix(storage: Pick<MediaStorage, 'list' | 'delete'>, bucket: string, prefix: string) {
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
  jobs: ReturnType<typeof createJobStore>, job: MediaJob, storage: Pick<MediaStorage, 'list' | 'delete'>, outputBucket: string,
) {
  const heartbeat = setInterval(() => { void jobs.renew(job).catch(() => undefined) }, 10_000)
  let success = false
  try {
    if (job.bucket && job.objectKey) await storage.delete(job.bucket, job.objectKey, job.generation ?? undefined)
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
  jobs: ReturnType<typeof createJobStore>,
  job: MediaJob,
  storage: Pick<MediaStorage, 'read' | 'write' | 'list' | 'delete'>,
  outputBucket: string,
) {
  const directory = await mkdtemp(join(tmpdir(), 'hlx-worker-'))
  const prefix = outputPrefix(job)
  const lease = new AbortController()
  const heartbeat = setInterval(() => {
    void jobs.renew(job).then(ok => { if (!ok) lease.abort() }).catch(() => lease.abort())
  }, 10_000)

  let outcome: Parameters<typeof jobs.finishTranscode>[1]
  try {
    if (job.attempt > maxAttempts) throw new Error('Processing attempts exhausted.')
    if (!job.bucket || !job.objectKey || !job.generation) throw new InvalidVideo('The uploaded source is missing.')
    const response = await storage.read(job.bucket, job.objectKey, job.generation, lease.signal)
    if (!response) throw new InvalidVideo('The uploaded source is missing.')
    const source = join(directory, 'source.mp4')
    const output = join(directory, 'media')
    await write(source, response)
    await transcode(source, output, lease.signal)
    for await (const entry of new Glob('**/*').scan({ cwd: output, onlyFiles: true })) {
      lease.signal.throwIfAborted()
      await storage.write(outputBucket, `${prefix}${entry}`, file(join(output, entry)), mediaContentType(entry), lease.signal)
    }
    outcome = { state: 'ready', prefix }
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
      await deletePrefix(storage, outputBucket, outputPrefix({ ...job, attempt })).catch(() => {
        console.warn('An earlier processing attempt could not be cleaned up.')
      })
    }
  } else {
    await deletePrefix(storage, outputBucket, prefix).catch(() => console.warn('An incomplete output could not be cleaned up.'))
  }
}

if (import.meta.main) {
  const connection = process.env.HLX_MEDIA_DATABASE_URL
  const outputBucket = process.env.HLX_OUTPUT_BUCKET
  if (!connection || !outputBucket) throw new Error('Set HLX_MEDIA_DATABASE_URL and HLX_OUTPUT_BUCKET for the media worker.')
  if (!which('ffmpeg') || !which('ffprobe')) throw new Error('Install FFmpeg and FFprobe for the media worker.')
  const sql = new SQL(connection)
  const jobs = createJobStore(sql)
  const storage = createStorage()
  let stopping = false
  process.on('SIGTERM', () => { stopping = true })
  process.on('SIGINT', () => { stopping = true })
  while (!stopping) {
    try {
      const cleanup = await jobs.claim('cleanup')
      if (cleanup) await processCleanup(jobs, cleanup, storage, outputBucket)
      const transcodeJob = await jobs.claim('transcode')
      if (transcodeJob) await processTranscode(jobs, transcodeJob, storage, outputBucket)
      if (!cleanup && !transcodeJob) await sleep(1000)
    } catch {
      console.error('Media worker failed to complete a job. Expired jobs can be reclaimed.')
      await sleep(2000)
    }
  }
  await sql.close()
}
