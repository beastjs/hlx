import { expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { createDashboardIdentity } from './identity'
import { deliverConvexWebhook } from './container'
import type { MediaRpc } from './convex-store'

test('Firebase Admin rejects the wrong project before querying Convex', async () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const header = encode({ alg: 'RS256', kid: 'fixture', typ: 'JWT' })
  const payload = encode({ aud: 'wrong-project', iss: 'https://securetoken.google.com/wrong-project', sub: 'user',
    iat: now, exp: now + 3600, auth_time: now })
  const identify = createDashboardIdentity('test-hlx-project', 'http://127.0.0.1:1')
  expect(await identify(`${header}.${payload}.c2ln`, 'fixture')).toEqual({ kind: 'invalidToken' })
})

test('signs the exact webhook body and retries a transient response', async () => {
  const secret = 'local-fixture-signing-secret-with-32-bytes'
  const body = '{"id":"fixture-event","type":"asset.ready"}'
  const results: object[] = []
  let attempt = 0
  const rpc = (async (operation: string, args: object) => {
    if (operation === 'claimWebhook') {
      attempt++
      return attempt < 3 ? { eventId: 'fixture-event', attempt, body, secret, url: 'https://fixture.invalid' } : null
    }
    if (operation === 'finishWebhook') results.push(args)
    return null
  }) as MediaRpc

  const deliver = (async (url, options) => {
    expect(url).toBe('https://fixture.invalid')
    expect(options?.body).toBe(body)
    const value = new Headers(options?.headers).get('HLX-Signature')!
    const [timestamp, signature] = value.split(',')
    expect(signature).toBe(`v1=${createHmac('sha256', secret).update(`${timestamp.slice(2)}.${body}`).digest('hex')}`)
    return new Response(null, { status: attempt === 1 ? 503 : 204 })
  }) as typeof fetch

  expect(await deliverConvexWebhook(rpc, deliver)).toBe(true)
  expect(await deliverConvexWebhook(rpc, deliver)).toBe(true)
  expect(await deliverConvexWebhook(rpc, deliver)).toBe(false)
  expect(results).toEqual([
    { eventId: 'fixture-event', attempt: 1, status: 503, outcome: 'retry' },
    { eventId: 'fixture-event', attempt: 2, status: 204, outcome: 'delivered' },
  ])
})
