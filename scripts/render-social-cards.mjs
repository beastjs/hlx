// Run with node scripts/render-social-cards.mjs after changing the landing artwork.
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

function asset(path, type) {
  return `data:${type};base64,${readFileSync(path).toString('base64')}`
}

const font = asset('node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2', 'font/woff2')
const scene = asset('public/landing/ember.webp', 'image/webp')
const logo = asset('public/brand/hlx-white.svg', 'image/svg+xml')
const browser = await chromium.launch({ channel: 'chrome' })
try {
  const card = `<!doctype html>
    <style>
      @font-face { font-family: Geist; src: url(${font}); font-weight: 100 900 }
      body {
        margin: 0; padding: 0 72px; height: 100vh; color: white;
        display: flex; flex-direction: column; justify-content: space-between;
        background: linear-gradient(0deg, #050303ee, transparent 34%),
          linear-gradient(90deg, #05040355, #08030270 45%, transparent 65%),
          #090604 url(${scene}) center / cover;
      }
      img { width: 122px; margin-top: 19vh }
      h1 { margin: 0 0 15px -3px; font: 515 68px/1.04 Geist; letter-spacing: -.059em }
      span { color: #ff632d }
      footer { display: flex; align-items: center; gap: 26px; margin-bottom: 18vh }
      .ticks {
        flex: 1; height: 18px;
        background: linear-gradient(to right, #ff632d 32%, #ffffff77 32%);
        mask: repeating-linear-gradient(90deg, black 0 2px, transparent 2px 6px);
      }
    </style>
    <img src="${logo}" alt="HLX">
    <h1>Video infrastructure<br>for developers<span>.</span></h1>
    <footer>
      <svg width="22" height="26" viewBox="0 0 22 26"><path fill="white" d="M1 3q0-3 3-1l16 9q3 2 0 4l-16 9q-3 2-3-1Z"/></svg>
      <div class="ticks"></div>
    </footer>`
  for (const [name, height] of [['og', 630], ['twitter', 600]]) {
    const page = await browser.newPage({ viewport: { width: 1200, height } })
    await page.setContent(card)
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: `public/landing/hlx-${name}.jpg`, quality: 93 })
  }
} finally {
  await browser.close()
}
