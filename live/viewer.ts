import '@videojs/html/video/player'
import '@videojs/html/video/skin'
import '@videojs/html/media/hlsjs-video'
import { monitorPlayback } from '../src/lib/playback-monitor'

const status = document.querySelector<HTMLElement>('#status')!
const notice = document.querySelector<HTMLElement>('#notice')!
const detail = document.querySelector('#detail')!
const time = document.querySelector('time')!
const copy = document.querySelector('button')!
const channel = /^\/watch\/([a-f0-9]{32})$/.exec(location.pathname)?.[1]
if (channel) document.querySelector('h1')!.textContent = 'Live channel · ' + channel.slice(0, 8)
const broadcastLabel = document.body.hasAttribute('data-public-watch') ? 'Live broadcast' : 'Local broadcast'
let manifest = ''
let session: string | null = null
let dispose: (() => void) | undefined
let wasLive = false

function reset(label: string, message: string) {
  session = null
  dispose?.()
  dispose = undefined
  status.textContent = label
  status.removeAttribute('data-live')
  notice.hidden = false
  notice.querySelector('span')!.textContent = message
  detail.textContent = broadcastLabel
  time.textContent = ''
}

function watch(startedAt: string) {
  reset('Starting', 'Buffering the live stream…')
  session = startedAt
  const player = document.createElement('video-player')
  player.innerHTML = '<video-skin><hlsjs-video muted autoplay playsinline></hlsjs-video></video-skin>'
  const video = player.querySelector('hlsjs-video')!
  const onFailure = () => {
    if (player.isConnected && session === startedAt) reset('Reconnecting', 'Reconnecting to the broadcast…')
  }
  const stop = monitorPlayback(video, onFailure)
  dispose = () => {
    stop()
    video.pause()
    player.remove()
  }
  video.addEventListener('playing', () => {
    if (!player.isConnected) return
    wasLive = true
    status.textContent = 'Live'
    status.setAttribute('data-live', '')
    detail.textContent = video.videoHeight ? video.videoHeight + 'p · HLS · ' + broadcastLabel : 'HLS · ' + broadcastLabel
    notice.hidden = true
  })
  video.addEventListener('ended', onFailure, { once: true })
  notice.before(player)
  video.muted = true
  video.src = manifest
  video.play().catch(() => {
    if (player.isConnected && !video.error) notice.hidden = true
  })
}

async function refresh() {
  try {
    const response = await fetch(channel ? '/api/live/' + channel : '/api/live', { signal: AbortSignal.timeout(3000) })
    if (!response.ok) throw new Error()
    const { startedAt, manifestUrl } = await response.json() as { startedAt: string | null; manifestUrl: string }
    manifest = manifestUrl
    if (!startedAt) {
      reset('Offline', wasLive ? 'Broadcast ended. Playback resumes when the encoder reconnects.' : 'Waiting for the broadcaster…')
    } else {
      if (session !== startedAt) watch(startedAt)
      const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000))
      time.textContent = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(n => String(n).padStart(2, '0')).join(':')
    }
  } catch {
    reset('Disconnected', 'The relay is unavailable. Retrying…')
  } finally {
    copy.disabled = !manifest
    setTimeout(refresh, 1000)
  }
}

copy.disabled = true
copy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(new URL(manifest, location.origin).href)
    copy.querySelector('span')!.textContent = 'Copied'
    setTimeout(() => { copy.querySelector('span')!.textContent = 'Copy HLS link' }, 1800)
  } catch { window.prompt('HLS link', new URL(manifest, location.origin).href) }
}
void refresh()
