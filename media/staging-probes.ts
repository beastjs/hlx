import { staging } from './deployment'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

async function request(url: string, status: number, init: RequestInit = {}, timeout = 10_000) {
  const response = await fetch(url, {
    ...init, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeout),
  })
  if (response.status !== status) {
    await response.body?.cancel()
    throw new Error('Unexpected probe response.')
  }
  return response
}

async function playlist(url: string) {
  const text = await (await request(url, 200)).text()
  const lines = text.trim().split(/\r?\n/)
  if (lines[0] !== '#EXTM3U') throw new Error('Invalid HLS playlist.')
  return { lines, first: lines.find(line => line && !line.startsWith('#')) }
}

// HLX emits small, self-contained fMP4 files with 32-bit box lengths.
// Check complete top-level boxes so a truncated download cannot pass on its header alone.
function completeFragment(data: ArrayBuffer, initialization: boolean) {
  const view = new DataView(data)
  const decoder = new TextDecoder()
  const boxes: string[] = []
  for (let offset = 0; offset < view.byteLength;) {
    if (view.byteLength - offset < 8) return false
    const size = view.getUint32(offset)
    if (size <= 8 || offset + size > view.byteLength) return false
    boxes.push(decoder.decode(new Uint8Array(data, offset + 4, 4)))
    offset += size
  }
  return initialization
    ? boxes[0] === 'ftyp' && boxes.includes('moov')
    : boxes.includes('moof') && boxes.indexOf('mdat') > boxes.indexOf('moof')
}

// Restrict every step to the same publication. Never follow a URL supplied by
// a lookup, playlist or upload response outside the staging media Worker.
export async function probePlayback(id: string) {
  if (!uuid.test(id)) throw new Error('Missing staging playback fixture.')
  const lookup = await request(staging.media + '/v1/playbacks/' + id, 200)
  const { manifestUrl } = await lookup.json() as { manifestUrl?: string }
  const base = staging.media + '/media/public/' + id + '/'
  if (manifestUrl !== base + 'master.m3u8') throw new Error('Unexpected manifest URL.')
  const { first: variant, lines: master } = await playlist(manifestUrl)
  if (!master.some(line => line.startsWith('#EXT-X-STREAM-INF:')) || !variant || !/^v\d+\/index\.m3u8$/.test(variant)) throw new Error('Missing HLS rendition.')
  const { lines, first } = await playlist(base + variant)
  const init = lines.find(line => line.startsWith('#EXT-X-MAP:'))?.match(/^#EXT-X-MAP:URI="(init_\d+\.mp4)"$/)?.[1]
  if (!init || !first || !/^segment-\d+\.m4s$/.test(first) ||
    !lines.some(line => line.startsWith('#EXTINF:')) || !lines.includes('#EXT-X-ENDLIST')) {
    throw new Error('Incomplete HLS rendition.')
  }
  const folder = base + variant.split('/')[0] + '/'
  for (const file of [init, first]) {
    const response = await request(folder + file, 200)
    if (!completeFragment(await response.arrayBuffer(), file === init)) {
      throw new Error('Invalid fragmented MP4.')
    }
  }
}

export async function probeUpload(project: string, key: string, fixture: Uint8Array) {
  if (!fixture.length || fixture.length > 64 * 1024) throw new Error('Invalid monitoring fixture.')
  const api = (path: string, status: number, method: string, body?: string, timeout?: number) =>
    request(staging.media + '/v1/' + path + '?projectId=' + encodeURIComponent(project), status, {
      method, body, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    }, timeout)

  const created = await api('uploads', 201, 'POST', JSON.stringify({ sizeBytes: fixture.length }))
  const { assetId, uploadId, uploadToken, uploadUrl } = await created.json() as Record<string, string>
  if (!assetId || !uuid.test(assetId)) throw new Error('Invalid monitoring asset.')
  const path = 'assets/' + assetId
  try {
    if (!uploadId || !uuid.test(uploadId) || !uploadToken || uploadUrl !== staging.media + '/v1/upload-parts/' + uploadId) {
      throw new Error('Invalid monitoring upload.')
    }
    const transfer = await request(uploadUrl, 201, {
      method: 'PUT', body: new Uint8Array(fixture),
      headers: { Authorization: 'Bearer ' + uploadToken, 'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-' + (fixture.length - 1) + '/' + fixture.length },
    }, 30_000)
    await transfer.body?.cancel()

    const start = Date.now()
    const deadline = start + 120_000
    while (Date.now() < deadline) {
      const response = await api(path, 200, 'GET', undefined, Math.max(1, Math.min(10_000, deadline - Date.now())))
      const asset = await response.json() as { id: string; state: string; playbackId: string | null }
      if (asset.id !== assetId || asset.playbackId !== null || asset.state === 'failed') throw new Error('Invalid monitoring asset state.')
      if (asset.state === 'ready' && Date.now() <= deadline) return Date.now() - start
      await new Promise(resolve => setTimeout(resolve, 5000))
    }
    throw new Error('Upload readiness exceeded two minutes.')
  } finally {
    // Never retry creation or sweep a library. Retire only this session.
    await api(path, 204, 'DELETE')
    await (await api(path, 404, 'GET')).body?.cancel()
  }
}
