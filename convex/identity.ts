import { ConvexError } from 'convex/values'
import type { MutationCtx, QueryCtx } from './_generated/server'

export function firebaseIssuer(projectId: string) {
  return `https://securetoken.google.com/${projectId}`
}

function findUser(ctx: QueryCtx | MutationCtx, issuer: string, subject: string) {
  return ctx.db.query('users')
    .withIndex('by_issuer_and_subject', index => index.eq('issuer', issuer).eq('subject', subject))
    .unique()
}

export async function getViewer(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity()
  return identity ? findUser(ctx, identity.issuer, identity.subject) : null
}

export async function provisionUser(ctx: MutationCtx, firebaseUid: string) {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim()
  if (!projectId) throw new ConvexError('Configure FIREBASE_PROJECT_ID before provisioning a user.')
  if (!firebaseUid.trim() || firebaseUid.length > 128) throw new ConvexError('Enter a valid Firebase UID.')

  const issuer = firebaseIssuer(projectId)
  const existing = await findUser(ctx, issuer, firebaseUid)
  return existing?._id ?? ctx.db.insert('users', {
    issuer,
    subject: firebaseUid,
    displayName: null,
    theme: 'system',
  })
}
