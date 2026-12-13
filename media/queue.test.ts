import { expect, jest, test } from 'bun:test'
import { mkdir } from 'node:fs/promises'
import { runMediaQueue } from './container'
import { createConvexJobs } from './convex-store'
import type { MediaJob, TranscodeResult } from './jobs'
import { createProjectCapacity } from './quota'
import { deletePrefix, outputPrefix, processCleanup, processTranscode } from './worker'

const job: MediaJob = {
  id: 'job', assetId: 'video', projectId: 'project', attempt: 1,
  bucket: 'source', objectKey: 'upload', generation: 'etag', multipartId: null,
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

test('two encodes leave room for cleanup, then drain without claiming more on shutdown', async () => {
  const full = gate()
  const release = gate()
  const cleaned = gate()
  const claims: string[] = []
  const finished: string[] = []
  let stop = false
  const jobs = {
    async claim(kind: 'transcode' | 'cleanup') {
      claims.push(kind)
      return { ...job, id: String(claims.length) }
    },
  }
  const encodes = runMediaQueue(jobs, 'transcode', async item => {
    if (item.id === '2') full.open()
    await release.wait
    finished.push(item.id)
  }, () => stop)
  await full.wait
  const cleanup = runMediaQueue(jobs, 'cleanup', async () => {
    cleaned.open()
    await release.wait
  }, () => stop)
  await cleaned.wait
  stop = true
  expect(finished).toEqual([])
  release.open()
  await Promise.all([encodes, cleanup])
  expect(claims).toEqual(['transcode', 'transcode', 'cleanup'])
  expect(finished.sort()).toEqual(['1', '2'])
})

test('a failed job frees a slot while a slower encode is still running', async () => {
  const slow = gate()
  const third = gate()
  const starts: string[] = []
  let stop = false
  const queue = runMediaQueue({
    claim: async () => ({ ...job, id: String(starts.length + 1) }),
  }, 'transcode', async item => {
    starts.push(item.id)
    if (item.id === '1') await slow.wait
    if (item.id === '2') throw new Error('Worker failed')
    if (item.id === '3') {
      stop = true
      third.open()
    }
  }, () => stop)
  await third.wait
  slow.open()
  await queue
  expect(starts).toEqual(['1', '2', '3'])
})

test('cleanup bounds concurrent deletes, respects the prefix and drains each page before listing more', async () => {
  const prefix = outputPrefix(job)
  const keys = Array.from({ length: 19 }, (_, i) => prefix + i)
  const deleted: string[] = []
  let active = 0
  let peak = 0
  await deletePrefix({
    async list(bucket, path, cursor) {
      expect([bucket, path]).toEqual(['output', prefix])
      expect(active).toBe(0)
      if (cursor) expect(deleted).toHaveLength(18)
      return { keys: cursor ? keys.slice(18) : ['other/video', ...keys.slice(0, 18)],
        bytes: 0, nextPageToken: cursor ? undefined : 'next' }
    },
    async delete(_, key) {
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      deleted.push(key)
      active--
    },
  }, 'output', prefix)
  expect(peak).toBe(8)
  expect(deleted.sort()).toEqual(keys.sort())
})

test('a lost cleanup lease stops new deletes and does not report success', async () => {
  const started = gate()
  const release = gate()
  const results: boolean[] = []
  let count = 0
  const jobs = {
    ...createConvexJobs(async () => { throw new Error('Unexpected operation') }),
    renew: async () => false,
    finishCleanup: async (_: MediaJob, success: boolean) => { results.push(success) },
  }
  jest.useFakeTimers()
  try {
    const pending = processCleanup(jobs, { ...job, bucket: null }, {
      abortMultipart: async () => {},
      list: async (_, prefix) => ({ keys: Array.from({ length: 20 }, (_, i) => prefix + i),
        bytes: 0, nextPageToken: undefined }),
      async delete() {
        if (++count === 8) started.open()
        await release.wait
      },
    }, 'output')
    await started.wait
    jest.advanceTimersByTime(10_000)
    await Promise.resolve()
    expect(results).toEqual([])
    release.open()
    await pending
    expect(count).toBe(8)
    expect(results).toEqual([false])
  } finally {
    jest.useRealTimers()
  }
})

for (const [scenario, description] of Object.entries({
  ready: 'a ready result requires every output PUT',
  uncertain: 'an uncertain PUT keeps its hold after sibling writes settle',
  expired: 'a lost lease prevents publication and cleans completed writes before releasing quota',
})) {
  test(description, async () => {
    const release = gate()
    const started = gate()
    const events: string[] = []
    const keys: string[] = []
    const jobs = {
      ...createConvexJobs(async () => { throw new Error('Unexpected operation') }),
      renew: async () => scenario !== 'expired',
      async reserveOutput(_: MediaJob, bytes: number) {
        events.push('reserve ' + bytes)
        return { kind: 'accepted' as const }
      },
      async finishTranscode(_: MediaJob, result: TranscodeResult) {
        events.push(result.state)
        return true
      },
      async releaseOutput() { events.push('release') },
    }
    const storage = {
      read: async () => new Response('source'),
      async write(_: string, key: string, body: Blob) {
        keys.push(key)
        if (keys.length === 8) started.open()
        if (scenario === 'uncertain' && keys.length === 1) throw new Error('Lost PUT response')
        await release.wait
        events.push(await body.text())
      },
      async list(_: string, prefix: string) {
        events.push('clean ' + prefix)
        return { keys: [], bytes: 0, nextPageToken: undefined }
      },
      delete: async () => {},
    }
    const capacity = createProjectCapacity(async <T>() => ({ revision: 0 }) as T, storage, [])
    if (scenario === 'expired') jest.useFakeTimers()
    const pending = processTranscode(jobs, job, storage, 'output', capacity, async (_, output) => {
      await mkdir(output)
      for (let i = 0; i < 12; i++) await Bun.write(output + '/' + i + '.m4s', 'ok')
    })
    try {
      await started.wait
      expect(keys).toHaveLength(8)
      expect(events).toEqual(['reserve 24'])
      if (scenario === 'expired') {
        jest.advanceTimersByTime(10_000)
        await Promise.resolve()
      }
      release.open()
      await pending
    } finally {
      if (scenario === 'expired') jest.useRealTimers()
    }
    expect(new Set(keys).size).toBe(scenario === 'ready' ? 12 : 8)
    expect(keys.every(key => key.startsWith(outputPrefix(job)))).toBe(true)
    const clean = 'clean ' + outputPrefix(job)
    if (scenario === 'ready') {
      expect(events).toEqual(['reserve 24', ...Array(12).fill('ok'), 'ready'])
    } else if (scenario === 'expired') {
      expect(events).toEqual(['reserve 24', ...Array(8).fill('ok'), clean, 'release'])
    } else {
      expect(events).toEqual(['reserve 24', ...Array(7).fill('ok'), 'queued', clean])
    }
  })
}
