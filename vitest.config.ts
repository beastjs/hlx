import { beastDevtools } from '@beastjs/devtools/vite'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['convex/**/*.test.ts'],
    environment: 'edge-runtime',
    server: { deps: { inline: ['convex-test'] } }
  },
  plugins: [{ ...beastDevtools() }]
})
