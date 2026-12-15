import assert from 'node:assert/strict'
import { chromium, type Page } from 'playwright-core'
import { broadcast, manifest, viewer } from './relay'
import { startLive } from './server'

const live = await startLive()
let encoder: ReturnType<typeof broadcast> | undefined

async function rejected(key: string) {
  const attempt = broadcast(key)
  const timer = setTimeout(() => attempt.kill(), 8000)
  try {
    const code = await attempt.exited
    assert(code !== 0 && !attempt.signalCode, 'Expected the relay to refuse the publisher.')
  } finally { clearTimeout(timer) }
}

async function progressing(page: Page) {
  await page.locator('#status[data-live]').waitFor({ timeout: 20_000 })
  const start = await page.locator('hlsjs-video').evaluate(video => (video as HTMLVideoElement).currentTime)
  await page.waitForFunction(position => {
    const media = document.querySelector<HTMLVideoElement>('hlsjs-video')
    return media && media.currentTime > position + 2 && !media.ended && !media.error
  }, start, { timeout: 10_000 })
  assert.equal(encoder?.exitCode, null, 'Publisher stopped during live viewing.')
}

async function sequence() {
  const root = await fetch(manifest, { signal: AbortSignal.timeout(5000) })
  assert(root.ok)
  const master = await root.text()
  assert(!master.includes('pass='))
  const video = master.split(/\r?\n/).find(line => line.startsWith('video'))
  assert(video)
  const variant = new URL(video, manifest)
  assert.equal(variant.origin, new URL(manifest).origin)
  const playlist = await (await fetch(variant, { signal: AbortSignal.timeout(5000) })).text()
  assert(!playlist.includes('#EXT-X-ENDLIST'))
  assert(playlist.includes('#EXTINF:'))
  assert(playlist.split('#EXTINF:').length - 1 <= 7)
  const value = Number(playlist.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)?.[1])
  assert(Number.isInteger(value))
  return value
}

try {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    const failures: string[] = []
    async function join(width: number) {
      const page = await browser.newPage({ viewport: { width, height: 800 } })
      page.on('pageerror', e => failures.push(e.message))
      await page.goto(viewer)
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      return page
    }
    const early = await join(1100)
    const offline = early.getByText('Offline', { exact: true })
    await offline.waitFor({ timeout: 5000 })
    await rejected('main?user=encoder&pass=invalid')
    assert.equal((await live.status()).startedAt, null)
    console.log('Waiting viewer is offline. Invalid publisher refused.')

    const started = performance.now()
    encoder = broadcast(live.key)
    await progressing(early)
    const first = await live.status()
    assert(first.startedAt)
    assert.deepEqual(Object.keys(first).sort(), ['manifestUrl', 'startedAt'])
    console.log('Chrome advanced two seconds during publication after', Math.round(performance.now() - started), 'ms.')
    const before = await sequence()
    await rejected(live.key)
    assert.equal((await live.status()).startedAt, first.startedAt)
    const late = await join(390)
    await Promise.all([early, late].map(progressing))
    let after = await sequence()
    for (let retry = 0; retry < 10 && after <= before; retry++) {
      await Bun.sleep(500)
      after = await sequence()
    }
    assert(after > before, 'Live window did not advance.')
    console.log('Second publisher refused. Two viewers playing. HLS sequence advanced from', before, 'to', after)

    encoder.kill()
    await encoder.exited
    await offline.waitFor({ timeout: 10_000 })
    assert.equal(await early.locator('hlsjs-video').count(), 0)
    encoder = broadcast(live.key)
    await Promise.all([early, late].map(progressing))
    assert.notEqual((await live.status()).startedAt, first.startedAt)
    assert.deepEqual(failures, [])
    console.log('Both viewers resumed on a new broadcast without reloading.')
  } finally { await browser.close() }
} finally {
  if (encoder) { encoder.kill(); await encoder.exited }
  await live.stop()
}
