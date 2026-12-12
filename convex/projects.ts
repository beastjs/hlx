import { ConvexError, v } from 'convex/values'
import type { Doc, Id } from './_generated/dataModel'
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server'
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

export const maxPending = 100

export function pendingInvites(ctx: QueryCtx | MutationCtx, projectId: Id<'projects'>, now: number) {
  return ctx.db.query('projectInvites').withIndex('by_project_and_state_and_expiry', index =>
    index.eq('projectId', projectId).eq('state', 'pending').gt('expiresAt', now),
  ).order('desc').take(maxPending)
}

async function requireOwner(ctx: QueryCtx, projectId: Id<'projects'>) {
  const viewer = await getViewer(ctx)
  if (!viewer || (await membership(ctx, viewer._id, projectId))?.role !== 'owner') {
    throw new ConvexError('Only project owners can manage members.')
  }
  return viewer._id
}

async function invitedEmail(ctx: QueryCtx, member: Doc<'memberships'>) {
  const invite = await ctx.db.query('projectInvites')
    .withIndex('by_project_and_recipient', index => index.eq('projectId', member.projectId).eq('acceptedBy', member.userId))
    .order('desc').first()
  return invite?.email ?? null
}

export const listMembers = query({
  args: { projectId: v.id('projects'), cursor: v.optional(v.string()) },
  returns: v.object({
    members: v.array(v.object({
      membershipId: v.id('memberships'), role: projectRole, joinedAt: v.number(), isSelf: v.boolean(),
      displayName: v.union(v.string(), v.null()), invitedEmail: v.union(v.string(), v.null()),
    })),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { projectId, cursor }) => {
    const viewerId = await requireOwner(ctx, projectId)
    const result = await ctx.db.query('memberships')
      .withIndex('by_project', index => index.eq('projectId', projectId))
      .paginate({ cursor: cursor ?? null, numItems: 25 })
    const members = await Promise.all(result.page.map(async member => {
      const [user, email] = await Promise.all([ctx.db.get('users', member.userId), invitedEmail(ctx, member)])
      return {
        membershipId: member._id, role: member.role, joinedAt: member._creationTime, isSelf: member.userId === viewerId,
        displayName: user?.displayName ?? null, invitedEmail: email,
      }
    }))
    return { members, nextCursor: result.isDone ? null : result.continueCursor }
  },
})

async function removeMembership(ctx: MutationCtx, member: Doc<'memberships'>) {
  if (member.role === 'owner') throw new ConvexError('The project owner cannot be removed.')
  const email = await invitedEmail(ctx, member)
  if (email) {
    // A second unused link for the same address must not restore access.
    const pending = await pendingInvites(ctx, member.projectId, Date.now())
    for (const invite of pending) {
      if (invite.email === email) await ctx.db.patch('projectInvites', invite._id, { state: 'revoked' })
    }
  }
  await ctx.db.delete('memberships', member._id)
}

// Target the exact membership confirmed by the owner, even if the user rejoins.
export const removeProjectMember = mutation({
  args: { projectId: v.id('projects'), membershipId: v.id('memberships') },
  returns: v.null(),
  handler: async (ctx, { projectId, membershipId }) => {
    await requireOwner(ctx, projectId)
    const member = await ctx.db.get('memberships', membershipId)
    if (member?.projectId !== projectId) throw new ConvexError('Membership not found.')
    await removeMembership(ctx, member)
    return null
  },
})

export const removeMember = internalMutation({
  args: { projectId: v.id('projects'), userId: v.id('users') },
  returns: v.null(),
  handler: async (ctx, { projectId, userId }) => {
    const member = await membership(ctx, userId, projectId)
    if (member) await removeMembership(ctx, member)
    return null
  },
})
