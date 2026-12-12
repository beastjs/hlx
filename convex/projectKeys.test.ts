/// <reference types="vite/client" />

import { convexTest } from 'convex-test'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

const modules = import.meta.glob(['./**/*.ts', '!./**/*.test.ts'])
const identity = (subject: string) => ({ issuer: 'https://securetoken.google.com/key-test', subject })
const media = internal.mediaAssets
const keys = api.projectKeys

beforeEach(() => {
  vi.stubEnv('FIREBASE_PROJECT_ID', 'key-test')
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-12T00:00:00Z'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

async function setup() {
  const t = convexTest(schema, modules)
  const projectId = await t.mutation(internal.projects.create, { name: 'A', ownerFirebaseUid: 'owner' })
  const other = await t.mutation(internal.projects.create, { name: 'B', ownerFirebaseUid: 'other' })
  await t.mutation(internal.projects.addMember, { projectId, firebaseUid: 'member' })
  await t.mutation(media.issueKey, { projectId, keyId: 'original', tokenHash: 'hash-one' })
  await t.mutation(media.issueKey, { projectId: other, keyId: 'foreign', tokenHash: 'hash-two' })
  return { t, projectId, other, owner: t.withIdentity(identity('owner')) }
}

test('only a current project owner can read or name keys, including legacy keys', async () => {
  const { t, owner, projectId, other } = await setup()
  const edit = { projectId, keyId: 'original', name: 'Uploader' }
  for (const caller of [t, t.withIdentity(identity('member')), t.withIdentity(identity('other')),
    t.withIdentity({ ...identity('owner'), issuer: 'https://securetoken.google.com/wrong' })]) {
    for (const revoked of [true, false]) {
      await expect(caller.query(keys.list, { projectId, revoked })).rejects.toThrow('Only project owners')
    }
    await expect(caller.mutation(keys.rename, edit)).rejects.toThrow('Only project owners')
  }
  await expect(owner.mutation(keys.rename, { ...edit, keyId: 'foreign' })).rejects.toThrow('Active key not found')
  expect(await t.mutation(media.revokeKey, { projectId: other, keyId: 'original' })).toBe(false)
  for (const name of ['   ', 'x'.repeat(81)]) {
    await expect(owner.mutation(keys.rename, { ...edit, name })).rejects.toThrow('1 to 80')
  }
  await expect(owner.mutation(keys.rename, { ...edit, name: 'hlx_' + 'x'.repeat(43) })).rejects.toThrow('without an API token')
  expect(await owner.query(keys.list, { projectId, revoked: false })).toEqual({
    keys: [{ id: 'original', name: null, createdAt: expect.any(Number), revokedAt: null }], nextCursor: null,
  })
  await owner.mutation(keys.rename, { ...edit, name: '  Uploader  ' })
  expect((await owner.query(keys.list, { projectId, revoked: false })).keys[0].name).toBe('Uploader')
})

test('rotation preserves both keys until explicit revocation, then keeps metadata only in history', async () => {
  const { t, owner, projectId } = await setup()
  const original = { projectId, keyId: 'original' }
  await owner.mutation(keys.rename, { ...original, name: 'Worker' })
  await t.mutation(media.issueKey, { projectId, keyId: 'replacement', tokenHash: 'hash-three' })
  const resolve = (tokenHash: string) => t.query(media.resolveKey, { tokenHash })
  expect(await resolve('hash-one')).toBe(projectId)
  expect(await resolve('hash-three')).toBe(projectId)
  const issued = await owner.query(keys.list, { projectId, revoked: false })
  expect(issued.keys.map(key => key.id)).toEqual(['replacement', 'original'])
  expect(await t.mutation(media.revokeKey, original)).toBe(true)
  const history = await owner.query(keys.list, { projectId, revoked: true })
  expect(history.keys).toEqual([{ ...issued.keys[1], revokedAt: expect.any(Number) }])
  vi.advanceTimersByTime(1000)
  expect(await t.mutation(media.revokeKey, original)).toBe(true)
  expect(await resolve('hash-one')).toBeNull()
  expect(await resolve('hash-three')).toBe(projectId)
  await expect(owner.mutation(keys.rename, { ...original, name: 'Edited' })).rejects.toThrow('Active key not found')
  expect((await owner.query(keys.list, { projectId, revoked: false })).keys).toEqual([issued.keys[0]])
  expect(await owner.query(keys.list, { projectId, revoked: true })).toEqual(history)
})

test('the owner can reach older keys through project-scoped pages', async () => {
  const { t, owner, projectId } = await setup()
  await t.run(async ({ db }) => {
    for (let i = 0; i < 25; i++) {
      await db.insert('mediaApiKeys', { projectId, keyId: String(i), tokenHash: 'fixture-' + i })
    }
  })
  const first = await owner.query(keys.list, { projectId, revoked: false })
  expect(first.keys).toHaveLength(25)
  expect(first.nextCursor).toBeTruthy()
  const last = await owner.query(keys.list, { projectId, revoked: false, cursor: first.nextCursor! })
  expect(last.keys.map(key => key.id)).toEqual(['original'])
  expect(last.nextCursor).toBeNull()
})
