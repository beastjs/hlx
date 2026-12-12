import { execFileSync } from 'node:child_process'
import { sleep } from 'bun'

const ids = process.argv.slice(2)
if (!ids.length || ids.length > 4 || new Set(ids).size !== ids.length ||
    ids.some(id => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) {
  throw new Error('Pass one to four distinct staging asset IDs in the order to display.')
}

const deployment = 'wooden-sockeye-108'
console.error('Reading staging jobs on ' + deployment + '. Stop with Ctrl+C after cleanup.')
const query = `return await Promise.all(${JSON.stringify(ids)}.map(async id => {
  const asset = await ctx.db.query('mediaAssets').withIndex('by_asset_id', q => q.eq('assetId', id)).unique()
  if (!asset) return null
  const upload = await ctx.db.query('mediaUploads').withIndex('by_asset_id', q => q.eq('assetId', id)).unique()
  const job = kind => ctx.db.query('mediaJobs').withIndex('by_asset_and_kind',
    q => q.eq('assetId', id).eq('kind', kind)).unique()
  const encode = await job('transcode')
  const cleanup = await job('cleanup')
  return {
    state: asset.state, uploaded: upload?.completedAt, attempt: encode?.attempts,
    started: encode?.startedAt, ready: asset.readyAt, deleted: asset.deletedAt,
    cleanup: cleanup?.state, cleanupAttempt: cleanup?.attempts,
    removed: cleanup?.state === 'done' ? cleanup.availableAt : undefined,
  }
}))`

type Sample = {
  state: string; uploaded?: number; attempt?: number; started?: number; ready?: number
  deleted: number | null; cleanup?: string; cleanupAttempt?: number; removed?: number
}

// The runner clears startedAt on completion. Never infer a start time from a
// poll or from a later attempt. A missed first attempt leaves queueMs null.
const starts = new Map<number, number>()
const previous = new Map<number, string>()
function elapsed(start?: number | null, end?: number) {
  return start != null && end != null ? end - start : null
}

while (true) {
  const rows: (Sample | null)[] = JSON.parse(execFileSync('convex', [
    'run', '--deployment', deployment, '--inline-query', query,
  ], { encoding: 'utf8', timeout: 30_000 }))
  for (const [index, row] of rows.entries()) {
    if (!row) throw new Error('Staging asset ' + (index + 1) + ' was not found.')
    if (row.attempt === 1 && row.started != null) starts.set(index, row.started)
    const result = JSON.stringify({
      asset: index + 1, state: row.deleted === null ? row.state : 'deleted',
      attempt: row.attempt, queueMs: elapsed(row.uploaded, starts.get(index)),
      uploadToReadyMs: elapsed(row.uploaded, row.ready),
      cleanup: row.cleanup, cleanupAttempt: row.cleanupAttempt, deleteToCleanupMs: elapsed(row.deleted, row.removed),
    })
    if (previous.get(index) !== result) console.log(result)
    previous.set(index, result)
  }
  if (rows.every(row => row?.cleanup === 'done')) break
  await sleep(6000)
}
