import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binary } from './setup'
import { projectAuth, type Authorize, playbackPattern } from './project'
import { verifyListener, type SecureIngest } from './tls'

export const viewer = 'http://127.0.0.1:3080'
export const ingest = 'rtmp://127.0.0.1:1935/live'
export const manifest = 'http://127.0.0.1:8888/live/main/index.m3u8'
const channel = 'live/main'
const api = 'http://127.0.0.1:9997/v3'
const secret = () => randomBytes(24).toString('hex')

export function configuration(publish: string, control: string) {
  return {
    logLevel: 'warn', rtsp: false, srt: false, webrtc: false, moq: false,
    rtmp: true, rtmpAddress: '127.0.0.1:1935',
    hls: true, hlsAddress: '127.0.0.1:8888', hlsAllowOrigins: [viewer],
    hlsAlwaysRemux: true, hlsVariant: 'fmp4', hlsSegmentDuration: '1s', hlsSegmentCount: 7,
    api: true, apiAddress: '127.0.0.1:9997',
    authInternalUsers: [
      { user: 'encoder', pass: publish, permissions: [{ action: 'publish', path: channel }] },
      { user: 'any', permissions: [{ action: 'read', path: channel }] },
      { user: 'operator', pass: control, permissions: [{ action: 'api' }] },
    ],
    paths: { [channel]: { source: 'publisher', overridePublisher: false } },
  }
}

export function hlsDiagnostic(line: string) {
  // Only MediaMTX HLS warnings/errors, never the RTMP publisher or request logs.
  const match = /\b(?:WAR|ERR) \[HLS\] (.+)$/.exec(line.trim())
  if (!match) return undefined
  return match[1]!
    .replace(/\b(?:https?|rtmps?):\/\/\S+/gi, '[url]')
    .replace(/\b(?:authorization|password|pass|token|streamkey|key)\s*[:=]\s*\S+/gi, '[credential]')
    .replace(/hlx_live_[a-z0-9_-]+|\b[a-f0-9]{24,}\b/gi, '[id]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 400)
}

async function relayHlsDiagnostics(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let carry = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const lines = (carry + decoder.decode(value, { stream: true })).split('\n')
      carry = (lines.pop() ?? '').slice(-2048)
      for (const line of lines) {
        const message = hlsDiagnostic(line)
        if (message) console.warn('[HLX HLS] ' + message)
      }
    }
  } catch {
    console.warn('[HLX HLS] Diagnostic stream closed.')
  } finally {
    reader.releaseLock()
  }
}

export async function startRelay(authorize?: Authorize, secure?: SecureIngest, testCa?: Buffer) {
  const diagnostics = Boolean(secure && authorize &&
    process.env.HLX_LIVE_SITE_URL === 'https://wooden-sockeye-108.convex.site' &&
    process.env.HLX_LIVE_HLS_DIAGNOSTICS === '1')
  if (secure && !authorize) throw new Error('RTMPS requires project authorization.')
  if (testCa && secure?.settings.rtmpsAddress !== '127.0.0.1:' + secure?.port) throw new Error('Test CA requires loopback.')
  if (!await Bun.file(binary).exists()) throw new Error('Run bun run live:setup first.')
  const publish = secret()
  const control = secret()
  const dir = await mkdtemp(join(tmpdir(), 'hlx-live-'))
  const config = join(dir, 'mediamtx.yml')
  let child: Bun.Subprocess | undefined
  let auth: ReturnType<typeof projectAuth> | undefined
  async function stop() {
    if (child && child.exitCode === null) {
      child.kill('SIGINT')
      const timeout = setTimeout(() => child?.kill('SIGKILL'), 4000)
      try { await child.exited } finally { clearTimeout(timeout) }
    }
    await auth?.close()
  }

  function call(path: string, method = 'GET') {
    return fetch(api + path, { method, headers: { Authorization: 'Basic ' + btoa('operator:' + control) },
      redirect: 'error', signal: AbortSignal.timeout(1500) })
  }

  async function status(id = 'main') {
    if (authorize ? !playbackPattern.test(id) : id !== 'main') throw new Error('Invalid playback ID.')
    const response = await call('/paths/get/live/' + id)
    const manifestUrl = 'http://127.0.0.1:8888/live/' + id + '/index.m3u8'
    if (response.status === 404) {
      await response.body?.cancel()
      return { startedAt: null, manifestUrl }
    }
    if (!response.ok) throw new Error('Live relay is unavailable.')
    // The full relay response can contain publisher credentials. Expose only the session timestamp.
    const data = await response.json() as { ready: boolean; readyTime: string | null }
    return { startedAt: data.ready ? data.readyTime : null, manifestUrl }
  }

  try {
    const settings = { ...configuration(publish, control), logDestinations: ['stdout'] }
    // Keep publishing closed until we've verified the actual listener's TLS chain.
    let accepting = false
    if (authorize) auth = projectAuth(control, call, input => accepting ? authorize(input) : Promise.resolve(false),
      () => child?.kill('SIGKILL'), Boolean(secure))
    const options = auth ? {
      ...settings, ...secure?.settings, authMethod: 'http', authHTTPAddress: auth.url, authInternalUsers: undefined,
      paths: { '~^live/[a-f0-9]{32}$': { source: 'publisher', overridePublisher: false } },
    } : settings
    await writeFile(config, JSON.stringify(options), { mode: 0o600 })
    // Do not let inherited MTX_* variables override loopback addresses or authentication.
    const processHandle = Bun.spawn([binary, config], {
      env: { PATH: process.env.PATH }, stdout: diagnostics ? 'pipe' : 'ignore', stderr: 'ignore',
    })
    child = processHandle
    if (processHandle.stdout && typeof processHandle.stdout !== 'number') void relayHlsDiagnostics(processHandle.stdout)
    for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt++) {
      const ready = await call('/config/global/get').catch(() => null)
      await ready?.body?.cancel()
      if (ready?.ok) {
        if (secure) await verifyListener(secure, testCa)
        // The authenticated API confirms the config is loaded. Do not leave keys on disk
        // for the lifetime of the broadcast or rely on a graceful shutdown to erase them.
        await rm(dir, { recursive: true, force: true })
        accepting = true
        return { key: 'main?user=encoder&pass=' + publish, status, stop, exited: child.exited }
      }
      await Bun.sleep(100)
    }
    throw new Error('Could not start the relay. Check the ingest listener, TLS settings and loopback ports 8888 and 9997.')
  } catch (error) {
    await stop()
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

export function broadcast(key: string, test?: { server: string; ca: string }) {
  // Only the synthetic local demo passes its disposable key on the FFmpeg command line.
  return Bun.spawn(['ffmpeg', '-nostdin', '-loglevel', 'error', '-re',
    '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-af', 'volume=0.12',
    '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-tune', 'zerolatency',
    '-pix_fmt', 'yuv420p', '-g', '24', '-sc_threshold', '0', '-b:v', '1500k',
    '-c:a', 'aac', '-b:a', '96k', '-f', 'flv',
    ...(test?.server.startsWith('rtmps://') ? ['-tls_verify', '1', '-ca_file', test.ca] : []),
    (test?.server ?? ingest) + '/' + key],
  { stdout: 'ignore', stderr: 'ignore', env: { PATH: process.env.PATH, ...(test ? { SSL_CERT_FILE: test.ca } : {}) } })
}
