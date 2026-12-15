import { ConvexError, v } from 'convex/values'
import { internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import { action, internalMutation, mutation, query, type MutationCtx, type QueryCtx } from './_generated/server'
import { getViewer } from './identity'
import { membership } from './projects'
import { ingestUrl } from '../live/ingest'

const projectId = v.id('projects')
const channelId = v.id('liveChannels')
const existing = { channelId, revision: v.number() }
const target = v.union(v.object({ name: v.string() }), v.object(existing))
const saved = { channelId, revision: v.number(), playbackId: v.string() }
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

async function owner(ctx: QueryCtx | MutationCtx, project: Id<'projects'>) {
  const viewer = await getViewer(ctx)
  if (!viewer || (await membership(ctx, viewer._id, project))?.role !== 'owner') {
    throw new ConvexError('Only project owners can manage live channels.')
  }
}

async function current(ctx: MutationCtx, project: Id<'projects'>, key: { channelId: Id<'liveChannels'>; revision: number }) {
  const channel = await ctx.db.get('liveChannels', key.channelId)
  if (channel?.projectId !== project) throw new ConvexError('Channel not found.')
  if (channel.revision !== key.revision) throw new ConvexError('The stream key changed. Review the channel and try again.')
  return channel
}

export const list = query({
  args: { projectId, cursor: v.optional(v.string()) },
  returns: v.object({
    ingestUrl: v.union(v.string(), v.null()),
    channels: v.array(v.object({ ...saved, name: v.string(), issuedAt: v.number(), revokedAt: v.union(v.number(), v.null()),
      activeUntil: v.union(v.number(), v.null()) })),
    nextCursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { projectId, cursor }) => {
    await owner(ctx, projectId)
    const result = await ctx.db.query('liveChannels').withIndex('by_project', q => q.eq('projectId', projectId))
      .order('desc').paginate({ numItems: 25, cursor: cursor ?? null })
    return {
      ingestUrl: ingestUrl(process.env.HLX_LIVE_INGEST_URL),
      channels: result.page.map(c => ({ channelId: c._id, name: c.name, playbackId: c.playbackId, revision: c.revision,
        issuedAt: c.issuedAt, revokedAt: c.revokedAt ?? null, activeUntil: c.session?.expiresAt ?? null })),
      nextCursor: result.isDone ? null : result.continueCursor,
    }
  },
})

// Generate secrets in an action so the database transaction sees only a digest.
export const issue = action({
  args: { projectId, target },
  returns: v.object({ ...saved, streamKey: v.string() }),
  handler: async (ctx, input) => {
    const password = 'hlx_live_' + hex(crypto.getRandomValues(new Uint8Array(32)))
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password))
    const channel: { channelId: Id<'liveChannels'>; playbackId: string; revision: number } =
      await ctx.runMutation(internal.liveChannels.save, { ...input, keyHash: hex(new Uint8Array(hash)),
        playbackId: hex(crypto.getRandomValues(new Uint8Array(16))) })
    return { ...channel, streamKey: channel.playbackId + '?user=encoder&pass=' + password }
  },
})

export const save = internalMutation({
  args: { projectId, target, keyHash: v.string(), playbackId: v.string() },
  returns: v.object(saved),
  handler: async (ctx, { projectId, target, keyHash, playbackId }) => {
    await owner(ctx, projectId)
    const issuedAt = Date.now()
    const keyDeployment = process.env.CONVEX_CLOUD_URL
    if (!keyDeployment) throw new ConvexError('The live channel deployment is unavailable.')
    if ('name' in target) {
      const name = target.name.trim()
      if (!name || name.length > 80 || /hlx_live_|[?&]pass=/i.test(name)) {
        throw new ConvexError('Use a channel name of 1 to 80 characters without a stream key.')
      }
      const channelId = await ctx.db.insert('liveChannels', { projectId, name, keyHash, keyDeployment, playbackId, issuedAt, revision: 1 })
      return { channelId, playbackId, revision: 1 }
    }
    const channel = await current(ctx, projectId, target)
    const revision = channel.revision + 1
    await ctx.db.patch('liveChannels', channel._id, { keyHash, keyDeployment, revision, issuedAt, revokedAt: undefined, session: undefined })
    return { channelId: channel._id, playbackId: channel.playbackId, revision }
  },
})

export const revoke = mutation({
  args: { projectId, ...existing },
  returns: v.null(),
  handler: async (ctx, input) => {
    await owner(ctx, input.projectId)
    const channel = await current(ctx, input.projectId, input)
    if (channel.keyHash) await ctx.db.patch('liveChannels', channel._id, {
      keyHash: undefined, keyDeployment: undefined, revokedAt: Date.now(), session: undefined, revision: channel.revision + 1,
    })
    return null
  },
})

// A late heartbeat or disconnect must never affect a replacement publisher.
export const session = internalMutation({
  args: { playbackId: v.string(), connectionId: v.string(), operation: v.union(
    v.object({ kind: v.literal('begin'), keyHash: v.string() }),
    v.object({ kind: v.literal('renew') }), v.object({ kind: v.literal('end') }),
  ) },
  returns: v.boolean(),
  handler: async (ctx, { playbackId, connectionId, operation }) => {
    const channel = await ctx.db.query('liveChannels').withIndex('by_playback', q => q.eq('playbackId', playbackId)).unique()
    if (!channel?.keyHash || !channel.keyDeployment || channel.keyDeployment !== process.env.CONVEX_CLOUD_URL ||
        !connectionId || connectionId.length > 100) return false
    const now = Date.now()
    const active = channel.session
    const expiresAt = now + 15_000
    if (operation.kind === 'begin') {
      if (channel.keyHash !== operation.keyHash) return false
      if (active && active.expiresAt > now) return active.connectionId === connectionId
      await ctx.db.patch('liveChannels', channel._id, { session: { connectionId, startedAt: now, expiresAt } })
    } else {
      if (active?.connectionId !== connectionId || active.expiresAt <= now) return false
      await ctx.db.patch('liveChannels', channel._id, { session: operation.kind === 'end' ? undefined : { ...active, expiresAt } })
    }
    return true
  },
})
