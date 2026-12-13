import { chromium } from 'playwright-core'

const [playbackId, viewers = '2', rounds = '1'] = process.argv.slice(2)
if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(playbackId)
    || !/^[12]$/.test(viewers) || !/^[1-5]$/.test(rounds)) {
  throw new Error('Use bun run pilot:playback <staging playback ID> [1–2 viewers] [1–5 rounds]')
}
const local = process.argv[5] === '--local-recovery'
const embed = (local ? 'http://127.0.0.1:34300' : 'https://hlx.phtn458.workers.dev') + '/embed/' + playbackId
const media = local ? 'http://127.0.0.1:34301/' : 'https://hlx-media-staging.phtn458.workers.dev/'

// Runs in the embed. A successful fetch or a final buffered frame alone cannot
// tell us whether the player signalled completion to the application.
function observe(player) {
  return new Promise(resolve => {
    let firstPlayingMs = null
    let lastProgress = performance.now()
    let lastPosition = 0
    let waits = 0
    function finish(result) {
      clearInterval(timer)
      const ranges = player.buffered
      resolve({
        result, firstPlayingMs, waits,
        position: player.currentTime, duration: player.duration,
        bufferedUntil: ranges?.length ? ranges.end(ranges.length - 1) : null,
      })
    }
    const timer = setInterval(() => {
      const now = performance.now()
      if (player.currentTime > lastPosition + 0.05) {
        lastProgress = now
        lastPosition = player.currentTime
      }
      if (now - lastProgress >= 15_000) finish(firstPlayingMs === null ? 'startup-timeout' : 'stalled')
      else if (now > 90_000) finish('exceeded-short-clip-budget')
    }, 250)
    player.addEventListener('playing', () => { firstPlayingMs ??= Math.round(performance.now()) })
    player.addEventListener('waiting', () => { if (firstPlayingMs !== null) waits++ })
    player.addEventListener('error', () => finish('player-error'), { once: true })
    player.addEventListener('ended', () => finish('ended'), { once: true })
    if (player.error) return finish('player-error')
    player.muted = true
    player.play().catch(() => finish('play-rejected'))
  })
}

async function runViewer(browser, round, viewer) {
  const page = await browser.newPage()
  if (local) await page.route('**/*', route => {
    const origin = new URL(route.request().url()).origin
    return origin === new URL(embed).origin || origin === new URL(media).origin ? route.continue() : route.abort()
  })
  const statuses = {}
  let pageErrors = 0
  let requestFailures = 0
  page.on('pageerror', () => pageErrors++)
  page.on('requestfailed', request => {
    if (request.url().startsWith(media)) requestFailures++
  })
  page.on('response', response => {
    if (!response.url().startsWith(media)) return
    const status = response.status()
    statuses[status] = (statuses[status] ?? 0) + 1
  })
  let outcome
  try {
    await page.goto(embed, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    outcome = await page.locator('hlsjs-video').evaluate(observe, undefined, { timeout: 15_000 })
  } catch (error) {
    outcome = { result: 'probe-error', error: error.name }
  } finally {
    await page.close()
  }
  const passed = outcome.result === 'ended' && outcome.firstPlayingMs !== null && outcome.duration > 0
    && Math.abs(outcome.position - outcome.duration) <= 0.1 && !pageErrors
    && !Object.keys(statuses).some(status => Number(status) >= 400)
  console.log(JSON.stringify({ round, viewer, ...outcome, statuses, requestFailures, pageErrors, passed }))
  if (!passed) process.exitCode = 1
}

const browser = await chromium.launch({ channel: 'chrome' })
try {
  console.error('Testing the ' + (local ? 'local recovery' : 'staging') + ' embed in Chrome ' + browser.version())
  for (let round = 1; round <= Number(rounds); round++) {
    await Promise.all(Array.from({ length: Number(viewers) }, (_, i) => runViewer(browser, round, i + 1)))
  }
} finally {
  await browser.close()
}
