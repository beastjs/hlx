// bun hlx-upload.mjs ./clip.mp4 [--publish]
const origin = process.env.HLX_MEDIA_ORIGIN
const key = process.env.HLX_API_KEY
const partSize = 8 * 1024 * 1024

async function request(path, method = 'GET', body) {
  const response = await fetch(new URL(path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: 'Bearer ' + key,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
  })
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}))
    throw new Error(`${method} ${path} (${response.status}) ${detail.error || response.statusText}`)
  }
  return response.json()
}

async function sendPart(url, token, file, start, end) {
  const bytes = await file.slice(start, end).arrayBuffer()
  for (let attempt = 0; ; attempt++) {
    let response
    try {
      response = await fetch(url, {
        method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(60_000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes ${start}-${end - 1}/${file.size}`,
        },
        body: bytes,
      })
    } catch (error) {
      if (attempt === 3) throw error
    }
    if (response) {
      const { status, headers } = response
      await response.body?.cancel()
      if (end === file.size && status === 201) return
      if (end < file.size && status === 308 && headers.get('Range') === `bytes=0-${end - 1}`) return
      if (attempt === 3 || (status < 500 && status !== 408 && status !== 429)) {
        throw new Error(`Unexpected upload response ${status} at byte ${start}`)
      }
    }
    const delay = Number(response?.headers.get('Retry-After')) || 2 ** attempt
    await Bun.sleep(delay * 1000)
  }
}

export async function upload(file, publish = false) {
  if (!key || !origin || !origin.startsWith('https://') || new URL(origin).origin !== origin) {
    throw new Error('Set HLX_API_KEY and HLX_MEDIA_ORIGIN to the key and HTTPS origin for the same environment.')
  }
  if (!file.size || file.size > 2_000_000_000) throw new Error('Choose a non-empty MP4 up to 2 GB.')
  const { assetId, uploadUrl, uploadToken } = await request('/v1/uploads', 'POST', { sizeBytes: file.size })
  console.error('Asset', assetId)
  if (new URL(uploadUrl).origin !== new URL(origin).origin) throw new Error('Unexpected upload origin.')
  for (let offset = 0; offset < file.size; offset += partSize) {
    await sendPart(uploadUrl, uploadToken, file, offset, Math.min(file.size, offset + partSize))
  }
  const path = '/v1/assets/' + assetId
  const deadline = Date.now() + 30 * 60_000
  while (Date.now() < deadline) {
    const asset = await request(path)
    if (asset.state === 'failed') throw new Error(asset.failureReason || 'Processing failed.')
    if (asset.state === 'ready') {
      if (!publish) return asset
      return request(path + '/publish', 'POST')
    }
    await Bun.sleep(3000)
  }
  throw new Error('Still processing. Check ' + path + ' before uploading again.')
}

if (import.meta.main) {
  const [, , path, option] = Bun.argv
  if (!path || (option && option !== '--publish')) throw new Error('Usage: bun hlx-upload.mjs ./clip.mp4 [--publish]')
  const asset = await upload(Bun.file(path), option === '--publish')
  if (asset.embedUrl) {
    const src = new URL(asset.embedUrl)
    if (src.protocol !== 'https:') throw new Error('Unexpected embed URL.')
    console.log(`<iframe src="${src.href}" title="Video" style="width:100%;aspect-ratio:16/9;border:0" allowfullscreen></iframe>`)
  } else {
    console.log('Ready for private preview', asset.id)
  }
}
