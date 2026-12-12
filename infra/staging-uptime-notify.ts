import { matchesToken } from '../media/edge-headers'

type Env = {
  HLX_STAGING_UPTIME_ALERT_TOKEN?: string
  HLX_STAGING_UPTIME_ALERT_TO?: string
  EMAIL: SendEmail
}

const sender = 'uptime@alerts.livesnapsnow.com'
const logsUrl = 'https://dashboard.convex.dev/d/wooden-sockeye-108/logs'
const probeNames = {
  origin: 'Linux runner through the named tunnel',
  media: 'Public media API through the Worker',
}
const dateFormat = new Intl.DateTimeFormat('en-PH', {
  dateStyle: 'medium', timeStyle: 'long', timeZone: 'Asia/Manila',
})

type Alert = { failed: (keyof typeof probeNames)[]; checkedAt: number; test: boolean }

function readAlert(value: unknown): Alert | null {
  if (value === null || typeof value !== 'object') return null
  const { failed, checkedAt, test } = value as Partial<Alert>
  if (!Array.isArray(failed) || failed.length < 1 || failed.length > 2 || new Set(failed).size !== failed.length ||
    !failed.every(probe => probe === 'origin' || probe === 'media')) return null
  if (typeof checkedAt !== 'number' || !Number.isSafeInteger(checkedAt) || checkedAt <= 0 ||
    !Number.isFinite(new Date(checkedAt).valueOf()) || typeof test !== 'boolean') return null
  return { failed, checkedAt, test }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/uptime') return new Response(null, { status: 404 })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })

    const { HLX_STAGING_UPTIME_ALERT_TOKEN: token, HLX_STAGING_UPTIME_ALERT_TO: recipient } = env
    if (!token || !recipient) return new Response(null, { status: 503 })
    if (!matchesToken(request.headers.get('Authorization'), `Bearer ${token}`)) return new Response(null, { status: 401 })

    const alert = readAlert(await request.json().catch(() => null))
    if (!alert) return new Response(null, { status: 400 })

    const subject = alert.test ? '[TEST] HLX staging uptime alert' : '[HLX staging] Media uptime check failed'
    const text = [
      alert.test ? 'This is a test alert with a simulated failure.' : 'These media probes failed both attempts.',
      `Checked at ${dateFormat.format(alert.checkedAt)}.`,
      '',
      ...alert.failed.map(probe => `- ${probeNames[probe]}`),
      '',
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
