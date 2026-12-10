import { file, serve, which, write } from 'bun'
import { GoogleAuth } from 'google-auth-library'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { maxUploadBytes, spikeApi, type SpikeAsset, type SpikeUpload } from '../src/spike-contract'
import { InvalidVideo, transcode } from './transcode'

const bucketName = process.env.HLX_GCS_BUCKET
if (!bucketName) throw new Error('Set HLX_GCS_BUCKET to the dedicated spike bucket.')
if (!which('ffmpeg') || !which('ffprobe')) throw new Error('Install FFmpeg and FFprobe to run the spike.')

const emulator = process.env.STORAGE_EMULATOR_HOST
const storageOrigin = emulator ?? 'https://storage.googleapis.com'
const storageAuth = emulator ? null : new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/devstorage.read_write'] })
const objectsPath = `/storage/v1/b/${encodeURIComponent(bucketName)}/o`
const uploadPath = `/upload${objectsPath}`
const workDir = await mkdtemp(join(tmpdir(), 'hlx-spike-'))
type Asset = { sourceSize: number; status: SpikeAsset }
const assets = new Map<string, Asset>()

function error(message: string, status: number) {
  return Response.json({ error: message }, { status })
}

async function storageRequest(path: string, options?: RequestInit) {
  const headers = new Headers(options?.headers)
  if (storageAuth) {
    const token = await storageAuth.getAccessToken()
    if (!token) throw new Error('Could not authenticate to Cloud Storage.')
    headers.set('Authorization', `Bearer ${token}`)
  }
  return fetch(new URL(path, storageOrigin), { ...options, headers, redirect: 'error' })
}

function sourceKey(id: string) {
  return `spike/${id}/source.mp4`
}

async function createUpload(request: Request) {
  const origin = request.headers.get('origin')
  if (origin !== 'http://127.0.0.1:3000') return error('Open the HLX spike frontend on port 3000.', 403)

  const body = await request.json().catch(() => null)
  const size = body?.size
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > maxUploadBytes) {
    return error('Choose a non-empty MP4 up to 2 GB.', 400)
  }

  const assetId = crypto.randomUUID()
  const query = new URLSearchParams({ uploadType: 'resumable', name: sourceKey(assetId), ifGenerationMatch: '0' })
  const session = await storageRequest(`${uploadPath}?${query}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Upload-Content-Length': String(size) },
    body: JSON.stringify({ contentType: 'video/mp4' }),
  })
  const uploadUrl = session.headers.get('Location')
  if (!session.ok || !uploadUrl) throw new Error('Storage did not create an upload session.')

  assets.set(assetId, { sourceSize: size, status: { id: assetId, state: 'awaiting_upload' } })
  return Response.json({ assetId, uploadUrl } satisfies SpikeUpload, { status: 201 })
}

async function processAsset(id: string, asset: Asset) {
  const path = `${objectsPath}/${encodeURIComponent(sourceKey(id))}`
  const response = await storageRequest(path)
  if (response.status === 404) {
    asset.status = { id, state: 'awaiting_upload' }
    return
  }
  if (!response.ok) throw new Error(`Storage metadata request failed (${response.status}).`)
  const metadata = await response.json() as { size: string; generation: string }
  if (Number(metadata.size) !== asset.sourceSize) {
    throw new InvalidVideo('The uploaded file size does not match the upload request.')
  }

  const directory = join(workDir, id)
  const source = join(directory, 'source.mp4')
  await mkdir(directory, { recursive: true })
  try {
    const download = await storageRequest(`${path}?${new URLSearchParams({ alt: 'media', generation: metadata.generation })}`)
    if (!download.ok) throw new Error(`Storage download failed (${download.status}).`)
    await write(source, download)
    await transcode(source, join(directory, 'media'))
  } finally {
    await rm(source, { force: true })
  }
  const base = `${spikeApi}/assets/${id}/media`
  asset.status = { id, state: 'ready', manifestUrl: `${base}/master.m3u8`, posterUrl: `${base}/poster.jpg` }
}

function completeUpload(id: string, asset: Asset) {
  if (asset.status.state === 'awaiting_upload') {
    asset.status = { id, state: 'processing' }
    void processAsset(id, asset).catch(reason => {
      if (!(reason instanceof InvalidVideo)) console.error(`Processing failed for ${id}.`)
      asset.status = {
        id,
        state: 'failed',
        error: reason instanceof InvalidVideo ? reason.message : 'The server could not process this video.',
      }
    })
  }
  return Response.json(asset.status)
}

async function media(id: string, path: string) {
  const resource = file(join(workDir, id, 'media', path))
  if (!(await resource.exists())) return error('Media not found.', 404)

  const headers = new Headers()
  if (path.endsWith('.m4s')) headers.set('Content-Type', 'video/mp4')
  return new Response(resource, { headers })
}

const assetPath = /^\/api\/spike\/assets\/([0-9a-f-]+)(?:\/(complete|media\/(master\.m3u8|poster\.jpg|v\d+\/(?:index\.m3u8|init_\d+\.mp4|segment-\d+\.m4s))))?$/

const server = serve({
  hostname: '127.0.0.1',
  port: 3040,
  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === `${spikeApi}/uploads` && request.method === 'POST') {
      try {
        return await createUpload(request)
      } catch {
        return error('Could not start a storage upload. Check the spike bucket configuration.', 502)
      }
    }

    const [, id, action, resource] = assetPath.exec(path) ?? []
    const asset = assets.get(id)
    if (!asset) return error('Asset not found.', 404)
    if (request.method === 'POST' && action === 'complete') return completeUpload(id, asset)
    if (request.method === 'GET' && !action) return Response.json(asset.status)
    if (request.method === 'GET' && resource && asset.status.state === 'ready') return media(id, resource)
    return error('Resource not found.', 404)
  },
})

console.log(`HLX spike API listening at ${server.url}`)
