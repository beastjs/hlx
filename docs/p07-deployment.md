# P07 dashboard deployment

The default Wrangler target is `hlx`. On the selected account, that maps to `https://hlx.phtn458.workers.dev`. Wrangler also has named `staging` and `production` environments for the `hlx-staging` and `hlx-production` Worker names. Each Worker name gets its own `workers.dev` hostname. [Cloudflare workers.dev routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)

The [production isolation guide](production-isolation.md) covers the separate `dist-production/` build and production media Worker. The production targets are reserved for future provisioning. The commands below use the beta dashboard.

## Build and verify

Set `PUBLIC_CONVEX_URL`, `PUBLIC_HLX_MEDIA_ORIGIN`, and the Firebase `PUBLIC_FIREBASE_*` web configuration at build time. `PUBLIC_HLX_MEDIA_ORIGIN` is the HTTPS origin of the deployed Bun media API and can be separate from the Cloudflare dashboard. Match the Firebase project and Convex deployment to the same environment. Configure the API's `HLX_APP_ORIGIN` and Firebase authorized domains for the dashboard's actual hostname.

```sh
bun install --frozen-lockfile
bun run build
bunx wrangler deploy --env '' --dry-run
bunx wrangler dev --env ''
```

The `dist/` directory is served as a single-page app. `/projects/{projectId}` reloads directly, and `/embed/{playbackId}` loads a public player without a Firebase session. The signed-in dashboard uses Firebase and Convex for membership, then obtains a Firebase ID token for requests to the media API. UpChunk sends video chunks through the media Worker to the Linux runner, which writes them to R2.

Deploy a build with the verified staging configuration using `bunx wrangler deploy --env ''` for the supplied hostname or `bunx wrangler deploy --env staging` for the `hlx-staging` Worker. Use an independent host page to verify public embedding. [Cloudflare SPA routing](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/)

Run the media gateway with `wrangler.media-linux.jsonc` and the [Linux runner setup](pilot-quickstart.md#start-the-linux-runner). The alternative `wrangler.media.jsonc` configuration uses Cloudflare Containers and Durable Objects with Workers Paid. [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/)
