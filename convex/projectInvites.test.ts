/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const firebaseProjectId = 'hlx-invite-test'
const issuer = `https://securetoken.google.com/${firebaseProjectId}`
const owner = { issuer, subject: 'owner' }
const other = { issuer, subject: 'other' }
const recipient = { issuer, subject: 'recipient', email: 'recipient@example.test', email_verified: true }

beforeEach(() => vi.stubEnv('FIREBASE_PROJECT_ID', firebaseProjectId))
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'Inviting project', ownerFirebaseUid: owner.subject })
  const otherProjectId = await t.mutation(internal.projects.create, { name: 'Other project', ownerFirebaseUid: other.subject })
  return { t, projectId, otherProjectId, asOwner: t.withIdentity(owner), asOther: t.withIdentity(other) }
}

test('only the project owner can issue, view, or revoke an invite', async () => {
  const { t, projectId, otherProjectId, asOwner, asOther } = await setup()
  await t.mutation(internal.projects.addMember, { projectId, firebaseUid: other.subject })
  const args = { projectId, email: '  Recipient@EXAMPLE.TEST  ' }
  await expect(asOther.action(api.projectInvites.create, args)).rejects.toThrow('Only project owners')
  await expect(t.action(api.projectInvites.create, args)).rejects.toThrow('Only project owners')
  await expect(asOwner.action(api.projectInvites.create, { ...args, email: 'bad address' })).rejects.toThrow('Enter a valid email')
  const { token, expiresAt } = await asOwner.action(api.projectInvites.create, args)
  expect(token).toMatch(/^[0-9a-f]{64}$/)
  const [invite] = await asOwner.query(api.projectInvites.list, { projectId })
  expect(invite).toEqual({ inviteId: expect.any(String), email: recipient.email, expiresAt })

  const stored = await t.run(ctx => ctx.db.get('projectInvites', invite!.inviteId))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  const tokenHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  expect(stored).toMatchObject({ tokenHash, state: 'pending' })
  expect(JSON.stringify(stored)).not.toContain(token)

  await expect(asOther.query(api.projectInvites.list, { projectId })).rejects.toThrow('Only project owners')
  await expect(asOther.mutation(api.projectInvites.revoke, { projectId, inviteId: invite!.inviteId })).rejects.toThrow('Only project owners')
  await expect(asOther.mutation(api.projectInvites.revoke, { projectId: otherProjectId, inviteId: invite!.inviteId })).rejects.toThrow('Invitation not found')
  await asOwner.mutation(api.projectInvites.revoke, { projectId, inviteId: invite!.inviteId })
  await expect(t.withIdentity(recipient).action(api.projectInvites.accept, { token })).rejects.toThrow('This invitation is unavailable')
  expect(await asOwner.query(api.projectInvites.list, { projectId })).toEqual([])
})

test('acceptance requires the verified invite email and is idempotent only for the joined account', async () => {
  const { t, projectId, otherProjectId, asOwner } = await setup()
  const { token } = await asOwner.action(api.projectInvites.create, { projectId, email: recipient.email })
  await expect(t.action(api.projectInvites.accept, { token })).rejects.toThrow('Sign in with Firebase')
  await expect(t.withIdentity({ ...recipient, issuer: 'https://securetoken.google.com/wrong' }).action(api.projectInvites.accept, { token }))
    .rejects.toThrow('Sign in with Firebase')
  await expect(t.withIdentity({ ...recipient, email_verified: false }).action(api.projectInvites.accept, { token }))
    .rejects.toThrow('Verify your email')
  await expect(t.withIdentity({ ...recipient, email: 'different@example.test' }).action(api.projectInvites.accept, { token }))
    .rejects.toThrow('This invitation is unavailable')
  const asRecipient = t.withIdentity({ ...recipient, email: recipient.email.toUpperCase() })
  expect(await asRecipient.query(api.users.viewer, {})).toBeNull()

  expect(await asRecipient.action(api.projectInvites.accept, { token })).toEqual({ projectId })
  expect(await asRecipient.action(api.projectInvites.accept, { token })).toEqual({ projectId })
  expect(await asRecipient.query(api.projects.list, {})).toMatchObject({ projects: [{ projectId, role: 'member' }] })
  expect(await asRecipient.query(api.projects.viewerMembership, { projectId: otherProjectId })).toBeNull()
  expect(await asOwner.query(api.projectInvites.list, { projectId })).toEqual([])

  const asDuplicateEmail = t.withIdentity({ ...recipient, subject: 'another-account' })
  await expect(asDuplicateEmail.action(api.projectInvites.accept, { token })).rejects.toThrow('This invitation is unavailable')
  expect(await asDuplicateEmail.query(api.users.viewer, {})).toBeNull()

  const profile = await asRecipient.query(api.users.viewer, {})
  if (!profile) throw new Error('Acceptance did not provision a profile.')
  await t.mutation(internal.projects.removeMember, { projectId, userId: profile.userId })
  await expect(asRecipient.action(api.projectInvites.accept, { token })).rejects.toThrow('This invitation is unavailable')
})

test('the expiration boundary excludes the pending invite and prevents acceptance', async () => {
  vi.useFakeTimers()
  const start = new Date('2026-12-11T01:00:00Z')
  vi.setSystemTime(start)
  const { t, projectId, asOwner } = await setup()
  const { token, expiresAt } = await asOwner.action(api.projectInvites.create, { projectId, email: recipient.email })
  const duration = expiresAt - start.getTime()
  expect(duration).toBeGreaterThanOrEqual(7 * 86_400_000)
  expect(duration).toBeLessThan(7 * 86_400_000 + 1000)

  vi.setSystemTime(expiresAt)
  expect(await asOwner.query(api.projectInvites.list, { projectId })).toEqual([])
  const asRecipient = t.withIdentity(recipient)
  await expect(asRecipient.action(api.projectInvites.accept, { token })).rejects.toThrow('This invitation is unavailable')
  expect(await asRecipient.query(api.projects.viewerMembership, { projectId })).toBeNull()
})

test('Firebase custom JWT verification uses the raw boolean claim when present', async () => {
  const { t, projectId, asOwner } = await setup()
  const { token } = await asOwner.action(api.projectInvites.create, { projectId, email: recipient.email })

  const camelCaseOnly = t.withIdentity({ issuer, subject: recipient.subject, email: recipient.email, emailVerified: true })
  await expect(camelCaseOnly.action(api.projectInvites.accept, { token })).rejects.toThrow('Verify your email')
  for (const email_verified of [false, 'true', null]) {
    const conflicting = t.withIdentity({ ...recipient, email_verified, emailVerified: true })
    await expect(conflicting.action(api.projectInvites.accept, { token })).rejects.toThrow('Verify your email')
  }
  const customIdentity = t.withIdentity(recipient)
  expect(await customIdentity.action(api.projectInvites.accept, { token })).toEqual({ projectId })
  expect(await customIdentity.query(api.projects.viewerMembership, { projectId })).toEqual({ projectId, role: 'member' })
})

test('removal cancels duplicate invites for the joined address and stale confirmations cannot remove a rejoin', async () => {
  const { t, projectId, otherProjectId, asOwner, asOther } = await setup()
  const asRecipient = t.withIdentity(recipient)
  const invite = () => asOwner.action(api.projectInvites.create, { projectId, email: recipient.email })
  const accepted = await invite()
  const duplicate = await invite()
  await asOwner.action(api.projectInvites.create, { projectId, email: 'elsewhere@example.test' })
  await asOther.action(api.projectInvites.create, { projectId: otherProjectId, email: recipient.email })
  await asRecipient.action(api.projectInvites.accept, { token: accepted.token })
  await t.mutation(internal.projects.addMember, { projectId: otherProjectId, firebaseUid: recipient.subject })
  const list = () => asOwner.query(api.projects.listMembers, { projectId })
  const member = (await list()).members[1]!
  expect(member.invitedEmail).toBe(recipient.email)
  expect((await asOther.query(api.projects.listMembers, { projectId: otherProjectId })).members[1]!.invitedEmail).toBeNull()
  const target = { projectId, membershipId: member.membershipId }
  await asOwner.mutation(api.projects.removeProjectMember, target)
  for (const { token } of [accepted, duplicate]) {
    await expect(asRecipient.action(api.projectInvites.accept, { token })).rejects.toThrow('unavailable')
  }
  expect(await asOwner.query(api.projectInvites.list, { projectId })).toMatchObject([{ email: 'elsewhere@example.test' }])
  expect(await asOther.query(api.projectInvites.list, { projectId: otherProjectId })).toMatchObject([{ email: recipient.email }])
  await asRecipient.action(api.projectInvites.accept, { token: (await invite()).token })
  await expect(asOwner.mutation(api.projects.removeProjectMember, target)).rejects.toThrow('Membership not found')
  expect((await list()).members[1]!.membershipId).not.toBe(target.membershipId)
})
