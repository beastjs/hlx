import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'

export const projectRole = v.union(v.literal('owner'), v.literal('member'))
export const theme = v.union(v.literal('system'), v.literal('light'), v.literal('dark'))

export default defineSchema({
  users: defineTable({
    issuer: v.string(),
    subject: v.string(),
    displayName: v.union(v.string(), v.null()),
    theme,
  }).index('by_issuer_and_subject', ['issuer', 'subject']),
  projects: defineTable({
    name: v.string(),
  }),
  memberships: defineTable({
    projectId: v.id('projects'),
    userId: v.id('users'),
    role: projectRole,
  }).index('by_user_and_project', ['userId', 'projectId']),
})
