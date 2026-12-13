import { matchesToken } from '../media/edge-headers'

type Env = {
  HLX_STAGING_UPTIME_ALERT_TOKEN?: string
  HLX_STAGING_UPTIME_ALERT_TO?: string
  EMAIL: SendEmail
  BACKUP_STATUS: Fetcher
}

const sender = 'uptime@alerts.livesnapsnow.com'
const logsUrl = 'https://dashboard.convex.dev/d/wooden-sockeye-108/logs'
const probeNames = {
  origin: 'Linux runner through the named tunnel',
  media: 'Public media API through the Worker',
  playback: 'Published playback failed. Check the fixture, manifests and rendition objects.',
  upload: 'Private upload failed. Check the monitor project, runner and cleanup queue.',
  backup: 'Backup freshness could not be confirmed. Check the backup Worker and latest snapshot.',
  cleanup: 'Cleanup failed. Inspect unresolved cleanup alerts and restore storage access before retrying.',
}
const dateFormat = new Intl.DateTimeFormat('en-PH', {
  dateStyle: 'medium', timeStyle: 'long', timeZone: 'Asia/Manila',
})

type Alert = { failed: (keyof typeof probeNames)[]; checkedAt: number; test: boolean }

function readAlert(value: unknown): Alert | null {
  if (value === null || typeof value !== 'object') return null
  const { failed, checkedAt, test } = value as Partial<Alert>
  if (!Array.isArray(failed) || failed.length < 1 || failed.length > Object.keys(probeNames).length || new Set(failed).size !== failed.length ||
    !failed.every(probe => typeof probe === 'string' && Object.hasOwn(probeNames, probe))) return null
  if (typeof checkedAt !== 'number' || !Number.isSafeInteger(checkedAt) || checkedAt <= 0 ||
    !Number.isFinite(new Date(checkedAt).valueOf()) || typeof test !== 'boolean') return null
  return { failed, checkedAt, test }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname
    if (path !== '/uptime' && path !== '/backup') return new Response(null, { status: 404 })
    const method = path === '/backup' ? 'GET' : 'POST'
    if (request.method !== method) return new Response(null, { status: 405, headers: { Allow: method } })

    const { HLX_STAGING_UPTIME_ALERT_TOKEN: token, HLX_STAGING_UPTIME_ALERT_TO: recipient } = env
    if (!token || !recipient) return new Response(null, { status: 503 })
    if (!matchesToken(request.headers.get('Authorization'), `Bearer ${token}`)) return new Response(null, { status: 401 })

    if (path === '/backup') {
      // Do not forward the relay credential or expose archive metadata.
      const status = await env.BACKUP_STATUS.fetch('https://backup.internal/freshness')
        .then(response => response.status === 204 ? 204 : 503, () => 503)
      return new Response(null, { status, headers: { 'Cache-Control': 'no-store' } })
    }

    const alert = readAlert(await request.json().catch(() => null))
    if (!alert) return new Response(null, { status: 400 })

    const subject = alert.test ? '[TEST] HLX staging uptime alert' : '[HLX staging] Media uptime check failed'
    const text = [
      alert.test ? 'This is a test alert with a simulated failure.' : 'Staging monitoring detected a failure.',
      `Checked at ${dateFormat.format(alert.checkedAt)}.`,
      '',
      ...alert.failed.map(probe => `- ${probeNames[probe]}`),
      '',
      'The staging operator on duty should investigate and escalate persistent failures to the project owner.',
      `Staging logs\n${logsUrl}`,
    ].join('\n')
    try {
      const { messageId } = await env.EMAIL.send({ from: sender, to: recipient, subject, text })
      return Response.json({ messageId }, { status: 202, headers: { 'Cache-Control': 'no-store' } })
    } catch {
      console.error('HLX staging uptime email submission failed.')
      return new Response(null, { status: 502 })
    }
  },
} satisfies ExportedHandler<Env>
