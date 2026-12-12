'use node'

import { v } from 'convex/values'
import { internalAction } from './_generated/server'

const probes = [
  {
    name: 'origin',
    url: 'https://hlx-origin-staging.livesnapsnow.com/internal/health',
    status: 204,
    failure: 'origin health did not return HTTP 204',
  },
  {
    name: 'media',
    url: 'https://hlx-media-staging.phtn458.workers.dev/v1/limits',
    status: 401,
    error: 'A bearer token is required.',
    failure: 'media limits did not return HTTP 401 with the missing bearer token error',
  },
] as const
type Probe = (typeof probes)[number]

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
  handler: async () => {
    if (process.env.HLX_STAGING_UPTIME_ENABLED !== 'true') return null

    const results = await Promise.all(probes.map(async probe => ({ probe, ok: await checkProbe(probe) })))
    const failures = results.filter(({ ok }) => !ok)
    if (failures.length) {
      for (const { probe, ok } of results) {
        if (ok) console.log(`HLX staging ${probe.name} probe passed (${probe.status}).`)
      }
      throw new Error(`HLX staging uptime failed (${failures.map(({ probe }) => probe.failure).join(', ')}).`)
    }

    console.log('HLX staging uptime passed (origin 204, media 401).')
    return null
  },
})
