# Production isolation

**December 13, 2026 · Local safeguards verified.** HLX has no live production setup. Keep all beta accounts, videos, API keys and embed URLs on staging. A production deployment requires new resources and the live checks below.

## Inventory

The staging runner reported both services active. Cloudflare returned Worker-not-found for both proposed production names. Its bucket list contained only the three staging HLX buckets. The Firebase inventory showed one HLX project. The production column describes proposed settings.

| Resource | Staging | Production plan |
| --- | --- | --- |
| Dashboard and embeds | `https://hlx.phtn458.workers.dev`, built in `dist/` | `https://hlx-production.phtn458.workers.dev`, built in `dist-production/` |
| Media Worker | `https://hlx-media-staging.phtn458.workers.dev` | `https://hlx-media-production.phtn458.workers.dev` |
| Firebase | `hlx-1202` | New project, web app, API key and authorized dashboard domain |
| Convex | Dev `wooden-sockeye-108` | New production deployment. Pair its `.convex.cloud` and `.convex.site` URLs. Exclude personal dev `next-goldfish-589`. |
| Storage | `hlx-staging-originals`, `hlx-staging-renditions` | `hlx-production-originals`, `hlx-production-renditions` with a dedicated bucket-scoped access key |
| Linux runner | `rzsh`, user service `hlx-media`, loopback port 3050 | Separate service account, checkout and environment file, loopback port 3051 |
| Tunnel | `hlx-origin-staging.livesnapsnow.com`, service `hlx-media-tunnel` | New tunnel and connector token for `hlx-origin-production.livesnapsnow.com` |
| Backups | `hlx-staging-convex-backup` writes encrypted exports to `hlx-staging-convex-backups` | Separate backup job, deployment key, bucket, encryption identity, retention policy and restore drill. Include originals in the recovery plan. |
| Alerts | Staging uptime cron and `hlx-uptime-notify-staging` | Separate probes, relay credential, recipients and response owner. The staging probe only runs on the staging deployment. |

## Configuration before deployment

1. Record the new Convex deployment name, Firebase project ID and web app ID in [the public deployment settings](../media/deployment.ts). Set `firebaseWebKeySha256` and `r2AccessIdSha256` to lowercase SHA-256 hex digests of the provisioned web API key and R2 access key ID, respectively, without a trailing newline in the input. Review the actual provider assignments before accepting the fingerprints. Never commit private keys, tokens or environment files.
2. Give production Convex its own `FIREBASE_PROJECT_ID`, `HLX_ENVIRONMENT=production` and `HLX_MEDIA_SERVICE_TOKEN`. Use a fresh 32-byte random value encoded as 64 lowercase hexadecimal characters for each runner credential. Prefix the service token with `prod_service_`, the edge metadata token with `prod_edge_` and the playback secret with `prod_playback_`. The runner shares the service token only with its Convex deployment and the edge token only with its Worker. Keep webhook signing secrets, alert tokens and backup credentials independent.
3. Supply the runner variables from [the preflight checks](../media/preflight.ts) through the production service manager. Use `HLX_ENVIRONMENT=production` and start with `bun --no-env-file media/container.ts --production`. For webhook configuration place `configure-webhook` before `--production`. The [staging example](../.env.media.example) uses staging buckets and port 3050. Point the new tunnel only at `127.0.0.1:3051`. Install the origin check on both runners before connecting the production tunnel. The forwarded origin detects routing mistakes and is independent of bearer authentication.
4. Use only the eight public values checked by `checkDashboard` in the ignored file `.env.dashboard.production`. Use the production web app's Firebase configuration, `PUBLIC_CONVEX_URL` and `PUBLIC_HLX_MEDIA_ORIGIN`. The public docs read the same media origin. The downloadable uploader requires both the key and the origin.
5. After the IDs are provisioned, build and inspect the two Worker packages without publishing.

   ```sh
   bun run build:production
   bunx wrangler deploy --env production --dry-run
   bunx wrangler deploy --config wrangler.media-linux.jsonc --env production --dry-run
   ```

The default Wrangler target still serves the beta dashboard. Keep the staging backup and notification Worker configurations on staging. Their source deployment, destinations and alert copy are specific to that environment.

## Local evidence

The build and type checks passed along with 46 Convex tests, 26 media tests and three documentation tests. [Isolation tests](../media/isolation.test.ts) exercise mixed settings, restored credentials, misrouted requests and out-of-scope buckets. The API route test rejected a misrouted upload before credential lookup or storage writes.

An isolated checkout used synthetic production IDs and deliberately conflicting local defaults. Both Wrangler dry runs succeeded. The generated assets contained the synthetic endpoints and no staging Firebase, Convex or media identifiers. Chrome loaded the correct Quick start and blocked the same bundle on the staging hostname using intercepted local files. No external page requests were made. Substituting the staging media origin stopped the build and left no production artifact. Substituting the staging dashboard origin stopped runner startup. An anonymous local Convex deployment returned 200 for a valid local service call and 503 with the production flag on the wrong deployment.

## Live verification still required

- Review provider permissions for the production R2 access key. Confirm it can access only its two media buckets. Review the independent backup writer's permissions. The application allowlist cannot establish provider permissions.
- Use disposable projects to exercise a production upload, private playback, publish and delete. Verify that staging asset counts, object inventories and quota reservations are unchanged. Check that a known beta embed still plays.
- Verify that disposable staging Firebase credentials and project keys cannot access production. Check that staging playback grants and upload tokens cannot read or modify production media. Retire the disposable credentials after the run.
- Verify the actual tunnel destination, runner health, deployment IDs and Worker bindings. Confirm a controlled failure alerts only the intended production recipient, then verify recovery. Record the revision, timestamps and cleanup results before opening invitations.
