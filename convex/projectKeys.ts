import { ConvexError, v } from 'convex/values'
import type { Id } from './_generated/dataModel'
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server'
import { getViewer } from './identity'
import { membership } from './projects'

async function requireOwner(ctx: QueryCtx | MutationCtx, projectId: Id<'projects'>) {
  const viewer = await getViewer(ctx)
  if (!viewer || (await membership(ctx, viewer._id, projectId))?.role !== 'owner') {
    throw new ConvexError('Only project owners can manage API keys.')
  }
}

export const list = query({
  args: { projectId: v.id('projects'), revoked: v.boolean(), cursor: v.optional(v.string()) },
  returns: v.object({
    keys: v.array(v.object({
      id: v.string(), name: v.union(v.string(), v.null()),
      createdAt: v.number(), revokedAt: v.union(v.number(), v.null()),
    })),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { projectId, revoked, cursor }) => {
    await requireOwner(ctx, projectId)
    const result = await ctx.db.query('mediaApiKeys').withIndex('by_project_and_revoked', index => {
      const project = index.eq('projectId', projectId)
      return revoked ? project.gte('revokedAt', 0) : project.eq('revokedAt', undefined)
    }).order('desc').paginate({ cursor: cursor ?? null, numItems: 25 })

    return {
      keys: result.page.map(key => ({
        id: key.keyId, name: key.name ?? null,
        createdAt: key._creationTime, revokedAt: key.revokedAt ?? null,
      })),
      nextCursor: result.isDone ? null : result.continueCursor,
    }
  },
})

export const rename = mutation({
  args: { projectId: v.id('projects'), keyId: v.string(), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, keyId, name }) => {
    await requireOwner(ctx, projectId)
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 80) throw new ConvexError('Use 1 to 80 characters for the key name.')
    if (/hlx_[A-Za-z0-9_-]{43}/.test(trimmed)) throw new ConvexError('Choose a name without an API token.')
    const key = await ctx.db.query('mediaApiKeys').withIndex('by_key_id', index => index.eq('keyId', keyId)).unique()
    if (key?.projectId !== projectId || key.revokedAt !== undefined) throw new ConvexError('Active key not found.')
    await ctx.db.patch('mediaApiKeys', key._id, { name: trimmed })
    return null
  },
})
