import { v } from 'convex/values'
import { uptimeKey } from './schema'
import type { Doc } from './_generated/dataModel'
import { internalQuery, internalMutation, type MutationCtx } from './_generated/server'

const leaseMs = 30_000

function stagingState(db: MutationCtx['db'], key: Doc<'mediaUptimeState'>['key'] = 'staging') {
  return db.query('mediaUptimeState').withIndex('by_key', index => index.eq('key', key)).unique()
}

export const observe = internalMutation({
  args: { key: v.optional(uptimeKey), checkedAt: v.number(), failing: v.boolean(), attemptId: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async ({ db }, { key = 'staging', checkedAt, failing, attemptId }) => {
    const current = await stagingState(db, key)
    if (current && checkedAt < current.checkedAt) return false

    let outage = failing ? current?.outage ?? {} : undefined
    const now = Date.now()
    const claim = Boolean(attemptId && outage && !outage.messageId && (outage.attempt?.expiresAt ?? 0) <= now)
    if (claim && attemptId) outage = { attempt: { id: attemptId, expiresAt: now + leaseMs } }

    if (current) await db.patch('mediaUptimeState', current._id, { checkedAt, outage })
    else await db.insert('mediaUptimeState', { key, checkedAt, outage })
    return claim
  },
})

export const settle = internalMutation({
  args: { key: v.optional(uptimeKey), attemptId: v.string(), messageId: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async ({ db }, { key, attemptId, messageId }) => {
    const current = await stagingState(db, key)
    if (current?.outage?.attempt?.id === attemptId) {
      await db.patch('mediaUptimeState', current._id, { outage: messageId === null ? {} : { messageId } })
    }
    return null
  },
})

export const cleanupHealthy = internalQuery({
  args: {},
  returns: v.boolean(),
  handler: async ({ db }) => !await db.query('mediaAlerts').withIndex('by_kind_and_resolved',
    q => q.eq('kind', 'failed_cleanup').eq('resolvedAt', null)).first(),
})

export const claimUpload = internalMutation({
  args: { projectId: v.id('projects'), tokenHash: v.string() },
  returns: v.union(v.literal('claimed'), v.literal('skipped'), v.literal('unsafe')),
  handler: async ({ db }, { projectId, tokenHash }) => {
    const current = await stagingState(db, 'upload')
    const uploadSlot = Math.floor(Date.now() / 3_600_000)
    if (current?.uploadSlot !== undefined && current.uploadSlot >= uploadSlot) return 'skipped' as const
    const project = await db.get('projects', projectId)
    const key = await db.query('mediaApiKeys').withIndex('by_token_hash', q => q.eq('tokenHash', tokenHash)).unique()
    if (project?.name !== 'HLX Staging Monitor' || key?.projectId !== projectId || key.revokedAt !== undefined ||
      await db.query('mediaWebhookEndpoints').withIndex('by_project', q => q.eq('projectId', projectId)).first() ||
      await db.query('mediaAssets').withIndex('by_project_and_deleted_and_created_and_asset',
        q => q.eq('projectId', projectId).eq('deletedAt', null)).first()) return 'unsafe' as const

    if (current) await db.patch('mediaUptimeState', current._id, { uploadSlot })
    else await db.insert('mediaUptimeState', { key: 'upload', uploadSlot, checkedAt: 0 })
    return 'claimed' as const
  },
})
