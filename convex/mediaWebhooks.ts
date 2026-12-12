import { ConvexError, v } from 'convex/values'
import type { Id } from './_generated/dataModel'
import { internalMutation, mutation, query, type QueryCtx } from './_generated/server'
import { getViewer } from './identity'
import { membership } from './projects'
import { recordWebhookFailure, resolveWebhookFailure } from './mediaAlerts'
import { endpointByProject, projectId, type MediaDb } from './mediaModel'
import { deliveryState, eventType, webhookOutcome } from './schema'

function nextAvailable(db: MediaDb, state: 'pending' | 'sending', now: number) {
  return db.query('mediaWebhookDeliveries').withIndex('by_state_and_available', index =>
    index.eq('state', state).lte('availableAt', now),
  ).first()
}

export const configureWebhook = internalMutation({
  args: { projectId, url: v.string(), secret: v.string() },
  returns: v.null(),
  handler: async ({ db }, { projectId, url, secret }) => {
    const endpoint = new URL(url)
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) throw new ConvexError('Use an HTTPS webhook URL.')
    if (new TextEncoder().encode(secret).byteLength < 32) throw new ConvexError('Use a webhook signing secret of at least 32 bytes.')
    if (!await db.get('projects', projectId)) throw new ConvexError('Project not found.')

    const existing = await endpointByProject(db, projectId)
    if (existing) await db.patch('mediaWebhookEndpoints', existing._id, { url: endpoint.href, secret })
    else await db.insert('mediaWebhookEndpoints', { projectId, url: endpoint.href, secret })
    return null
  },
})

// Operator-only. Refuse to disconnect an endpoint replaced since it was checked.
export const disconnectWebhook = internalMutation({
  args: { projectId, expectedUrl: v.string() },
  returns: v.null(),
  handler: async ({ db }, { projectId, expectedUrl }) => {
    const endpoint = await endpointByProject(db, projectId)
    if (endpoint?.url !== expectedUrl) throw new ConvexError('Webhook endpoint changed.')
    await db.delete('mediaWebhookEndpoints', endpoint._id)
    return null
  },
})

export const claimWebhook = internalMutation({
  args: {},
  returns: v.union(v.null(), v.object({ eventId: v.string(), attempt: v.number(), replayAfter: v.optional(v.number()), url: v.string(), secret: v.string(), body: v.string() })),
  handler: async ({ db }) => {
    const now = Date.now()
    const [pending, expired] = await Promise.all([nextAvailable(db, 'pending', now), nextAvailable(db, 'sending', now)])
    const delivery = pending && expired ? (pending.availableAt <= expired.availableAt ? pending : expired) : pending ?? expired
    if (!delivery) return null

    const event = await eventById(db, delivery.eventId)
    const endpoint = event ? await endpointByProject(db, event.projectId) : null
    if (!event || !endpoint) {
      await db.patch('mediaWebhookDeliveries', delivery._id, { state: 'failed', alertRecorded: true })
      if (event) await recordWebhookFailure(db, event.eventId, delivery.attempts, null, now)
      return null
    }
    const attempt = delivery.attempts + 1
    await db.patch('mediaWebhookDeliveries', delivery._id, { state: 'sending', attempts: attempt, availableAt: now + 35_000 })
    return { eventId: event.eventId, attempt, replayAfter: delivery.replayAfter, url: endpoint.url, secret: endpoint.secret, body: event.body }
  },
})

export const finishWebhook = internalMutation({
  args: { eventId: v.string(), attempt: v.number(), status: v.union(v.number(), v.null()), outcome: webhookOutcome },
  returns: v.boolean(),
  handler: async ({ db }, { eventId, attempt, status, outcome }) => {
    const delivery = await deliveryByEvent(db, eventId)
    if (!delivery || delivery.attempts !== attempt) return false
    const attemptRecord = await db.query('mediaWebhookAttempts').withIndex('by_event_and_attempt', index => index.eq('eventId', eventId).eq('attempt', attempt)).unique()
    if (attemptRecord) return attemptRecord.outcome === outcome && attemptRecord.status === status

    const now = Date.now()
    if (delivery.state !== 'sending' || delivery.availableAt <= now) return false
    const cycleAttempt = attempt - (delivery.replayAfter ?? 0)
    await db.patch('mediaWebhookDeliveries', delivery._id, {
      state: outcome === 'retry' ? 'pending' : outcome,
      availableAt: now + Math.min(300, 5 * 2 ** cycleAttempt) * 1000,
      ...(outcome === 'failed' ? { alertRecorded: true as const } : {}),
    })
    await db.insert('mediaWebhookAttempts', { eventId, attempt, status, outcome, replay: delivery.replayAfter !== undefined })
    if (outcome === 'delivered' && delivery.replayAfter !== undefined) await resolveWebhookFailure(db, eventId, now)
    if (outcome === 'failed') await recordWebhookFailure(db, eventId, attempt, status, now)
    return true
  },
})

async function requireOwner(ctx: QueryCtx, project: Id<'projects'>) {
  const viewer = await getViewer(ctx)
  if (!viewer || (await membership(ctx, viewer._id, project))?.role !== 'owner') {
    throw new ConvexError('Only project owners can manage webhooks.')
  }
}

function eventById(db: MediaDb, id: string) {
  return db.query('mediaEvents').withIndex('by_event_id', index => index.eq('eventId', id)).unique()
}

function deliveryByEvent(db: MediaDb, id: string) {
  return db.query('mediaWebhookDeliveries').withIndex('by_event_id', index => index.eq('eventId', id)).unique()
}

export const history = query({
  args: { projectId, cursor: v.optional(v.string()), eventId: v.optional(v.string()) },
  returns: v.object({
    endpointOrigin: v.union(v.string(), v.null()),
    nextCursor: v.union(v.string(), v.null()),
    events: v.array(v.object({
      eventId: v.string(), assetId: v.string(), type: eventType, createdAt: v.number(),
      state: v.union(deliveryState, v.null()), attempts: v.number(), retryAt: v.union(v.number(), v.null()),
      recent: v.array(v.object({
        attempt: v.number(), at: v.number(), status: v.union(v.number(), v.null()), outcome: webhookOutcome, replay: v.boolean(),
      })),
    })),
  }),
  handler: async (ctx, { projectId, cursor, eventId }) => {
    await requireOwner(ctx, projectId)
    const { db } = ctx
    const endpoint = await endpointByProject(db, projectId)
    // Alerts can point to an older event outside the current page.
    const selected = eventId === undefined ? null : await eventById(db, eventId)
    const result = eventId === undefined
      ? await db.query('mediaEvents').withIndex('by_project', index => index.eq('projectId', projectId))
          .order('desc').paginate({ cursor: cursor ?? null, numItems: 15 })
      : { page: selected?.projectId === projectId ? [selected] : [], isDone: true, continueCursor: null }
    const events = await Promise.all(result.page.map(async event => {
      const [delivery, recent] = await Promise.all([
        deliveryByEvent(db, event.eventId),
        db.query('mediaWebhookAttempts').withIndex('by_event_and_attempt', index => index.eq('eventId', event.eventId))
          .order('desc').take(6),
      ])
      return {
        eventId: event.eventId, assetId: event.assetId, type: event.type, createdAt: event._creationTime,
        state: delivery?.state ?? null, attempts: delivery?.attempts ?? 0,
        retryAt: delivery?.state === 'pending' && delivery.attempts > (delivery.replayAfter ?? 0) ? delivery.availableAt : null,
        recent: recent.map(({ attempt, _creationTime, status, outcome, replay }) =>
          ({ attempt, at: _creationTime, status, outcome, replay: replay ?? false })),
      }
    }))
    // Endpoint paths and query strings may contain credentials.
    return { endpointOrigin: endpoint ? new URL(endpoint.url).origin : null, events, nextCursor: result.isDone ? null : result.continueCursor }
  },
})

export const replay = mutation({
  args: { projectId, eventId: v.string(), expectedAttempts: v.number() },
  returns: v.null(),
  handler: async (ctx, { projectId, eventId, expectedAttempts }) => {
    await requireOwner(ctx, projectId)
    const { db } = ctx
    const event = await eventById(db, eventId)
    if (event?.projectId !== projectId) throw new ConvexError('Webhook event not found.')
    const delivery = await deliveryByEvent(db, eventId)
    if (delivery?.state !== 'failed' || delivery.attempts !== expectedAttempts) {
      throw new ConvexError('Only the latest failed delivery can be replayed.')
    }
    if (!await endpointByProject(db, projectId)) throw new ConvexError('No webhook endpoint is configured.')
    await db.patch('mediaWebhookDeliveries', delivery._id, {
      state: 'pending', availableAt: Date.now(), replayAfter: delivery.attempts,
    })
    return null
  },
})
