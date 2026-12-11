import { ConvexError, v } from 'convex/values'
import { internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import { action, internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server'
import { firebaseIssuer, getViewer, provisionUser } from './identity'
import { membership } from './projects'

const lifetimeMs = 7 * 24 * 60 * 60 * 1000
const maxPending = 100

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

async function hash(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return hex(new Uint8Array(digest))
}

function normalizedEmail(value: string) {
  const email = value.trim().toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null
}

async function requireOwner(ctx: QueryCtx | MutationCtx, projectId: Id<'projects'>) {
  const viewer = await getViewer(ctx)
  if (!viewer || (await membership(ctx, viewer._id, projectId))?.role !== 'owner') {
    throw new ConvexError('Only project owners can manage invitations.')
  }
}

function pendingInvites(ctx: QueryCtx | MutationCtx, projectId: Id<'projects'>, now: number) {
  return ctx.db.query('projectInvites').withIndex('by_project_and_state_and_expiry', index =>
    index.eq('projectId', projectId).eq('state', 'pending').gt('expiresAt', now),
  )
}

export const create = action({
  args: { projectId: v.id('projects'), email: v.string() },
  returns: v.object({ token: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { projectId, email }) => {
    const token = hex(crypto.getRandomValues(new Uint8Array(32)))
    const expiresAt: number = await ctx.runMutation(internal.projectInvites.save, { projectId, email, tokenHash: await hash(token) })
    return { token, expiresAt }
  },
})

export const save = internalMutation({
  args: { projectId: v.id('projects'), email: v.string(), tokenHash: v.string() },
  returns: v.number(),
  handler: async (ctx, { projectId, email: rawEmail, tokenHash }) => {
    await requireOwner(ctx, projectId)
    const email = normalizedEmail(rawEmail)
    if (!email) throw new ConvexError('Enter a valid email address.')

    const now = Date.now()
    const pending = await pendingInvites(ctx, projectId, now).take(maxPending)
    if (pending.length === maxPending) throw new ConvexError('This project already has 100 pending invitations.')

    const expiresAt = now + lifetimeMs
    await ctx.db.insert('projectInvites', { projectId, email, tokenHash, expiresAt, state: 'pending' })
    return expiresAt
  },
})

export const list = query({
  args: { projectId: v.id('projects') },
  returns: v.array(v.object({ inviteId: v.id('projectInvites'), email: v.string(), expiresAt: v.number() })),
  handler: async (ctx, { projectId }) => {
    await requireOwner(ctx, projectId)
    const invites = await pendingInvites(ctx, projectId, Date.now()).order('desc').take(maxPending)
    return invites.map(invite => ({ inviteId: invite._id, email: invite.email, expiresAt: invite.expiresAt }))
  },
})

export const revoke = mutation({
  args: { projectId: v.id('projects'), inviteId: v.id('projectInvites') },
  returns: v.null(),
  handler: async (ctx, { projectId, inviteId }) => {
    await requireOwner(ctx, projectId)
    const invite = await ctx.db.get('projectInvites', inviteId)
    if (invite?.projectId !== projectId) throw new ConvexError('Invitation not found.')
    if (invite.state === 'pending' && invite.expiresAt > Date.now()) {
      await ctx.db.patch('projectInvites', inviteId, { state: 'revoked' })
    }
    return null
  },
})

export const accept = action({
  args: { token: v.string() },
  returns: v.object({ projectId: v.id('projects') }),
  handler: async (ctx, { token }): Promise<{ projectId: Id<'projects'> }> => {
    if (!/^[0-9a-f]{64}$/.test(token)) throw new ConvexError('This invitation is unavailable.')
    return ctx.runMutation(internal.projectInvites.redeem, { tokenHash: await hash(token) })
  },
})

export const redeem = internalMutation({
  args: { tokenHash: v.string() },
  returns: v.object({ projectId: v.id('projects') }),
  handler: async (ctx, { tokenHash }) => {
    const identity = await ctx.auth.getUserIdentity()
    const firebaseProject = process.env.FIREBASE_PROJECT_ID?.trim()
    if (!identity || !firebaseProject || identity.issuer !== firebaseIssuer(firebaseProject)) {
      throw new ConvexError('Sign in with Firebase to accept this invitation.')
    }
    // Custom JWT identities expose Firebase's claim under its original name.
    const email = identity.email_verified === true && typeof identity.email === 'string' ? normalizedEmail(identity.email) : null
    if (!email) throw new ConvexError('Verify your email address before accepting this invitation.')

    const invite = await ctx.db.query('projectInvites').withIndex('by_token_hash', index => index.eq('tokenHash', tokenHash)).unique()
    if (!invite || invite.email !== email || invite.state === 'revoked' || invite.expiresAt <= Date.now()) {
      throw new ConvexError('This invitation is unavailable.')
    }

    const projectId = invite.projectId
    if (invite.state === 'accepted') {
      const viewer = await getViewer(ctx)
      if (viewer && viewer._id === invite.acceptedBy && await membership(ctx, viewer._id, projectId)) return { projectId }
      throw new ConvexError('This invitation is unavailable.')
    }

    const userId = await provisionUser(ctx, identity.subject)
    if (!await membership(ctx, userId, projectId)) {
      await ctx.db.insert('memberships', { projectId, userId, role: 'member' })
    }
    await ctx.db.patch('projectInvites', invite._id, { state: 'accepted', acceptedBy: userId })
    return { projectId }
  },
})
