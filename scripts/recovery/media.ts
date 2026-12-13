import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { digest } from '../../media/convex-store'
import { r2PartBytes } from '../../media/r2-ingest'
import { mediaContentType, processTranscode } from '../../media/worker'
import { transcode } from '../../spike/transcode'
import { originals, outputs, type Sandbox } from './local'

export function fixture(path: string, large: boolean) {
  const video = large ? 'testsrc2=size=1280x720:rate=30' : 'color=c=blue:size=640x360:rate=24'
  execFileSync('ffmpeg', ['-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', video, '-f', 'lavfi', '-i',
    'sine=frequency=440', '-t', large ? '8' : '3', '-c:v', 'libx264', '-threads', '3', '-b:v', large ? '10M' : '300k',
    '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', path])
  if (large) assert(Bun.file(path).size > r2PartBytes)
}

export async function publish(s: Sandbox, project: string, path: string) {
  const file = Bun.file(path)
  const upload = await s.ingest.createUpload(project, file.size)
  for (let offset = 0; offset < file.size; offset += r2PartBytes) {
    const end = Math.min(offset + r2PartBytes, file.size)
    const request = new Request(upload.uploadUrl, { method: 'PUT', body: file.slice(offset, end),
      headers: { Authorization: 'Bearer ' + upload.uploadToken, 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + file.size } })
    const response = await s.ingest.receivePart(request, upload.uploadId)
    assert.equal(response.status, end === file.size ? 201 : 308)
  }
  const job = await s.jobs.claim('transcode')
  assert(job && job.assetId === upload.assetId)
  await processTranscode(s.jobs, job, s.storage, outputs, s.capacity)
  const result = await s.store.publishAsset(project, job.assetId)
  assert(result.kind === 'published' && result.asset.embedUrl && result.asset.playbackId)
  return { id: job.assetId, embed: result.asset.embedUrl, playback: result.asset.playbackId }
}

export async function original(s: Sandbox, key: string, etag: string) {
  const response = await s.storage.read(originals, key, etag)
  assert(response?.ok)
  return new Uint8Array(await response.arrayBuffer())
}

export async function rebuild(s: Sandbox, file: string, key: string, etag: string, prefix: string) {
  const bytes = await Bun.file(file).bytes()
  // Reproduce the multipart boundaries so a restored ETag can be verified
  // against the stored generation. A different provider may require rebinding.
  const id = await s.storage.createMultipart(originals, key)
  const parts: { partNumber: number; etag: string }[] = []
  for (let start = 0; start < bytes.length; start += r2PartBytes) {
    const partNumber = parts.length + 1
    const etag = await s.storage.uploadPart(originals, key, id, partNumber, bytes.slice(start, start + r2PartBytes))
    parts.push({ partNumber, etag })
  }
  await s.storage.completeMultipart(originals, key, id, parts)
  assert.equal(digest(await original(s, key, etag)), digest(bytes))
  const dir = file + '.hls'
  await transcode(file, dir)
  let size = bytes.length
  const files = Array.from(new Bun.Glob('**/*').scanSync({ cwd: dir, onlyFiles: true }))
  assert(files.includes('master.m3u8') && files.includes('poster.jpg') && files.includes('v1/index.m3u8'))
  for (const entry of files) {
    const body = Bun.file(join(dir, entry))
    await s.storage.write(outputs, prefix + entry, body, mediaContentType(entry))
    const stored = await s.storage.read(outputs, prefix + entry)
    assert(stored?.ok)
    assert.equal(digest(new Uint8Array(await stored.arrayBuffer())), digest(await body.bytes()))
    size += body.size
  }
  console.log('Verified original bytes', bytes.length, 'parts', parts.length, 'HLS and poster objects', files.length)
  return size
}
