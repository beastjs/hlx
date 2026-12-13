import { parseEnv } from 'node:util'
import { readFile, rm } from 'node:fs/promises'
import { checkDashboard } from '../media/preflight'

// A failed run must not leave an earlier deployable artifact behind.
await rm('dist-production', { recursive: true, force: true })
const settings = parseEnv(await readFile('.env.dashboard.production', 'utf8'))
checkDashboard(settings)
if (Object.keys(settings).some(name => !name.startsWith('PUBLIC_'))) {
  throw new Error('Use only public dashboard values in .env.dashboard.production.')
}
const build = Bun.spawn(['rsbuild', 'build', '--no-env'], {
  env: { PATH: process.env.PATH, HOME: process.env.HOME, ...settings, HLX_BUILD_TARGET: 'production' },
  stdout: 'inherit', stderr: 'inherit',
})
if (await build.exited !== 0) {
  await rm('dist-production', { recursive: true, force: true })
  throw new Error('Production dashboard build failed.')
}
