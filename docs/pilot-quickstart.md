# HLX pilot quickstart

This guide covers operator setup. For an existing project, start with the [developer quick start](https://hlx.phtn458.workers.dev/docs/get-started) and [webhook receiver example](https://hlx.phtn458.workers.dev/docs/receiver).

The staging dashboard uses `https://hlx.phtn458.workers.dev`. Its media API uses `https://hlx-media-staging.phtn458.workers.dev` and forwards requests to the Linux runner through Cloudflare Tunnel. Firebase handles sign-in, Convex holds project and media state, and R2 holds the original files and HLS output.

## Configure staging services

1. On the designated Convex deployment, set `FIREBASE_PROJECT_ID` to the staging Firebase project ID. Set `HLX_MEDIA_SERVICE_TOKEN` to a random secret of at least 32 bytes. Use the same token on the Linux runner. The runner uses the Convex deployment URL for membership queries and its Convex HTTP Actions URL for media operations.
2. Create private R2 Standard buckets `hlx-staging-originals` and `hlx-staging-renditions`. Use an R2 token with Object Read & Write access scoped to those buckets. Put its key ID and secret in `.env.media` on the runner. [R2 authentication](https://developers.cloudflare.com/r2/api/tokens/)
3. Authorize the dashboard hostname in the Firebase project's Auth settings. Provision two separate Convex projects for two Firebase users so the pilot can check project isolation. [Media API reference](p02-foundation.md)

## Start the Linux runner

Place the checkout at `~/hlx`, install Bun at `~/.bun/bin/bun`, and make FFmpeg and FFprobe available in the system path. Copy `.env.media.example` to `.env.media` and fill in the Convex, Firebase, playback signing, and R2 settings. Keep the API bound to `127.0.0.1:3050`.

```sh
bun install --frozen-lockfile --production
install -Dm644 infra/hlx-media.service "$HOME/.config/systemd/user/hlx-media.service"
systemctl --user daemon-reload
systemctl --user enable --now hlx-media.service
curl --fail http://127.0.0.1:3050/internal/health
```

A Docker host can run the same service with `docker compose -f compose.media.yaml up -d --build`.

Each runner can process two videos and one cleanup job at once. Allow temporary disk space for two source downloads and both sets of renditions. Each job can write or delete up to eight objects at once. Convex defers deletion of an asset while its encode holds a valid lease. Wait for active jobs to finish before restarting the service. Check the [staging capacity results](pilot-capacity.md) before scheduling overlapping uploads.

## Connect Cloudflare

For staging and beta traffic, use a named tunnel with a published hostname. In Cloudflare, publish `hlx-origin-staging.livesnapsnow.com` to `http://127.0.0.1:3050`. Store the connector token on `rzsh` in `~/.config/hlx/cloudflared.token` with mode `0600`, then install the service from the checkout. [Cloudflare Tunnel setup](https://developers.cloudflare.com/tunnel/get-started/)

```sh
install -Dm644 infra/hlx-media-tunnel.service "$HOME/.config/systemd/user/hlx-media-tunnel.service"
systemctl --user daemon-reload
systemctl --user enable --now hlx-media-tunnel.service
export HLX_TUNNEL_URL=https://hlx-origin-staging.livesnapsnow.com
curl --fail "$HLX_TUNNEL_URL/internal/health"
```

For local testing, start a Quick Tunnel on Linux and use its printed HTTPS URL as `HLX_TUNNEL_URL`. The URL changes each time the Quick Tunnel starts. [Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)

```sh
cloudflared tunnel --url http://127.0.0.1:3050 --protocol quic --edge-ip-version 4
```

Generate a random secret of at least 32 bytes and set `HLX_EDGE_METADATA_TOKEN` in the runner's `.env.media` and a local `.env.media-worker` file for Wrangler. The secret authenticates cache delivery reports. Restart the runner after saving its environment.

```sh
bunx wrangler deploy --config wrangler.media-linux.jsonc \
  --var "HLX_MEDIA_UPSTREAM:$HLX_TUNNEL_URL" \
  --secrets-file .env.media-worker
```

Deploy the staging media Worker before switching the runner to a release that requires `HLX-Media-Origin`. The Worker supplies the marker for API and playback requests. Direct tunnel health checks need no marker. Run the [two-way origin checks](production-isolation.md#two-way-origin-verification) after a routing change.

Build the frontend with the staging Firebase public config, `PUBLIC_CONVEX_URL`, and `PUBLIC_HLX_MEDIA_ORIGIN=https://hlx-media-staging.phtn458.workers.dev`. Deploy it with `bunx wrangler deploy --env ''`. [Frontend deployment](p07-deployment.md)

## Staging uptime

The **Verify staging uptime** Convex cron runs every five minutes on `wooden-sockeye-108`, where `HLX_STAGING_UPTIME_ENABLED` is set to `true`. It expects HTTP 204 from the named tunnel's health endpoint and HLX's HTTP 401 missing-bearer response from the public media API. It retries a failed probe once and records the affected endpoint in Convex Logs. [Staging logs](https://dashboard.convex.dev/d/wooden-sockeye-108/logs)

The first failed check in an outage sends an email from `uptime@alerts.livesnapsnow.com`. A healthy check re-arms notifications. If the relay cannot confirm a send, the next failed check retries it. The Cloudflare relay uses a verified recipient configured in `HLX_STAGING_UPTIME_ALERT_TO`. Store `HLX_STAGING_UPTIME_ALERT_TOKEN` as a secret on the relay and in Convex, and set `HLX_STAGING_UPTIME_ALERT_URL` in Convex to the relay's `/uptime` endpoint. [Email delivery activity](https://developers.cloudflare.com/email-service/observability/logs/)

Send a labeled test email through the relay without changing the current outage state.

```sh
bunx convex run --deployment wooden-sockeye-108 mediaUptime:testAlert '{}'
```

If the named tunnel probe fails, check `systemctl --user status hlx-media.service hlx-media-tunnel.service` on the Linux host. When the tunnel passes and the public media API fails, check the Worker logs and its `HLX_MEDIA_UPSTREAM` setting. Run **Staging media uptime** on demand for a second check from GitHub Actions. [Manual workflow](https://github.com/beastjs/hlx/actions/workflows/staging-uptime.yml)

The [backup and recovery runbook](pilot-recovery.md) records the verified Convex staging restore and the procedure for recovering data.

## Staging service monitoring

**Active on staging since December 13, 2026.** The public clip lives in **HLX Staging Playback**. The private upload check uses **HLX Staging Monitor**. Keep these projects separate from beta access and webhooks. The probes require explicit opt-in and run only on `wooden-sockeye-108`. [Staging results](pilot-acceptance.md#staging-monitoring-drill) · [Local drill](pilot-acceptance.md#local-monitoring-drill)

| Check | Schedule | What triggers an alert |
| --- | --- | --- |
| Published playback | Every five minutes | A lookup fails, the first rendition is incomplete, or its initialization file or first segment fails the MP4 structure check. Use the Chrome rehearsal for full playback. |
| Backup | Every five minutes | The private backup Worker cannot confirm a recent encrypted Convex snapshot. See [backup cadence](pilot-recovery.md#backup-cadence). |
| Cleanup | Every five minutes | At least one project has an unresolved failed cleanup alert, including retries still in progress. |
| Private upload | Hourly at minute 37 UTC | Configuration or isolation checks fail, a transfer fails, the asset becomes public, readiness exceeds two minutes after transfer, or deletion cannot be confirmed. |

### Check the latest results

Run this read-only query from the checkout. It prints the latest observation time in UTC and whether each check is failing. It omits credentials, asset IDs and email receipts.

```sh
bunx convex run --deployment wooden-sockeye-108 --inline-query 'return (await ctx.db.query("mediaUptimeState").take(5)).map(s=>({ check:s.key, observedAt:s.checkedAt?new Date(s.checkedAt).toISOString():null, failing:!!s.outage }))'
```

Expect five rows after the first hourly upload. A null timestamp means the first check has yet to finish. The `staging` row covers the runner and public API. Check the timestamps against each schedule. A missing or stale observation needs investigation even when no email arrived. Check Convex cron history and logs before starting another upload. The hourly reservation also applies to manual runs.

### Enable on staging

1. Confirm the staging operator on duty receives the verified relay mailbox and has agreed to the exercise. Roll out the fixed encoder (`8be17a5`), the private backup Worker, the relay with its `BACKUP_STATUS` service binding, then the Convex changes on `wooden-sockeye-108`. Leave the new flag off until setup is complete. Verify the existing uptime checks still pass.
2. Publish a short synthetic clip in a dedicated playback project. Set `HLX_STAGING_PLAYBACK_ID` to its public playback UUID. The playback requests count toward the project's delivery metrics.
3. Create a separate, empty project named **HLX Staging Monitor** with no webhook or tester access. Set `HLX_STAGING_UPLOAD_PROJECT_ID` and store a new project key as `HLX_STAGING_UPLOAD_API_KEY` in staging Convex. Keep the project exclusive to this check. Each run consumes one upload session and creates ordinary job and event records.
4. Generate a tiny MP4 in an empty temporary directory. Store the single-line base64 output as `HLX_STAGING_UPLOAD_MP4` in staging Convex. Keep credentials out of the repository, command history and logs.

```sh
ffmpeg -loglevel error -f lavfi -i color=c=blue:s=320x180:r=8 -t 2 -an -c:v libx264 -threads 1 -pix_fmt yuv420p -movflags +faststart monitor.mp4
openssl base64 -A -in monitor.mp4
```

5. Confirm both relay settings under [Staging uptime](#staging-uptime). Set `HLX_STAGING_MONITORING_ENABLED=true` alongside `HLX_STAGING_UPTIME_ENABLED=true` on staging only. Check Convex Logs for `mediaUptime:checkService` and `mediaUptime:checkUpload`. The upload check reserves at most one session per UTC hour, polls every five seconds, deletes only its own asset even after a timeout and expects HTTP 404. Confirm asynchronous storage cleanup separately.

### Respond and rehearse

The staging operator on duty at the verified relay address responds first. Each check sends once per continuous outage. A healthy observation clears that check and allows the next incident to notify. If the relay fails, inspect Convex Logs and Cloudflare email activity. Failed submissions can retry on the next failed check. A Convex or relay outage can prevent mail entirely.

- For playback, verify the configured fixture and fetch its playlists, initialization file and first segment. Old single-rendition output with a literal `init_%v.mp4` reference may need regeneration from the original.
- For uploads, check the monitor project, key, limits, queue and runner. A lost creation response or interrupted action can leave a private asset. Verify ownership before retiring it. An active asset blocks the next upload.
- For backup failures, inspect the scheduled Worker logs and archive metadata. Preserve the last good archive and verify a replacement with the restore procedure.
- For cleanup, locate the unresolved `failed_cleanup` records, check storage access and have the project owner [retry failed storage cleanup](#retry-failed-storage-cleanup). Confirm quota release and resolution. Escalate persistent failures to the project owner.

For an agreed live alert exercise, temporarily set only the playback fixture ID to an unused UUID. Confirm one alert across two failed checks. Restore the original ID, verify a healthy check and record the revision, timestamps, actual responder and recovery time. To roll back, disable `HLX_STAGING_MONITORING_ENABLED`, let in-flight checks finish, inspect any residual fixture and revoke the monitor key. Preserve the original uptime configuration.

## Capacity before inviting more teams

Review the [capacity results and invitation criteria](pilot-capacity.md). The rehearsal includes commands for measuring job latency and checking complete playback in Chrome. Use separate test projects with no webhook endpoints.

## First beta project

Use **HLX Beta 01** on staging for the first external tester. The existing **HLX Pilot** owner owns this project, which starts with the default upload and storage limits. Create the tester’s invite from this project. If they need an API key or a webhook, configure it in the same project so their integration stays scoped to their media.

## Run a pilot upload

On the project owner's dashboard, use **Project invites** to create a link for the developer's Google account email. Share the link with that developer. The link expires after seven days and grants the member role when the invited account accepts it. Pending links can be revoked from the same section.

Owners can check **Project alerts** for encodes that have waited five minutes to start, had an expired processing lease for at least one minute, or run for 45 minutes on the same attempt. Stalled alerts clear when an attempt finishes, a new attempt starts, or the video is deleted. Webhook alerts appear once delivery stops retrying and show the event, attempt count, and last response status.

Each project starts with 20 upload starts per UTC hour and 10 GB of media storage. The dashboard shows current usage and the next reset. Storage includes originals, generated playback files, and space reserved by uploads and encodes in progress. Unfinished uploads expire after 24 hours without a valid part transfer. You can also delete an upload or video manually. Space becomes available when cleanup succeeds. [Media limits API](p02-foundation.md#project-limits)

1. Sign in on the dashboard and open the pilot project. Under **Developer API keys**, issue a project key and store it securely. Repeat with a different project to get a second key for the isolation check.
2. Configure an HTTPS webhook receiver with the signing secret. Upload a video through the dashboard, wait for `asset.ready`, preview it, and publish it. Paste the copied iframe into a page on another origin. [Webhook verification](p02-foundation.md#webhook-delivery)
3. Run the automated smoke check with an MP4 larger than 8 MiB and the two pilot keys available as `HLX_SMOKE_API_KEY` and `HLX_SMOKE_OTHER_API_KEY`.

```sh
HLX_SMOKE_MEDIA_ORIGIN=https://hlx-media-staging.phtn458.workers.dev \
  bun run pilot:smoke ./sample.mp4
```

The smoke check repeats a multipart chunk, waits for HLS, verifies project isolation and private playback, then publishes, unpublishes, and republishes the video. It checks that the new link works and polls the old public media URLs for expiry before deleting its test asset. Allow about an extra minute for the cache check. Run the browser and webhook checks separately for staging sign-off. [Pilot acceptance](pilot-acceptance.md)

## Retry failed storage cleanup

1. As the project owner, open **Alerts** and find **Storage cleanup failed**. Note the asset ID and attempt count. The asset is already unavailable, but its storage can still count against the project limit.
2. Have the operator check the runner logs and R2 access for that asset. Once the problem is fixed, choose **Retry cleanup** and confirm the asset ID. This retries deletion and cannot restore the video.
3. Wait for the alert to clear and check storage usage. Each retry allows up to eight more attempts. If they all fail, the same alert shows the updated total. Share the asset ID and attempt count with the operator before retrying again.

## Replay a failed webhook

1. As the project owner, open **Alerts** and choose **Review delivery** for the failed webhook. You can also open **Webhooks** to browse events. Expand the attempt count to see recent HTTP results and times.
2. Match the event ID to your receiver logs. Fix the failure and confirm that the receiver can safely acknowledge an event it has already processed. A timeout can happen after the receiver saves the event.
3. Check the configured origin. Ask the operator to confirm the full URL and signing secret if the endpoint has changed. Select **Replay event** and confirm. HLX sends the original event to the current endpoint with a fresh signature.
4. Watch for **Delivered** and confirm the alert clears. If another retry is scheduled, let it finish. If delivery fails again, the same alert shows the updated result. [Retry schedule and signatures](p02-foundation.md#webhook-delivery)

## Remove a project member

1. Open **Members** as the project owner. Check the person's invited address, role, and join date. For accounts added directly by an operator, use the membership ID to confirm the account with the operator. Owners cannot be removed.
2. Select **Remove** and confirm the person and project. The member loses signed-in access to that project, including new private preview requests. Their videos, public embeds, and other projects stay intact. Previously issued private URLs can work for up to 35 minutes from issuance.
3. Review **Invites** for other addresses they may use. Removal revokes pending links for the invited address shown in **Members**. Revoke any additional links manually, including those for operator-added accounts without a recorded address. To restore access, use **Invite member** to issue a fresh link.
4. [Rotate any project API keys](#rotate-an-api-key) they could use. Removing a member leaves project keys active.

## Rotate an API key

1. Open **API keys** as the project owner. Find the active key by name or ID. You can rename older keys without changing their tokens.
2. Select **Rotate**, name the replacement, and select **Create replacement**. Save the token in your application's secret store before selecting **Done** or leaving the screen. Both keys are active.
3. Switch your integration to the replacement and verify an authenticated request such as `GET /v1/limits`. Check every service that uses the old key.
4. Select **Revoke previous key** or find the original under **Active keys** and select **Revoke**. Confirm the name and ID. Check **Revoked** for the timestamp. Revocation is permanent.
