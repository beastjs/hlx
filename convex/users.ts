import { ConvexError, v } from 'convex/values'
import type { Doc } from './_generated/dataModel'
import { mutation, query } from './_generated/server'
import { getViewer } from './identity'
import { theme } from './schema'

const profile = v.object({
  userId: v.id('users'),
  displayName: v.union(v.string(), v.null()),
  theme,
})

function publicProfile(user: Doc<'users'>) {
  return { userId: user._id, displayName: user.displayName, theme: user.theme }
}

export const viewer = query({
  args: {},
  returns: v.union(profile, v.null()),
  handler: async ctx => {
    const user = await getViewer(ctx)
    return user ? publicProfile(user) : null
  },
})

export const updatePreferences = mutation({
  args: {
    displayName: v.optional(v.union(v.string(), v.null())),
    theme: v.optional(theme),
  },
  returns: profile,
  handler: async (ctx, args) => {
    const user = await getViewer(ctx)
    if (!user) throw new ConvexError('Profile access denied.')

    const displayName = args.displayName === undefined ? user.displayName : args.displayName?.trim() || null
    if (displayName && displayName.length > 80) throw new ConvexError('Use at most 80 characters for a display name.')

    const preferences = { displayName, theme: args.theme ?? user.theme }
    await ctx.db.patch('users', user._id, preferences)
    return { userId: user._id, ...preferences }
  },
})
