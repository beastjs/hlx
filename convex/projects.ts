import { ConvexError, v } from 'convex/values'
import type { Id } from './_generated/dataModel'
import { internalMutation, query, type MutationCtx, type QueryCtx } from './_generated/server'
import { getViewer, provisionUser } from './identity'
import { projectRole } from './schema'

export function membership(ctx: QueryCtx | MutationCtx, userId: Id<'users'>, projectId: Id<'projects'>) {
  return ctx.db.query('memberships')
    .withIndex('by_user_and_project', index => index.eq('userId', userId).eq('projectId', projectId))
    .unique()
}

export const viewerMembership = query({
  args: { projectId: v.id('projects') },
  returns: v.union(v.object({ projectId: v.id('projects'), role: projectRole }), v.null()),
  handler: async (ctx, { projectId }) => {
    const user = await getViewer(ctx)
    if (!user) return null

    const member = await membership(ctx, user._id, projectId)
    return member ? { projectId, role: member.role } : null
  },
})

export const list = query({
  args: { cursor: v.optional(v.string()) },
  returns: v.object({
    projects: v.array(v.object({ projectId: v.id('projects'), name: v.string(), role: projectRole })),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { cursor }) => {
    const user = await getViewer(ctx)
    if (!user) return { projects: [], nextCursor: null }

    const result = await ctx.db.query('memberships')
      .withIndex('by_user_and_project', index => index.eq('userId', user._id))
      .paginate({ cursor: cursor ?? null, numItems: 25 })
    const projects = await Promise.all(result.page.map(async ({ projectId, role }) => {
      const project = await ctx.db.get('projects', projectId)
      return project ? { projectId, name: project.name, role } : null
    }))
    return { projects: projects.filter(project => project !== null), nextCursor: result.isDone ? null : result.continueCursor }
  },
})

export const create = internalMutation({
  args: { name: v.string(), ownerFirebaseUid: v.string() },
  returns: v.id('projects'),
  handler: async (ctx, args) => {
    const name = args.name.trim()
    if (!name || name.length > 100) throw new ConvexError('Use 1 to 100 characters for the project name.')

    const userId = await provisionUser(ctx, args.ownerFirebaseUid)
    const projectId = await ctx.db.insert('projects', { name })
    await ctx.db.insert('memberships', { projectId, userId, role: 'owner' })
    return projectId
  },
})

export const addMember = internalMutation({
  args: { projectId: v.id('projects'), firebaseUid: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, firebaseUid }) => {
    const project = await ctx.db.get('projects', projectId)
    if (!project) throw new ConvexError('Project not found.')

    const userId = await provisionUser(ctx, firebaseUid)
    if (!await membership(ctx, userId, projectId)) {
      await ctx.db.insert('memberships', { projectId, userId, role: 'member' })
    }
    return null
  },
})

export const removeMember = internalMutation({
  args: { projectId: v.id('projects'), userId: v.id('users') },
  returns: v.null(),
  handler: async (ctx, { projectId, userId }) => {
    const member = await membership(ctx, userId, projectId)
    if (member?.role === 'owner') throw new ConvexError('The project owner cannot be removed.')
    if (member) await ctx.db.delete('memberships', member._id)
    return null
  },
})
