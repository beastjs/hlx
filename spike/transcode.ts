import { spawn } from 'bun'
import { mkdir } from 'node:fs/promises'
import { maxDurationSeconds } from '../src/spike-contract'

type MediaProbe = {
  format: { duration?: string; tags?: { major_brand?: string } }
  streams: { codec_type: string; codec_name: string; width?: number; height?: number }[]
}

async function run(program: string, args: string[], cwd?: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const child = spawn([program, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', signal })
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(error.trim() || `${program} failed.`)
  return output
}

export class InvalidVideo extends Error {}

export async function transcode(source: string, output: string, signal?: AbortSignal) {
  let probe: MediaProbe
  try {
    const json = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', source], undefined, signal)
    probe = JSON.parse(json)
  } catch {
    signal?.throwIfAborted()
    throw new InvalidVideo('This file could not be read as an MP4 video.')
  }

  const video = probe.streams.find(stream => stream.codec_type === 'video')
  const audio = probe.streams.find(stream => stream.codec_type === 'audio')
  const duration = Number(probe.format.duration)
  const brand = probe.format.tags?.major_brand
  if (!video?.width || !video.height || video.codec_name !== 'h264' || !brand || brand === 'qt  ' ||
      (audio && audio.codec_name !== 'aac')) {
    throw new InvalidVideo('Choose an MP4 with H.264 video and optional AAC audio.')
  }
  if (!Number.isFinite(duration) || duration <= 0 || duration > maxDurationSeconds) {
    throw new InvalidVideo('Choose a video up to 30 minutes long.')
  }

  const shortSide = Math.min(video.width, video.height)
  const ladder = [{ height: 360, bitrate: 750 }, { height: 720, bitrate: 2400 }, { height: 1080, bitrate: 4500 }]
  const supported = ladder.filter(rendition => rendition.height <= shortSide)
  const renditions = supported.length ? supported : ladder.slice(0, 1)
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', source]
  const variantMap: string[] = []

  await mkdir(output, { recursive: true })
  for (const [index, { height, bitrate }] of renditions.entries()) {
    const longSide = Math.floor(height * 16 / 9 / 2) * 2
    // Bound both dimensions and preserve the input orientation and aspect ratio.
    const scale = `scale=w='min(iw,if(gte(iw,ih),${longSide},${height}))':h='min(ih,if(gte(iw,ih),${height},${longSide}))':force_original_aspect_ratio=decrease:force_divisible_by=2`
    args.push('-map', '0:v:0', `-filter:v:${index}`, scale, `-b:v:${index}`, `${bitrate}k`)
    if (audio) args.push('-map', '0:a:0')
    variantMap.push(audio ? `v:${index},a:${index}` : `v:${index}`)
  }

  await run('ffmpeg', [
    ...args,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-threads:v', '2',
    '-flags', '+cgop', '-force_key_frames', 'expr:gte(t,n_forced*2)',
    ...(audio ? ['-c:a', 'aac', '-b:a', '96k', '-ac', '2'] : []),
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
    '-master_pl_name', 'master.m3u8', '-var_stream_map', variantMap.join(' '),
    // FFmpeg leaves %v literal when there is only one variant.
    '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', renditions.length === 1 ? 'init_0.mp4' : 'init_%v.mp4',
    '-hls_segment_filename', 'v%v/segment-%05d.m4s', 'v%v/index.m3u8',
  ], output, signal)

  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', source,
    '-map', '0:v:0', '-frames:v', '1', '-vf', "scale=w='min(iw,640)':h=-2", 'poster.jpg',
  ], output, signal)
}
