import { v } from 'convex/values'
import { internalMutation, type MutationCtx } from './_generated/server'

const leaseMs = 30_000

function stagingState(db: MutationCtx['db']) {
  return db.query('mediaUptimeState').withIndex('by_key', index => index.eq('key', 'staging')).unique()
}

export const observe = internalMutation({
  args: { checkedAt: v.number(), failing: v.boolean(), attemptId: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async ({ db }, { checkedAt, failing, attemptId }) => {
    const current = await stagingState(db)
    if (current && checkedAt < current.checkedAt) return false

    let outage = failing ? current?.outage ?? {} : undefined
    const now = Date.now()
    const claim = Boolean(attemptId && outage && !outage.messageId && (outage.attempt?.expiresAt ?? 0) <= now)
    if (claim && attemptId) outage = { attempt: { id: attemptId, expiresAt: now + leaseMs } }

    if (current) await db.patch('mediaUptimeState', current._id, { checkedAt, outage })
    else await db.insert('mediaUptimeState', { key: 'staging', checkedAt, outage })
    return claim
  },
})

export const settle = internalMutation({
  args: { attemptId: v.string(), messageId: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async ({ db }, { attemptId, messageId }) => {
    const current = await stagingState(db)
    if (current?.outage?.attempt?.id === attemptId) {
      await db.patch('mediaUptimeState', current._id, { outage: messageId === null ? {} : { messageId } })
    }
    return null
  },
})
