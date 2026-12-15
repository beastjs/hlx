import { checkBackend } from '../media/deployment'
import { ingestUrl } from '../live/ingest'
import { httpRouter } from 'convex/server'
import { internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import { httpAction } from './_generated/server'

const queries = {
  privateOutput: internal.mediaAssets.privateOutput,
  publicOutput: internal.mediaAssets.publicOutput,
  listAssets: internal.mediaAssets.listAssets,
  getAsset: internal.mediaAssets.assetById,
  resolveKey: internal.mediaAssets.resolveKey,
  awaitingUpload: internal.mediaUploads.awaitingUpload,
  deletedUpload: internal.mediaUploads.deletedUpload,
  getUpload: internal.mediaUploads.getUpload,
  getUploadParts: internal.mediaUploads.getUploadParts,
  hasPending: internal.mediaJobs.hasPending,
  quotaSnapshot: internal.mediaQuotas.snapshot,
}

const mutations = {
  recordPlayback: internal.mediaAssets.recordPlayback,
  issueKey: internal.mediaAssets.issueKey,
  revokeKey: internal.mediaAssets.revokeKey,
  publishAsset: internal.mediaAssets.publishAsset,
  unpublishAsset: internal.mediaAssets.unpublishAsset,
  deleteAsset: internal.mediaAssets.deleteAsset,
  createUpload: internal.mediaUploads.createUpload,
  preparePart: internal.mediaUploads.preparePart,
  recordPart: internal.mediaUploads.recordPart,
  finishUpload: internal.mediaUploads.finishUpload,
  claimJob: internal.mediaJobs.claimJob,
  renewJob: internal.mediaJobs.renewJob,
  finishCleanup: internal.mediaJobs.finishCleanup,
  finishTranscode: internal.mediaJobs.finishTranscode,
  reserveOutput: internal.mediaQuotas.reserveOutput,
  releaseOutput: internal.mediaQuotas.releaseOutput,
  configureWebhook: internal.mediaWebhooks.configureWebhook,
}

function reply(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } })
}

function matchesToken(supplied: string, configured: string) {
  if (supplied.length !== configured.length) return false
  let difference = 0
  for (let index = 0; index < configured.length; index++) difference |= supplied.charCodeAt(index) ^ configured.charCodeAt(index)
  return difference === 0
}

const http = httpRouter()
// The relay can only start, renew or end publishing sessions. It has no media store access.
const liveSession = httpAction(async (ctx, request) => {
  const token = process.env.HLX_LIVE_RELAY_TOKEN
  if (!checkBackend(process.env) || !token || !/^[a-f0-9]{64}$/.test(token) || token === process.env.HLX_MEDIA_SERVICE_TOKEN) {
    return reply(false, 503)
  }
  if (!matchesToken(request.headers.get('Authorization') ?? '', 'Bearer ' + token)) return reply(false, 401)
  // Check the advertised endpoint at startup and on every session renewal.
  try {
    if (ingestUrl(process.env.HLX_LIVE_INGEST_URL) !== request.headers.get('HLX-Live-Ingest')) return reply(false, 409)
  } catch { return reply(false, 503) }
  if (request.method === 'GET') return reply(true)
  const input = await request.json().catch(() => null)
  if (!input || typeof input !== 'object' || Array.isArray(input)) return reply(false, 400)
  return reply(await ctx.runMutation(internal.liveChannels.session, input))
})
http.route({ path: '/live/session', method: 'GET', handler: liveSession })
http.route({ path: '/live/session', method: 'POST', handler: liveSession })

http.route({
  path: '/media/store',
  method: 'POST',
  handler: httpAction(async (ctx, request) => {
    const configured = process.env.HLX_MEDIA_SERVICE_TOKEN
    if (!checkBackend(process.env) || !configured || configured.length < 32) return reply({ error: 'Media storage is not configured.' }, 503)
    const supplied = /^Bearer ([^\s,]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1]
    if (!supplied || !matchesToken(supplied, configured)) return reply({ error: 'Invalid service credential.' }, 401)

    const body = await request.json().catch(() => null) as { op?: unknown; args?: unknown } | null
    if (typeof body?.op !== 'string' || !body.args || typeof body.args !== 'object' || Array.isArray(body.args)) {
      return reply({ error: 'Expected an operation and its arguments.' }, 400)
    }
    const { op, args } = body
    // The runner counts attempts from one per retry cycle and echoes eventId as
    // a receipt. Keep the signed body unchanged and fence late completions by
    // translating replay receipts back to the lifetime attempt number.
    if (op === 'claimWebhook') {
      const job = await ctx.runMutation(internal.mediaWebhooks.claimWebhook, {})
      if (!job?.replayAfter) return reply(job)
      const { replayAfter, eventId, attempt, ...payload } = job
      return reply({ ...payload, eventId: `replay:${replayAfter}:${eventId}`, attempt: attempt - replayAfter })
    }
    if (op === 'finishWebhook') {
      const input = args as { eventId: string; attempt: number; status: number | null; outcome: 'delivered' | 'retry' | 'failed' }
      const receipt = /^replay:(\d+):(.+)$/.exec(input.eventId)
      return reply(await ctx.runMutation(internal.mediaWebhooks.finishWebhook, receipt
        ? { ...input, eventId: receipt[2]!, attempt: Number(receipt[1]) + input.attempt }
        : input))
    }
    if (op === 'projectMetrics') {
      // Cache by UTC day so the window advances even when the data is unchanged.
      const today = new Date().setUTCHours(0, 0, 0, 0)
      const input = args as { projectId: Id<'projects'> }
      return reply(await ctx.runQuery(internal.mediaAssets.projectMetrics, { ...input, today }))
    }
    // Use a fixed operation allowlist. Convex validates arguments before invoking each function.
    if (Object.hasOwn(queries, op)) return reply(await ctx.runQuery(queries[op as keyof typeof queries], args as never))
    if (Object.hasOwn(mutations, op)) return reply(await ctx.runMutation(mutations[op as keyof typeof mutations], args as never))
    return reply({ error: 'Unknown media operation.' }, 400)
  }),
})

export default http
