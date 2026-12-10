import { createHmac } from 'node:crypto'
import { sleep, SQL } from 'bun'

const maxAttempts = 6

export async function configureWebhook(sql: SQL, projectId: string, endpoint: string, secret: string) {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Use an HTTPS webhook URL.')
  if (Buffer.byteLength(secret) < 32) throw new Error('Use a webhook signing secret of at least 32 bytes.')
  await sql`INSERT INTO media_webhook_endpoints (project_id, url, signing_secret) VALUES (${projectId}, ${url.href}, ${secret})
    ON CONFLICT (project_id) DO UPDATE SET url = excluded.url, signing_secret = excluded.signing_secret`
}

type Delivery = { eventId: string; attempt: number; url: string; secret: string; body: string }

async function claim(sql: SQL) {
  return sql.begin(async tx => {
    await tx`INSERT INTO media_webhook_deliveries (event_id)
      SELECT e.id FROM media_events e JOIN media_assets a ON a.id = e.asset_id
      JOIN media_webhook_endpoints h ON h.project_id = a.project_id AND e.created_at >= h.enabled_at
      WHERE NOT EXISTS (SELECT 1 FROM media_webhook_deliveries d WHERE d.event_id = e.id)
      ORDER BY e.created_at, e.id LIMIT 50 ON CONFLICT DO NOTHING`
    const [delivery] = await tx<Delivery[]>`SELECT e.id AS "eventId", d.attempts + 1 AS attempt,
      h.url, h.signing_secret AS secret, e.payload::text AS body FROM media_webhook_deliveries d
      JOIN media_events e ON e.id = d.event_id JOIN media_assets a ON a.id = e.asset_id
      JOIN media_webhook_endpoints h ON h.project_id = a.project_id
      WHERE (d.state = 'pending' AND d.available_at <= now()) OR (d.state = 'sending' AND d.lease_expires_at <= now())
      ORDER BY d.available_at, e.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`
    if (!delivery) return null
    await tx`UPDATE media_webhook_deliveries SET state = 'sending', attempts = ${delivery.attempt},
      lease_expires_at = now() + interval '35 seconds' WHERE event_id = ${delivery.eventId}`
    return delivery
  })
}

export async function deliverWebhook(sql: SQL, send: typeof fetch = fetch) {
  const delivery = await claim(sql)
  if (!delivery) return false
  let status: number | null = null
  if (delivery.attempt <= maxAttempts) {
    const timestamp = Math.floor(Date.now() / 1000)
    const body = delivery.body
    const signature = createHmac('sha256', delivery.secret).update(`${timestamp}.${body}`).digest('hex')
    try {
      const response = await send(delivery.url, {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', 'HLX-Signature': `t=${timestamp},v1=${signature}` },
      })
      status = response.status
      await response.body?.cancel()
    } catch {
      // Network failures have no HTTP response and use the same retry schedule.
    }
  }
  const retryable = status === null || status === 408 || status === 429 || status >= 500
  const outcome = status !== null && status >= 200 && status < 300 ? 'delivered'
    : retryable && delivery.attempt < maxAttempts ? 'retry' : 'failed'
  await sql.begin(async tx => {
    const current = await tx`UPDATE media_webhook_deliveries SET state = ${outcome === 'retry' ? 'pending' : outcome},
      lease_expires_at = NULL, available_at = now() + ${5 * 2 ** delivery.attempt} * interval '1 second'
      WHERE event_id = ${delivery.eventId} AND attempts = ${delivery.attempt} AND state = 'sending' RETURNING event_id`
    if (current.length) await tx`INSERT INTO media_webhook_attempts (event_id, attempt, http_status, outcome)
      VALUES (${delivery.eventId}, ${delivery.attempt}, ${status}, ${outcome})`
  })
  return true
}

if (import.meta.main) {
  const connection = process.env.HLX_MEDIA_DATABASE_URL
  if (!connection) throw new Error('Set HLX_MEDIA_DATABASE_URL for webhook delivery.')
  const sql = new SQL(connection)
  if (process.argv[2] === 'configure') {
    const { HLX_WEBHOOK_PROJECT_ID: project, HLX_WEBHOOK_URL: url, HLX_WEBHOOK_SECRET: secret } = process.env
    if (!project || !url || !secret) throw new Error('Set HLX_WEBHOOK_PROJECT_ID, HLX_WEBHOOK_URL and HLX_WEBHOOK_SECRET.')
    await configureWebhook(sql, project, url, secret)
    console.log('Project webhook configured.')
  } else {
    let stopping = false
    process.on('SIGTERM', () => { stopping = true })
    process.on('SIGINT', () => { stopping = true })
    while (!stopping) {
      try { if (!await deliverWebhook(sql)) await sleep(1000) }
      catch { console.error('Webhook dispatch failed. The delivery can be retried.'); await sleep(2000) }
    }
  }
  await sql.close()
}
