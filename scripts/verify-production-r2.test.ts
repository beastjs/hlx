import { expect, mock, test } from 'bun:test'
import { production } from '../media/deployment'
import { verifyStorage } from './verify-production-r2'

const denied = { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }
const probe = () => ({ list: mock(async (_bucket: string) => { throw denied }) })
const report = () => {}

function fixture() {
  const objects = new Map<string, Blob>()
  return {
    write: mock(async (bucket: string, key: string, data: Blob) => { objects.set(bucket + '/' + key, data) }),
    delete: mock(async (bucket: string, key: string) => { objects.delete(bucket + '/' + key) }),
    read: async (bucket: string, key: string) => new Response(objects.get(bucket + '/' + key)),
    head: async (bucket: string, key: string) => {
      const body = objects.get(bucket + '/' + key)
      return body ? { size: body.size, etag: 'fixture' } : null
    },
    list: async (bucket: string) => ({
      keys: Array.from(objects.keys(), name => name.slice(bucket.length + 1)), bytes: 0, nextPageToken: undefined,
    }),
  }
}

test('the live verifier probes excluded buckets read-only and cleans up both media objects', async () => {
  const storage = fixture()
  const excluded = probe()
  await verifyStorage(storage, excluded, report)
  expect(excluded.list.mock.calls.map(([bucket]) => bucket)).toEqual([
    production.backups, 'hlx-staging-originals', 'hlx-staging-renditions', 'hlx-staging-convex-backups',
  ])
  expect(storage.write.mock.calls.map(([bucket]) => bucket)).toEqual([production.originals, production.renditions])
  expect(storage.delete.mock.calls).toEqual(storage.write.mock.calls.map(([bucket, key]) => [bucket, key]))
})

test('unexpected access, signature errors and missing buckets stop verification before any write', async () => {
  const storage = fixture()
  await expect(verifyStorage(storage, storage, report)).rejects.toThrow('Unexpected list permission')
  for (const error of [{ ...denied, name: 'SignatureDoesNotMatch' }, { ...denied, $metadata: { httpStatusCode: 404 } }]) {
    await expect(verifyStorage(storage, { list: async () => { throw error } }, report)).rejects.toBe(error)
  }
  expect(storage.write).not.toHaveBeenCalled()
})

test('failed readback cleans up, rejected writes never delete, and failed cleanup blocks success', async () => {
  const storage = fixture()
  await expect(verifyStorage({ ...storage, read: async () => null }, probe(), report)).rejects.toThrow('Readback mismatch')
  expect(storage.delete).toHaveBeenCalledTimes(1)
  const conflict = async () => { throw new Error('Conflict') }
  await expect(verifyStorage({ ...storage, write: conflict }, probe(), report)).rejects.toThrow('Conflict')
  expect(storage.delete).toHaveBeenCalledTimes(1)
  await expect(verifyStorage({ ...storage, delete: async () => {} }, probe(), report)).rejects.toThrow('Cleanup incomplete')
})
