import assert from 'node:assert/strict'
import { file, sleep } from 'bun'
import { r2PartBytes } from '../media/r2-ingest'

const samplePath = process.argv[2]
const apiOrigin = process.env.HLX_SMOKE_MEDIA_ORIGIN
const apiKey = process.env.HLX_SMOKE_API_KEY
const otherKey = process.env.HLX_SMOKE_OTHER_API_KEY
if (!samplePath || !apiOrigin || !apiKey || !otherKey) {
  throw new Error('Pass an MP4 path and set HLX_SMOKE_MEDIA_ORIGIN, HLX_SMOKE_API_KEY, and HLX_SMOKE_OTHER_API_KEY.')
}

const sample = file(samplePath)
assert.ok(await sample.exists(), 'The test file does not exist.')
assert.ok(sample.size > r2PartBytes, 'Use an MP4 larger than 8 MiB to exercise two or more parts.')

function media(path: string, method = 'GET', token = apiKey, body?: string) {
  return fetch(new URL(path, apiOrigin), { method, body, headers: { Authorization: `Bearer ${token}`,
    ...(body ? { 'Content-Type': 'application/json' } : {}) } })
}

async function status(response: Response, expected: number, action: string) {
  const explanation = !response.ok && response.status !== expected ? await response.text() : ''
  assert.equal(response.status, expected, `${action}: ${response.status} ${explanation}`)
  return response
}

const created = await status(await media('/v1/uploads', 'POST', apiKey, JSON.stringify({ sizeBytes: sample.size })), 201, 'Create upload')
const { assetId, uploadId, uploadUrl, uploadToken } = await created.json() as {
  assetId: string; uploadId: string; uploadUrl: string; uploadToken: string
}
assert.ok(uploadToken, 'The API did not issue a multipart upload credential.')
const assetPath = `/v1/assets/${assetId}`
try {
  for (let offset = 0; offset < sample.size; offset += r2PartBytes) {
    const limit = Math.min(sample.size, offset + r2PartBytes)
    const bytes = await sample.slice(offset, limit).arrayBuffer()
    const headers = { Authorization: `Bearer ${uploadToken}`, 'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${offset}-${limit - 1}/${sample.size}` }
    const send = () => fetch(uploadUrl, { method: 'PUT', headers, body: bytes, redirect: 'manual' })
    const part = await status(await send(), limit === sample.size ? 201 : 308, 'Transfer upload part')
    if (offset === 0) {
      const retried = await status(await send(), 308, 'Repeat first part')
      assert.equal(retried.headers.get('Range'), part.headers.get('Range'))
    }
  }

  const deadline = Date.now() + 120_000
  while (true) {
    const asset = await (await status(await media(assetPath), 200, 'Read asset')).json() as {
      state: string; failureReason?: string
    }
    if (asset.state === 'ready') break
    assert.notEqual(asset.state, 'failed', asset.failureReason ?? 'Processing failed.')
    assert.ok(Date.now() < deadline, 'Timed out waiting for transcoding.')
    await sleep(1200)
  }

  await status(await media(assetPath, 'GET', otherKey), 404, 'Reject cross-project read')
  const privateInfo = await (await status(await media(`${assetPath}/playback`, 'POST'), 200, 'Issue private playback')).json() as {
    manifestUrl: string; posterUrl: string
  }
  await status(await fetch(privateInfo.manifestUrl.replace(/\/\d+\.[A-Za-z0-9_-]+\//, '/1.invalid/')), 403, 'Reject invalid playback grant')
  await status(await fetch(privateInfo.posterUrl), 200, 'Read private poster')

  const published = await (await status(await media(`${assetPath}/publish`, 'POST'), 200, 'Publish')).json() as { playbackId: string }
  const playback = await (await status(await media(`/v1/playbacks/${published.playbackId}`), 200, 'Resolve public playback')).json() as {
    manifestUrl: string
  }
  const manifest = await (await status(await fetch(playback.manifestUrl), 200, 'Read public manifest')).text()
  const variantPath = manifest.split('\n').find(line => line.endsWith('/index.m3u8'))
  assert.ok(variantPath, 'The public manifest does not include a rendition.')
  const variantUrl = new URL(variantPath, playback.manifestUrl)
  const playlist = await (await status(await fetch(variantUrl), 200, 'Read rendition playlist')).text()
  const segment = playlist.split('\n').find(line => line.endsWith('.m4s'))
  assert.ok(segment, 'The rendition does not include media segments.')
  await status(await fetch(new URL(segment, variantUrl)), 200, 'Read an HLS segment')
  console.log(`Verified upload ${uploadId}, asset ${assetId}, and playback ${published.playbackId}.`)
} finally {
  await status(await media(assetPath, 'DELETE'), 204, 'Delete smoke-test asset')
}
await status(await media(assetPath), 404, 'Confirm deletion')
