import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const version = 'v1.22.1'
const cache = join(import.meta.dir, '../node_modules/.cache/hlx-live', version)
export const binary = join(cache, 'mediamtx')

// SHA-256 archive digests from the pinned upstream GitHub release.
const hashes: Record<string, string> = {
  darwin_arm64: 'eb73011e3fc8ad2e709bf962e7101417cfcf700d465125d55686bbe6a50e85ce',
  darwin_amd64: 'f6b1df4e97b18c1e0ca1a76e4f687c2afcb78b4c49521680565b28262204ad51',
  linux_arm64: '8e87db9faa4f875a1edbae708cfc817ded30ea24a0a249a7f30ae46015d53bf7',
  linux_amd64: '654fefeaefacec7af6b439ab918cddef24189111a50a6df23ee29aa0c0c31d13',
}

if (import.meta.main) {
  const target = process.platform + '_' + (process.arch === 'x64' ? 'amd64' : process.arch)
  if (!hashes[target]) throw new Error('The local live demo supports macOS and Linux on arm64 or x64.')
  const archive = 'mediamtx_' + version + '_' + target + '.tar.gz'
  const response = await fetch('https://github.com/bluenviron/mediamtx/releases/download/' + version + '/' + archive,
    { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error('MediaMTX download failed with HTTP ' + response.status)
  const bytes = await response.bytes()
  if (createHash('sha256').update(bytes).digest('hex') !== hashes[target]) throw new Error('MediaMTX checksum mismatch.')
  await mkdir(cache, { recursive: true })
  const cwd = await mkdtemp(join(cache, 'setup-'))
  try {
    await writeFile(join(cwd, archive), bytes)
    execFileSync('tar', ['-xzf', archive, 'mediamtx', 'LICENSE'], { cwd })
    for (const name of ['LICENSE', 'mediamtx']) await rename(join(cwd, name), join(cache, name))
    console.log('Verified and installed MediaMTX ' + version + ' in the local project cache.')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
