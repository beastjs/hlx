import { ConvexError, v } from 'convex/values'
import { internalMutation } from './_generated/server'
import { recordWebhookFailure } from './mediaAlerts'
import { endpointByProject, projectId, type MediaDb } from './mediaModel'
import { webhookOutcome } from './schema'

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

export const claimWebhook = internalMutation({
  args: {},
  returns: v.union(v.null(), v.object({ eventId: v.string(), attempt: v.number(), url: v.string(), secret: v.string(), body: v.string() })),
  handler: async ({ db }) => {
    const now = Date.now()
    const [pending, expired] = await Promise.all([nextAvailable(db, 'pending', now), nextAvailable(db, 'sending', now)])
    const delivery = pending && expired ? (pending.availableAt <= expired.availableAt ? pending : expired) : pending ?? expired
    if (!delivery) return null

    const event = await db.query('mediaEvents').withIndex('by_event_id', index => index.eq('eventId', delivery.eventId)).unique()
    const endpoint = event ? await endpointByProject(db, event.projectId) : null
    if (!event || !endpoint) {
      await db.patch('mediaWebhookDeliveries', delivery._id, { state: 'failed', alertRecorded: true })
      if (event) await recordWebhookFailure(db, event.eventId, delivery.attempts, null, now)
      return null
    }
    const attempt = delivery.attempts + 1
    await db.patch('mediaWebhookDeliveries', delivery._id, { state: 'sending', attempts: attempt, availableAt: now + 35_000 })
    return { eventId: event.eventId, attempt, url: endpoint.url, secret: endpoint.secret, body: event.body }
  },
})

export const finishWebhook = internalMutation({
  args: { eventId: v.string(), attempt: v.number(), status: v.union(v.number(), v.null()), outcome: webhookOutcome },
  returns: v.boolean(),
  handler: async ({ db }, { eventId, attempt, status, outcome }) => {
    const delivery = await db.query('mediaWebhookDeliveries').withIndex('by_event_id', index => index.eq('eventId', eventId)).unique()
    if (!delivery || delivery.attempts !== attempt) return false
    const attemptRecord = await db.query('mediaWebhookAttempts').withIndex('by_event_and_attempt', index => index.eq('eventId', eventId).eq('attempt', attempt)).unique()
    if (attemptRecord) return attemptRecord.outcome === outcome && attemptRecord.status === status

    const now = Date.now()
    if (delivery.state !== 'sending' || delivery.availableAt <= now) return false
    await db.patch('mediaWebhookDeliveries', delivery._id, {
      state: outcome === 'retry' ? 'pending' : outcome,
      availableAt: now + Math.min(300, 5 * 2 ** attempt) * 1000,
      ...(outcome === 'failed' ? { alertRecorded: true as const } : {}),
    })
    await db.insert('mediaWebhookAttempts', { eventId, attempt, status, outcome })
    if (outcome === 'failed') await recordWebhookFailure(db, eventId, attempt, status, now)
    return true
  },
})
