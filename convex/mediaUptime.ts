'use node'

import { staging } from '../media/deployment'
import { v } from 'convex/values'
import { internal } from './_generated/api'
import { internalAction, type ActionCtx } from './_generated/server'

function stagingEnabled() {
  return process.env.HLX_STAGING_UPTIME_ENABLED === 'true' &&
    process.env.CONVEX_CLOUD_URL === 'https://' + staging.convex + '.convex.cloud' &&
    process.env.HLX_ENVIRONMENT !== 'production'
}

const probes = [
  {
    name: 'origin',
    url: staging.upstream + '/internal/health',
    status: 204,
    failure: 'origin health did not return HTTP 204',
  },
  {
    name: 'media',
    url: staging.media + '/v1/limits',
    status: 401,
    error: 'A bearer token is required.',
    failure: 'media limits did not return HTTP 401 with the missing bearer token error',
  },
] as const
type Probe = (typeof probes)[number]
type Notification = { failed: Probe['name'][]; checkedAt: number; test: boolean }
type AlertConfig = { url: string; token: string }
const relayFailure = 'The staging uptime notification relay did not accept the alert.'

function alertConfig(): AlertConfig | null {
  const url = process.env.HLX_STAGING_UPTIME_ALERT_URL?.trim()
  const token = process.env.HLX_STAGING_UPTIME_ALERT_TOKEN?.trim()
  if (!url && !token) return null
  if (!url || !token) throw new Error('Configure both staging uptime notification settings.')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('The staging uptime notification URL must be HTTPS.')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new Error('The staging uptime notification URL must be HTTPS without credentials or a fragment.')
  }
  if (/\s|,/.test(token)) throw new Error('The staging uptime notification token is invalid.')
  return { url, token }
}

async function deliver({ url, token }: AlertConfig, notification: Notification) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(notification),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (response.ok) {
      const body = await response.json() as { messageId?: unknown } | null
      if (typeof body?.messageId === 'string' && body.messageId.trim()) return { messageId: body.messageId }
    } else {
      await response.body?.cancel()
    }
  } catch {
    // Fail with a fixed diagnostic without including the URL, bearer token or response body.
  }
  throw new Error(relayFailure)
}

async function recordCheck(ctx: ActionCtx, checkedAt: number, failed: Probe['name'][]) {
  let configuration: AlertConfig | null = null
  let configurationError: string | undefined
  try {
    configuration = alertConfig()
  } catch (error) {
    configurationError = error instanceof Error ? error.message : 'Invalid staging uptime notification settings.'
  }

  const attemptId = configuration && failed.length ? crypto.randomUUID() : undefined
  const claimed = await ctx.runMutation(internal.mediaUptimeState.observe, { checkedAt, failing: failed.length > 0, attemptId })
  if (!claimed || !configuration || !attemptId) return configurationError

  const receipt = await deliver(configuration, { failed, checkedAt, test: false }).catch(() => null)
  await ctx.runMutation(internal.mediaUptimeState.settle, { attemptId, messageId: receipt?.messageId ?? null })
  if (!receipt) return relayFailure
  console.log('HLX staging outage notification was accepted.')
}

async function attempt(probe: Probe) {
  try {
    const response = await fetch(probe.url, {
      method: 'GET',
      headers: { 'Cache-Control': 'no-cache, no-store' },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status !== probe.status) {
      await response.body?.cancel()
      return false
    }
    if (!('error' in probe)) return true
    const body = await response.json() as { error?: unknown } | null
    return body?.error === probe.error
  } catch {
    return false
  }
}

async function checkProbe(probe: Probe) {
  if (await attempt(probe)) return true
  await new Promise<void>(resolve => setTimeout(resolve, 10_000))
  return attempt(probe)
}

export const check = internalAction({
  args: {},
  returns: v.null(),
  handler: async ctx => {
    if (!stagingEnabled()) return null

    const checkedAt = Date.now()
    const results = await Promise.all(probes.map(async probe => ({ probe, ok: await checkProbe(probe) })))
    const failures = results.filter(({ ok }) => !ok)
    if (!failures.length) {
      console.log('HLX staging uptime passed (origin 204, media 401).')
    } else {
      for (const { probe, ok } of results) {
        if (ok) console.log(`HLX staging ${probe.name} probe passed (${probe.status}).`)
      }
    }

    const notificationError = await recordCheck(ctx, checkedAt, failures.map(({ probe }) => probe.name))
      .catch(() => 'Could not update the staging uptime notification state.')
    if (failures.length) {
      const probeError = `HLX staging uptime failed (${failures.map(({ probe }) => probe.failure).join(', ')}).`
      throw new Error(notificationError ? `${probeError} ${notificationError}` : probeError)
    }
    if (notificationError) throw new Error(notificationError)
    return null
  },
})

export const testAlert = internalAction({
  args: {},
  returns: v.object({ messageId: v.string() }),
  handler: async () => {
    if (!stagingEnabled()) throw new Error('Staging uptime checks are disabled.')
    const configuration = alertConfig()
    if (!configuration) throw new Error('Staging uptime notifications are not configured.')
    return deliver(configuration, { failed: ['origin'], checkedAt: Date.now(), test: true })
  },
})
