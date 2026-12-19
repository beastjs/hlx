import { fileURLToPath } from "node:url";
import { defineConfig } from "@rsbuild/core";
import { pluginTailwindcss } from "@rsbuild/plugin-tailwindcss";
import { beastOctane } from "beast-tsrx/rsbuild";
import { beastDevtools } from "@beastjs/devtools/rsbuild";
import { beastPageBuilder } from "@beastjs/page-builder/rsbuild";

import { production } from './media/deployment'
import { checkDashboard } from './media/preflight'

const productionBuild = process.env.HLX_BUILD_TARGET === 'production'
// The production builder disables automatic dotenv loading. Define only the
// public values that passed the production configuration checks.
const productionDefines: Record<string, string> = {}
if (productionBuild) {
  checkDashboard(process.env)
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('PUBLIC_')) productionDefines['import.meta.env.' + name] = JSON.stringify(value)
  }
}

export default defineConfig({
  output: { distPath: { root: productionBuild ? 'dist-production' : 'dist' } },
  source: {
    entry: { index: "./src/main.ts" },
    define: {
      ...productionDefines,
      __HLX_PRODUCTION_BUILD__: JSON.stringify(productionBuild),
      __HLX_PRODUCTION_APP__: JSON.stringify(production.app),
    },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  html: { template: "./index.html" },
  server: {
    host: '127.0.0.1',
    port: 3000,
    strictPort: true,
    proxy: { '/api/spike': 'http://127.0.0.1:3040' },
  },
  plugins: [pluginTailwindcss(), ...beastOctane({ octane: { profile: process.env.NODE_ENV !== "production" } }), beastDevtools(), beastPageBuilder({ launcher: false })],
});
