# Production isolation

**December 14, 2026 · Private production tunnel connected.** The default production deployment for `re-up/hlx` is [`wry-hamster-217`](https://dashboard.convex.dev/d/wry-hamster-217). The production dashboard build and both Worker dry runs passed. The backend is deployed and the [private runner](#private-runner-verification) is healthy. Both runners reject misrouted traffic. Public production routing remains closed. Keep all beta accounts, videos, API keys and embed URLs on staging.

## Inventory

The staging runner reported both services active. Cloudflare returned Worker-not-found for both proposed production names. The Convex backend, Firebase project, web app and three R2 buckets are provisioned. The production Cloudflare tunnel is healthy with four connections. The production dashboard, media Worker, public routing, backup job and alert delivery still need live setup.

| Resource | Staging | Production plan |
| --- | --- | --- |
| Dashboard and embeds | `https://hlx.phtn458.workers.dev`, built in `dist/` | `https://hlx-production.phtn458.workers.dev`, built in `dist-production/` |
| Media Worker | `https://hlx-media-staging.phtn458.workers.dev` | `https://hlx-media-production.phtn458.workers.dev` |
| Firebase | `hlx-1202` | [`hlx-production-phtn`](https://console.firebase.google.com/project/hlx-production-phtn/overview) with [Google sign-in configured](#production-firebase-verification) |
| Convex | Dev `wooden-sockeye-108` | Default production `wry-hamster-217`. Use the [verified URL pair](#convex-deployment-selection). |
| Storage | `hlx-staging-originals`, `hlx-staging-renditions` | `hlx-production-originals`, `hlx-production-renditions` provisioned. The [production media key](#production-r2-verification) is limited to these two buckets. |
| Linux runner | `rzsh`, user service `hlx-media`, loopback port 3050 | System service `hlx-media-production` on `rzsh`, dynamic user `hlx-media-prod`, loopback port 3051 |
| Tunnel | `hlx-origin-staging.livesnapsnow.com`, service `hlx-media-tunnel` | [`hlx-media-production`](#production-cloudflare-tunnel) for `hlx-origin-production.livesnapsnow.com`, upstream `127.0.0.1:3051` |
| Backups | `hlx-staging-convex-backup` writes encrypted exports to `hlx-staging-convex-backups` | Private bucket `hlx-production-convex-backups` provisioned. Separate backup job, deployment key, encryption identity, retention policy and restore drill pending. Protect originals independently. |
| Alerts | Staging uptime cron and `hlx-uptime-notify-staging` | Separate probes, relay credential, recipients and response owner. The staging probe only runs on the staging deployment. |

## Production Firebase verification

On December 14, 2026, Firebase reported **HLX Production Dashboard** as active in project `hlx-production-phtn`. Its web app ID is `1:693641912913:web:0d65d6fe77645ef8304e70`. The [deployment settings](../media/deployment.ts) pin the project, app ID and web API key fingerprint. The web API key differs from staging. Keep the actual SDK configuration in the ignored `.env.dashboard.production`.

[Google sign-in](https://firebase.google.com/docs/auth/web/google-signin) was enabled with the HLX brand and the approved support contact. The provider had an OAuth client configured. Both the Firebase admin configuration and the client API reported only the production dashboard (`hlx-production.phtn458.workers.dev`) and the two Firebase project domains (`hlx-production-phtn.firebaseapp.com` and `hlx-production-phtn.web.app`). No beta accounts were copied. Verify the interactive sign-in flow, token refresh and project membership after the dashboard and backend are deployed.

To reconstruct a local configuration, copy the [dashboard template](../infra/production-dashboard.env.example) to `.env.dashboard.production` and fill the one blank field from the production web app's SDK settings. Confirm its SHA-256 fingerprint matches the reviewed assignment.

## Production R2 verification

On December 14, 2026, the three production buckets were created in Cloudflare account `phtn`. Wrangler reported APAC placement, Standard storage, zero objects and zero bytes for each bucket. Public access through `r2.dev` was disabled and none had custom domains.

Cloudflare reported the account token **HLX production media** as active with [Object Read & Write](https://developers.cloudflare.com/r2/api/tokens/) limited to `hlx-production-originals` and `hlx-production-renditions`. It has no scheduled expiration or IP filter. Only the SHA-256 fingerprint of the access key ID is pinned in [deployment settings](../media/deployment.ts).

| Credential tested | Allowed | List requests denied with HTTP 403 `AccessDenied` |
| --- | --- | --- |
| Production media, operator machine | Write, head, read, list and delete on both production media buckets | Both staging media buckets and both Convex backup buckets |
| Staging media, Linux runner over SSH | List both staging media buckets | All three production buckets and the staging backup bucket |
| Staging media, operator machine | List both staging media buckets | All three production buckets |

The production checks used unique keys under `hlx-isolation-check/`. Separate multipart checks on production originals verified part upload, cancellation, completion and readback. No probe objects or unfinished probe uploads remained. The denied checks used listing only. No staging data or backup data was written. Both staging services remained active and the runner returned HTTP 204.

Run `bun run production:verify-r2` from the operator machine to repeat the denied lists and object round trips. The [verifier](../scripts/verify-production-r2.ts) reads `HLX_R2_ACCESS_KEY_ID` and `HLX_R2_SECRET_ACCESS_KEY` from the owner-only file `~/.config/hlx/production-r2.env` (mode 0600). It ignores project environment files. If interrupted, check only the printed probe key for cleanup. For rotation, review the replacement token's bucket list in Cloudflare, then run `bun run production:verify-r2 --candidate` with the replacement pair before updating the pin. Keep the backup writer independent.

The production pair is installed in the root-only runner configuration on Linux. The [runner checks](../media/preflight.ts) reject the pinned access ID in staging and require it in production.

## Production secrets

On December 14, 2026, the previously empty Convex production environment on `wry-hamster-217` received exactly `FIREBASE_PROJECT_ID=hlx-production-phtn`, `HLX_ENVIRONMENT=production` and `HLX_MEDIA_SERVICE_TOKEN`. All three were read back and compared privately with the runner configuration. No monitoring or staging variables were added.

The operator copy of the complete [runner template](../infra/production-media.env.example) lives outside the checkout at `~/.config/hlx/production-media.env` (0600). It contains separate randomly generated service, playback and edge secrets and the verified R2 pair. Production preflight passed and staging preflight rejected the file. During rotation, update every owner-only copy and the matching provider together. Only the service token goes to Convex. Only the edge token goes to the future production media Worker.

## Production runner and tunnel

Use the [media runner](../infra/hlx-media-production.service) and [tunnel](../infra/hlx-media-tunnel-production.service) system units on a Linux host. They run under separate dynamic identities, outside the staging user's home. Neither service is installed by the repository checks.

1. Place trusted Linux binaries at `/opt/hlx-production/bin/bun` and `/opt/hlx-production/bin/cloudflared`. Install FFmpeg, FFprobe and curl on the host. Allow space for two concurrent encodes in the runner's private temporary directory.
2. Prepare a clean checkout of the approved revision with `bun install --frozen-lockfile --production`. Point `/opt/hlx-production/current` at it. Keep binaries and code readable and executable by the services, writable only by the administrator. Keep a previous release available for rollback.
3. In a root-only `/etc/hlx-production` directory, create `media.env` from the [template](../infra/production-media.env.example). Use the provider assignments and independent secrets below. Put the new tunnel token in `cloudflared.token`. Both files should be owned by root with mode 0600. Only the tunnel unit receives the connector credential.
4. After verifying the provider settings, install the two unit files under `/etc/systemd/system` and reload systemd. Start only `hlx-media-production.service` first. Require HTTP 204 from `http://127.0.0.1:3051/internal/health` and verify the origin checks on both runners before connecting the production tunnel. Configure its upstream as `http://127.0.0.1:3051`. Keep public routing closed during the rehearsal.
5. To roll back, stop the production tunnel, drain the runner and stop it. Restore the previous production release, repeat the health and routing checks and restore the tunnel only after they pass. Leave the staging units and configuration untouched.

### Linux rehearsal

On December 14, the Linux host passed [unit verification](../scripts/verify-production-units.sh) with systemd 262. The runner package uses the tracked media sources from `70546b0`, the Convex API client, the transcode helper and upload contract. Dependencies installed with `bun install --production --frozen-lockfile --ignore-scripts` in a separate directory. The Linux Bun 1.4.0 binary matched the SHA-256 of the corresponding npm distribution. FFmpeg reported H.264 and AAC encoding support. The production entry point imported successfully and rejected an unpinned R2 access ID. A Linux request with an invalid service token received 401 from the production backend. On a temporary loopback port, the packaged routes returned 403 for missing and staging origin markers and for the staging dashboard origin. A correct production marker reached bearer authentication and returned 401 without credentials.

The unit verifier uses an isolated filesystem and inert executables to validate both service definitions. The [environment test](../media/isolation.test.ts) rejected the unfilled template and accepted synthetic production settings.

### Private runner verification

On December 14, 2026 at 05:04:06 Manila time, `hlx-media-production.service` started on `phtn` using release `70546b0`. The installer’s transient systemd check completed successfully before startup. It used the production environment under a separate dynamic identity to check the empty Convex queue and list a probe prefix in both production media buckets. No uploads or media jobs were created by the verification.

- All 23 checksums matched the release files, installed unit and Bun binary. The release and binaries were root-owned and free of group or other write permissions.
- The service ran as `hlx-media-prod` with a private temporary directory, protected home and system files, no effective capabilities and umask 0077. The staging user could read neither the root-only configuration nor the running process environment.
- Only `127.0.0.1:3051` was listening for production. Health returned 204. Missing or staging media origin headers returned 403, as did requests from the staging dashboard. The production dashboard preflight returned 204 with its own allowed origin. Unauthenticated edge delivery returned 401.
- Two read-only Convex lookups through the running service returned 401 for an invalid project key and 404 for a random playback ID. Through 05:06 the service had zero restarts and no logged queue or API failures. Both staging services stayed active with health 204 on port 3050.

Run [the private service check](../scripts/verify-production-runner.sh) on the host with `bash scripts/verify-production-runner.sh` or pipe it to `bash -s` over SSH. Automatic startup at boot remains disabled for this rehearsal.

### Two-way origin verification

On December 14, 2026, staging Worker `276ebd40-0b65-4f48-a9fd-5db341e5db6a` was deployed before the Linux runner. It sets `HLX-Media-Origin` from the incoming Worker URL and overwrites caller-supplied values. The staging queue was empty before the switch. At 05:10:57 Manila time, the staging runner started with the media sources from `0eec56e` and its unchanged environment file. The production runner stayed on `70546b0` without restarting.

Run `bash scripts/verify-production-runner.sh --before-tunnel` on the Linux host, or pipe the script to `bash -s -- --before-tunnel` over SSH. Both runners passed the following checks.

| Request | Expected HTTP status |
| --- | --- |
| Internal health | 204 |
| Limits without a media origin or with the other Worker’s origin | 403 |
| Limits with the correct media origin and no bearer token | 401 |
| Random public HLS manifest with the other Worker’s origin | 403 |
| Same nonexistent manifest with the correct media origin | 404 |

The named staging tunnel returned 204 for health and 403 for a production marker. The public staging Worker returned 401 even with a caller-supplied production marker. A published beta playback passed lookup, master and variant playlist, initialization file and first segment checks. The marker detects routing errors. Project credentials and playback grants remain necessary for protected operations.

If rollback is needed, restore the saved staging media directory at `~/hlx/.origin-gCuEAfXw/previous` on `phtn` and restart only the staging user service before reverting the Worker to `0866a9b9-38bb-45d0-8230-82be6be70662`. Keep production routing closed and repeat both checks after any change.

### Production Cloudflare Tunnel

On December 14, 2026, after both origin guards passed, Cloudflare account `phtn` created the [remotely managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel-api/) `hlx-media-production` (`56767722-2ba0-4ea9-a7d1-a609f5550728`). Configuration version 1 was read back from Cloudflare.

| Ingress | Destination |
| --- | --- |
| `hlx-origin-production.livesnapsnow.com` | `http://127.0.0.1:3051` |
| Any other hostname | `http_status:404` |

The connector token matched the tunnel and account. Keep the operator copy in `~/.config/hlx/production-cloudflared.token` (0600). The [system unit](../infra/hlx-media-tunnel-production.service) uses a separate dynamic user and loads the connector credential through systemd. It receives no runner settings. The Linux amd64 `cloudflared` binary on the host matched the published digest for [2026.12.0](https://github.com/cloudflare/cloudflared/releases/tag/2026.12.0). Both production unit definitions passed systemd verification.

At provisioning the production hostname returned NXDOMAIN. No DNS record or public Worker was published. The existing staging tunnel remained healthy with four connections and its original upstream on port 3050.

The Linux connector started at 05:14:07 Manila time on December 14 under `hlx-tunnel-prod`. The installed unit and binary matched their checksums. The staging user could read neither the root-only token nor the connector process environment. Both the runner and connector stayed active with zero restarts. Automatic startup at boot is disabled for both during rehearsal.

Cloudflare and Linux reported four active production connections. The loopback readiness endpoint returned 200. The connector log confirmed that it loaded the production hostname and port 3051. Request and error counters were both zero. The production hostname still returned NXDOMAIN. Staging retained four connections on its own tunnel. Both origin checks and the published staging playback probe passed again after the connector started. All 94 tests passed (50 Convex, 41 media, three documentation).

To repeat verification, run [the tunnel check](../scripts/verify-production-tunnel.sh) on Linux with `bash scripts/verify-production-tunnel.sh`. It checks systemd isolation, runner health and the connector’s [local metrics](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/monitor-tunnels/metrics/) on `127.0.0.1:20251`. Confirm the production tunnel reports healthy in Cloudflare and repeat the origin checks. Public hostname and Worker requests require separate verification when routing opens.

## Convex deployment selection

The Convex CLI confirmed that `wry-hamster-217` belongs to team `re-up`, project `hlx`, and that `convex dashboard --no-open --prod` resolves to that deployment. The existing deployment was reused. The initial selection check left functions, settings and data unchanged. Keep `.env.local` on personal dev `next-goldfish-589`.

| Setting | Production value |
| --- | --- |
| Dashboard `PUBLIC_CONVEX_URL` and runner `CONVEX_URL` | `https://wry-hamster-217.convex.cloud` |
| Runner `CONVEX_SITE_URL` for HTTP actions | `https://wry-hamster-217.convex.site` |

On December 14, 2026, the dry run for revision `70546b0` passed schema validation with no index removals. Convex deployed the HLX functions and added 39 indexes on `wry-hamster-217`. A read-only `hasPending` request to `/media/store` returned 401 without a credential and with an invalid credential. The production service token returned 200 and confirmed the queue was empty. No staging data was imported. Staging probes remain gated on deployment identity and explicit staging settings.

The [isolation tests](../media/isolation.test.ts) cover the interval between reserving Convex and configuring Firebase and R2. Both production URLs are reserved immediately. The staging runner rejects either one, and the production backend, dashboard and runner remain disabled while other provider settings are missing.

## Configuration before deployment

1. Keep the verified Convex, Firebase and R2 assignments in [the public deployment settings](../media/deployment.ts). On rotation, use the verified SHA-256 digest of the access key ID without a trailing newline for `r2AccessIdSha256`. Never commit private keys, tokens or environment files.
2. Give production Convex its own `FIREBASE_PROJECT_ID`, `HLX_ENVIRONMENT=production` and `HLX_MEDIA_SERVICE_TOKEN`. Use a fresh 32-byte random value encoded as 64 lowercase hexadecimal characters for each runner credential. Prefix the service token with `prod_service_`, the edge metadata token with `prod_edge_` and the playback secret with `prod_playback_`. The runner shares the service token only with its Convex deployment and the edge token only with its Worker. Keep webhook signing secrets, alert tokens and backup credentials independent.
3. Supply the runner variables from [the preflight checks](../media/preflight.ts) through the production service manager. Use `HLX_ENVIRONMENT=production` and start with `bun --no-env-file media/container.ts --production`. For webhook configuration place `configure-webhook` before `--production`. The [staging example](../.env.media.example) uses staging buckets and port 3050. Point the new tunnel only at `127.0.0.1:3051`. Install the origin check on both runners before connecting the production tunnel. The forwarded origin detects routing mistakes and is independent of bearer authentication.
4. Use the [verified dashboard settings](#production-firebase-verification). The production build requires exactly eight public values and disables automatic loading of other environment files. The public docs read the same media origin. The downloadable uploader requires both the key and the origin.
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

The production dashboard configuration check passed with all eight synthetic values present in the generated JavaScript. A conflicting local Firebase ID and an unrelated public variable stayed out of the bundle. Adding an extra public or private key to the production file stopped the build and left no deployable artifact. Both Worker dry runs passed. The full verification suite passed with 50 Convex, 33 media and three documentation tests.

On December 14, the production build passed with the verified provider assignments and both Wrangler dry runs succeeded. The generated JavaScript contained all eight approved public values and neither R2 credential value. No staging identifiers or personal development Convex ID were found. The suite passed with 50 Convex, 40 media and three documentation tests. No Worker was published.

## Live verification still required

- Repeat the [two-runner origin check](#two-way-origin-verification) after routing changes. Review the independent backup writer's provider permissions before its first export.
- Use disposable projects to exercise a production upload, private playback, publish and delete. Verify that staging asset counts, object inventories and quota reservations are unchanged. Check that a known beta embed still plays.
- Verify that disposable staging Firebase credentials and project keys cannot access production. Check that staging playback grants and upload tokens cannot read or modify production media. Retire the disposable credentials after the run.
- When routing opens, verify the production hostname through Cloudflare, runner health, deployment IDs and Worker bindings. Confirm both production services recover after a reboot before launch. Confirm a controlled failure alerts only the intended production recipient, then verify recovery. Record the revision, timestamps and cleanup results before opening invitations.
