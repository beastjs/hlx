/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const projectId = 'hlx-auth-test'
const issuer = `https://securetoken.google.com/${projectId}`

const owner = { issuer, subject: 'owner' }
const other = { issuer, subject: 'other' }

beforeEach(() => vi.stubEnv('FIREBASE_PROJECT_ID', projectId))
afterEach(() => vi.unstubAllEnvs())

test('projects and memberships are scoped to the verified caller', async () => {
  const t = convexTest(schema, modules)
  const first = await t.mutation(internal.projects.create, { name: 'First', ownerFirebaseUid: owner.subject })
  const second = await t.mutation(internal.projects.create, { name: 'Second', ownerFirebaseUid: other.subject })

  const asOwner = t.withIdentity(owner)
  const asOther = t.withIdentity(other)
  expect(await asOwner.query(api.projects.viewerMembership, { projectId: first })).toEqual({ projectId: first, role: 'owner' })
  expect(await asOther.query(api.projects.viewerMembership, { projectId: second })).toEqual({ projectId: second, role: 'owner' })
  expect(await asOwner.query(api.projects.list, {})).toEqual({
    projects: [{ projectId: first, name: 'First', role: 'owner' }],
    nextCursor: null,
  })
  expect(await asOther.query(api.projects.viewerMembership, { projectId: first })).toBeNull()
  expect(await t.query(api.projects.viewerMembership, { projectId: first })).toBeNull()
  expect(await t.query(api.projects.list, {})).toEqual({ projects: [], nextCursor: null })

  const wrongIssuer = t.withIdentity({ ...owner, issuer: 'https://securetoken.google.com/other-project' })
  expect(await wrongIssuer.query(api.projects.viewerMembership, { projectId: first })).toBeNull()
})

test('operator provisioning is idempotent and revocation removes project access', async () => {
  const t = convexTest(schema, modules)
  const project = await t.mutation(internal.projects.create, { name: 'Shared', ownerFirebaseUid: owner.subject })
  const asOther = t.withIdentity(other)
  expect(await asOther.query(api.users.viewer, {})).toBeNull()

  await t.mutation(internal.projects.addMember, { projectId: project, firebaseUid: other.subject })
  await t.mutation(internal.projects.addMember, { projectId: project, firebaseUid: other.subject })
  await t.mutation(internal.projects.addMember, { projectId: project, firebaseUid: owner.subject })
  expect(await asOther.query(api.projects.list, {})).toEqual({
    projects: [{ projectId: project, name: 'Shared', role: 'member' }],
    nextCursor: null,
  })

  const member = await asOther.query(api.users.viewer, {})
  const owningUser = await t.withIdentity(owner).query(api.users.viewer, {})
  if (!member || !owningUser) throw new Error('Both users must be provisioned.')

  const revoke = { projectId: project, userId: member.userId }
  await t.mutation(internal.projects.removeMember, revoke)
  await t.mutation(internal.projects.removeMember, revoke)
  expect(await asOther.query(api.projects.viewerMembership, { projectId: project })).toBeNull()
  expect(await asOther.query(api.projects.list, {})).toEqual({ projects: [], nextCursor: null })
  await expect(t.mutation(internal.projects.removeMember, { projectId: project, userId: owningUser.userId }))
    .rejects.toThrow('The project owner cannot be removed.')
})

test('a user can edit only their own profile and preferences', async () => {
  const t = convexTest(schema, modules)
  const project = await t.mutation(internal.projects.create, { name: 'Shared', ownerFirebaseUid: owner.subject })
  await t.mutation(internal.projects.addMember, { projectId: project, firebaseUid: other.subject })

  const asOwner = t.withIdentity(owner)
  const asOther = t.withIdentity(other)
  const ownerProfile = await asOwner.mutation(api.users.updatePreferences, { displayName: ' Owner ', theme: 'dark' })
  expect(ownerProfile).toEqual({ userId: expect.any(String), displayName: 'Owner', theme: 'dark' })
  expect(await asOwner.query(api.users.viewer, {})).toEqual(ownerProfile)
  expect(await asOther.query(api.users.viewer, {})).toEqual({ userId: expect.any(String), displayName: null, theme: 'system' })
  expect(await t.query(api.users.viewer, {})).toBeNull()
  await expect(t.mutation(api.users.updatePreferences, { theme: 'light' })).rejects.toThrow('Profile access denied.')
})
