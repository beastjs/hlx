import { serve, sleep, which } from 'bun'
import { createHmac } from 'node:crypto'
import { createMediaRoutes } from './api'
import { createConvexJobs, createConvexStore, createMediaRpc, type MediaRpc } from './convex-store'
import { createDashboardIdentity } from './identity'
import { createPlayback } from './playback'
import { createProjectCapacity } from './quota'
import { createR2 } from './r2'
import { createR2Ingest, r2PartBytes } from './r2-ingest'
import { processCleanup, processTranscode } from './worker'
import type { JobStore, MediaJob } from './jobs'
import { checkRunner } from './preflight'
import { isEdgeRequest } from './edge-headers'

function required(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Set ${name} for the media container.`)
  return value
}

export async function deliverConvexWebhook(rpc: MediaRpc, send = fetch) {
  const job = await rpc<{ eventId: string; attempt: number; url: string; secret: string; body: string } | null>('claimWebhook')
  if (!job) return false
  let status: number | null = null
  if (job.attempt <= 6) {
    const timestamp = Math.floor(Date.now() / 1000)
    const signature = createHmac('sha256', job.secret).update(`${timestamp}.${job.body}`).digest('hex')
    try {
      const result = await send(job.url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        body: job.body, headers: { 'Content-Type': 'application/json', 'HLX-Signature': `t=${timestamp},v1=${signature}` } })
      status = result.status
      await result.body?.cancel()
    } catch {
      // A connection failure is retried without changing the event body.
    }
  }
  const transient = status === null || status === 408 || status === 429 || status >= 500
  const outcome = status !== null && status >= 200 && status < 300 ? 'delivered'
    : transient && job.attempt < 6 ? 'retry' : 'failed'
  await rpc('finishWebhook', { eventId: job.eventId, attempt: job.attempt, status, outcome })
  return true
}

// One poller per kind keeps idle traffic independent of available slots.
// A claimed job runs immediately and owns its lease until it settles.
export async function runMediaQueue(
  jobs: Pick<JobStore, 'claim'>, kind: 'cleanup' | 'transcode',
  processJob: (job: MediaJob) => Promise<void>, stopping: () => boolean,
) {
  const slots = kind === 'cleanup' ? 1 : 2
  const active = new Set<Promise<void>>()
  while (!stopping()) {
    if (active.size >= slots) {
      await Promise.race(active)
      continue
    }
    try {
      const job = await jobs.claim(kind)
      if (!job) {
        await sleep(2000)
        continue
      }
      const task = processJob(job).catch(() => {
        console.error(`A ${kind} job could not finish. It can be reclaimed after its lease.`)
      }).finally(() => active.delete(task))
      active.add(task)
    } catch {
      console.error(`Could not claim a ${kind} job. Retrying shortly.`)
      await sleep(3000)
    }
  }
  await Promise.all(active)
}

if (import.meta.main) {
  checkRunner(process.env, process.argv.includes('--production'))
  const rpc = createMediaRpc(required('CONVEX_SITE_URL'), required('HLX_MEDIA_SERVICE_TOKEN'))
  if (process.argv[2] === 'configure-webhook') {
    const projectId = required('HLX_WEBHOOK_PROJECT_ID')
    const url = new URL(required('HLX_WEBHOOK_URL'))
    const secret = required('HLX_WEBHOOK_SECRET')
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || Buffer.byteLength(secret) < 32) {
      throw new Error('Use an HTTPS webhook URL and signing secret of at least 32 bytes.')
    }
    await rpc('configureWebhook', { projectId, url: url.href, secret })
    console.log('Project webhook configured.')
  } else {
    const appOrigin = new URL(required('HLX_APP_ORIGIN')).origin
    const mediaOrigin = new URL(required('HLX_MEDIA_PUBLIC_ORIGIN')).origin
    const sourceBucket = required('HLX_SOURCE_BUCKET')
    const outputBucket = required('HLX_OUTPUT_BUCKET')
    const storage = createR2(required('HLX_R2_ENDPOINT'), required('HLX_R2_ACCESS_KEY_ID'), required('HLX_R2_SECRET_ACCESS_KEY'),
      [sourceBucket, outputBucket])
    const store = createConvexStore(rpc, appOrigin)
    const jobs = createConvexJobs(rpc)
    const capacity = createProjectCapacity(rpc, storage, [sourceBucket, outputBucket])
    const identifyDashboard = createDashboardIdentity(required('FIREBASE_PROJECT_ID'), required('CONVEX_URL'))
    const ingest = createR2Ingest(store, storage, sourceBucket, mediaOrigin, capacity)
    const edgeToken = process.env.HLX_EDGE_METADATA_TOKEN?.trim()
    const playback = createPlayback(store, storage, { bucket: outputBucket, mediaOrigin, secret: required('HLX_PLAYBACK_SECRET') })
    if (!which('ffmpeg') || !which('ffprobe')) throw new Error('Install FFmpeg and FFprobe for the media container.')

    const server = serve({
      hostname: process.env.HLX_MEDIA_HOST ?? '127.0.0.1', port: Number(process.env.HLX_MEDIA_PORT ?? 3050),
      maxRequestBodySize: r2PartBytes,
      routes: {
        ...createMediaRoutes(store, identifyDashboard, appOrigin, ingest, playback,
          projectId => rpc('projectMetrics', { projectId }), capacity.usage, mediaOrigin),
        '/internal/health': { GET: () => new Response(null, { status: 204 }) },
        '/internal/edge-delivery': {
          POST: async request => {
            if (!isEdgeRequest(request, edgeToken)) return new Response(null, { status: 401 })
            const body = await request.json().catch(() => null) as { playbackId?: unknown; bytes?: unknown } | null
            if (typeof body?.playbackId !== 'string' || !/^[a-f0-9-]{36}$/i.test(body.playbackId) ||
                typeof body.bytes !== 'number' || !Number.isSafeInteger(body.bytes) || body.bytes < 1) {
              return new Response(null, { status: 400 })
            }
            const asset = await store.publicOutput(body.playbackId)
            if (asset) await store.recordPlayback(asset.projectId, 0, 0, body.bytes)
            return new Response(null, { status: 204 })
          },
        },
      },
      fetch: playback.media,
    })
    console.log(`HLX media container listening on port ${server.port}`)
    let stopping = false
    process.on('SIGINT', () => { stopping = true })
    process.on('SIGTERM', () => { stopping = true })

    async function webhookLoop() {
      while (!stopping) {
        try { if (!await deliverConvexWebhook(rpc)) await sleep(2000) }
        catch { console.error('Webhook dispatch failed. The delivery can be retried.'); await sleep(3000) }
      }
    }

    await Promise.all([
      runMediaQueue(jobs, 'cleanup', job => processCleanup(jobs, job, storage, outputBucket), () => stopping),
      runMediaQueue(jobs, 'transcode', job => processTranscode(jobs, job, storage, outputBucket, capacity), () => stopping),
      webhookLoop(),
    ])
    await server.stop(true)
  }
}
