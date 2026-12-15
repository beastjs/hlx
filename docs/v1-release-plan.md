# HLX from beta to V1

Draft proposal · December 12, 2026 · [Build plan](build-plan.md) · [Pilot evidence](pilot-acceptance.md)

**Proposed finish line** — An invited team can integrate HLX into a real app, control who can manage and watch its videos, and recover from a failed delivery. The operator can deploy, monitor, roll back, and restore the service with the team's media intact.

Keep the pilot's MP4 input limits, single processing region, private previews, and public iframe. Provision the first production projects by invitation. Revisit open signup, billing, private third-party embeds and DRM after the first production integrations. Track the [live broadcasting prototype and hosted service milestones](live-streaming.md) separately.

## Starting point

P01–P08 passed on staging. The first beta went well. Since `v0.1.0-beta.1`, the repo has gained a redesigned dashboard, staging uptime emails, and [encrypted Convex backups with a restore drill](pilot-recovery.md). The first drill covered database records. A [local media restore](pilot-recovery.md#local-media-restore-and-dashboard-rollback) also verified original files and regenerated playback.

## 1. Beta 2 — verified on staging

**Unpublish** retires a public embed and keeps the video ready for private preview, with no second upload or encode.

- [x] Add the three local verification commands below to [pull request checks](../.github/workflows/check.yml). Extend the [two-project smoke test](../scripts/pilot-smoke.ts) with the visibility checks below. Keep the live smoke test separate from CI.
- [x] Add `POST /v1/assets/{assetId}/unpublish` with the same project permissions as publish. Repeating it on a private ready asset succeeds. Clear public playback access without touching media, quota, or lifecycle webhooks. Publishing again issues a fresh playback ID.
- [x] Show **Unpublish** beside **Copy embed** in the dashboard. Explain that existing embeds will stop working and republishing requires a new snippet. Update the [API reference](p02-foundation.md).
- [x] Deploy the candidate to staging in order from Convex to the Linux runner to the dashboard. Run the two-project smoke test and check sign-in, project switching, interrupted upload, preview, publish, unpublish, republish, and deletion. Check the external iframe in Safari and Chrome and record the revision and results.

**Pass when** a second project cannot change visibility, public lookup fails immediately at the origin, and warmed playlist, segment, and poster URLs stop serving after the configured 60-second cache lifetime. Record actual expiry times. The old embed must stay unavailable after republishing, the new one must play, and private preview must work throughout.

**Local results, December 12** — The working changes on top of `6a488b1` passed the build, type checks, 30 Convex tests and 5 media tests. A temporary harness used two convex-test projects, a test member identity, in-memory storage and cache, the Bun media routes, and FFmpeg. The old public lookup returned 404 immediately. The master playlist, variant playlist, segment and poster returned 404 at the 60.1-second sample. Chrome 158.0.8127.108 and Playwright WebKit 27.2 exercised project switching, interrupted upload recovery, confirmation cancellation, unpublish, private playback, fresh and retired external iframes, and deletion.

**[Live staging results, December 12](pilot-acceptance.md#beta-2-staging-verification)** — The new dashboard and API passed the visibility checks in Chrome and native Safari. The final cached resource returned 404 at the 62.7-second sample. All three test videos were deleted and the test project's storage usage returned to zero.

## 2. Release candidate — complete the developer workflow

**API key management passed on staging on December 12.** Owners can [rotate credentials](pilot-quickstart.md#rotate-an-api-key) and revoke a key after a reload without saving its ID. [Staging results](pilot-acceptance.md#api-key-management-staging-verification)

**Member management passed on staging on December 12.** Owners can [review and remove project members](pilot-quickstart.md#remove-a-project-member). Removed members lost dashboard access and new API requests returned 403. A controlled browser clock verified that expired invitations and share links disappear. [Staging results](pilot-acceptance.md#member-management-staging-verification)

**Webhook recovery passed on staging on December 13.** Owners can [inspect and replay failed events](pilot-quickstart.md#replay-a-failed-webhook). A receiver verified the replay after six failed attempts and processed the event only once. Successful delivery cleared the alert. [Staging results](pilot-acceptance.md#webhook-replay-staging-verification)

**Developer documentation passed on staging on December 13.** The [public quick start](https://hlx.phtn458.workers.dev/docs/get-started) and [receiver](https://hlx.phtn458.workers.dev/docs/receiver) are separate from [operator setup](pilot-quickstart.md). The downloaded examples produced a signed delivery and a working external embed. [Staging results](pilot-acceptance.md#developer-docs-staging-verification)

## 3. Production rehearsal — start alongside the release candidate

- [x] **Protect storage and quota.** Expire unfinished uploads after 24 hours of inactivity. Abort abandoned multipart uploads and release reservations only after cleanup succeeds. Owners can [retry failed cleanup](pilot-quickstart.md#retry-failed-storage-cleanup) from Alerts. [Staging results](pilot-acceptance.md#upload-expiry-staging-verification)
- [x] **Measure capacity.** The [two-project rehearsal](pilot-capacity.md) measured queue time, readiness, storage checks, playback, cleanup and Convex contention. It identified two blockers for invitations, both verified below.
- [x] **Restore reliable playback.** Single and paired viewers reached the end in Chrome, the player recovered from a transient segment failure and public error reports reached project metrics. [Staging results](pilot-acceptance.md#playback-reliability-staging-verification)
- [x] **Keep the queue moving.** The [runner](../media/container.ts) processes two encodes alongside cleanup. In the [staging rehearsal](pilot-capacity.md#staging-runner-verification), a short clip started in 1.687 seconds and cleanup finished in 2.544 seconds during a long encode. All five Chrome plays finished. Keep the [invitation criteria](pilot-capacity.md#invitation-criteria) in place.
- [x] **Prepare production isolation.** The [inventory and local checks](production-isolation.md) cover the dashboard, media Worker, Firebase, Convex, R2, runner, tunnel, credentials, backups and alerts. Separate build outputs and environment checks passed with synthetic settings.
- [x] **Prepare production services.** The [runner and tunnel units](production-isolation.md#production-runner-and-tunnel) passed isolated Linux verification. The runner requires separate production settings and credentials.
- [x] **Confirm production Convex.** The default for `re-up/hlx` is [`wry-hamster-217`](production-isolation.md#convex-deployment-selection). Both production templates use the verified endpoints.
- [x] **Create private production storage.** The [three production R2 buckets](production-isolation.md#production-r2-verification) have no public access. The local staging credential could not list any of them.
- [x] **Provision production Firebase.** The [production project and dashboard app](production-isolation.md#production-firebase-verification) have a separate web key and Google sign-in. Verify interactive login during the live rehearsal.
- [x] **Verify production media credentials.** The [R2 access checks](production-isolation.md#production-r2-verification) passed for both production media buckets. Cloudflare denied lists across environments and on both backup buckets. The production dashboard build and both Worker dry runs passed.
- [x] **Configure production secrets.** [Convex and runner settings](production-isolation.md#production-secrets) matched on readback. Staging rejected the production file.
- [x] **Deploy the production backend.** The [Convex deployment](production-isolation.md#convex-deployment-selection) passed the schema and media authentication checks.
- [x] **Prepare the Linux release.** The [packaged runner](production-isolation.md#linux-rehearsal) passed dependency, unit and origin checks. A separate host check verifies the installed service.
- [x] **Verify the private production runner.** The [installed system service](production-isolation.md#private-runner-verification) passed loopback, isolation and provider checks. Boot startup remains disabled.
- [x] **Verify both origin guards.** [Both runners](production-isolation.md#two-way-origin-verification) rejected the other origin for API and playback requests. Published staging playback passed.
- [x] **Provision the Cloudflare tunnel.** The [production ingress](production-isolation.md#production-cloudflare-tunnel) points only to port 3051 with a 404 fallback. Public DNS remains closed.
- [x] **Verify the production connector.** The [Linux connector](production-isolation.md#production-cloudflare-tunnel) and Cloudflare reported four connections. Both origin checks and staging playback passed again.
- [ ] **Provision remaining production resources.** Configure production DNS and the media Worker for rehearsal, complete the [provider inventory](production-isolation.md#inventory) and deploy the application before the live rehearsal.
- [ ] **Verify live isolation after provisioning.** Confirm actual permissions, routing and credential rejection with the [live checklist](production-isolation.md#live-verification-still-required). Keep beta assets and links on staging unless a migration is agreed.
- [x] **Prove recovery in isolation.** Two [local drills](pilot-recovery.md#local-media-restore-and-dashboard-rollback) recovered an original video, regenerated HLS and played the original embed. Both verified revocations, deletion, quota, pending webhook deduplication and dashboard rollback.
- [ ] **Verify live recovery after provisioning.** Protect originals and security changes independently of the database snapshot. Rehearse recovery with provider-backed storage, managed keys and a representative library against the [proposed targets](pilot-recovery.md#recovery-targets).
- [x] **Test monitoring locally.** The [local drill](pilot-acceptance.md#local-monitoring-drill) verified published HLS, private upload readiness and cleanup. Simulated failures verified independent alerts and recovery for playback, uploads, stale backups and failed cleanup.
- [x] **Monitor the actual service.** [Staging monitoring](pilot-acceptance.md#staging-monitoring-drill) is active. The staging operator received one alert for two failed playback checks. The next healthy observation came 13.869 seconds after the first failure in the on-demand drill. The hourly upload reached ready in 3.531 seconds and cleanup released all storage. Production still needs its [own alert routing and verification](production-isolation.md#live-verification-still-required).

## 4. V1 — invite the first production team

Run the [release checklist](pilot-acceptance.md#release-checklist) plus the new visibility, access, recovery, and replay tests on the release candidate. Save a release record with the revision, environment, measured limits, test results, and rollback steps. Use disposable test projects for destructive checks.

Start with one invited team. Verify their first signed webhook and external playback, then review queue delay, failed deliveries, player errors, and storage usage before expanding. Pause expansion for unresolved isolation, data-loss, playback, or recovery failures.

## Local verification baseline

At `6a488b1`, `bun run check`, `bun run test:convex` (29 tests), and `bun run test:media` (4 tests) passed. The build emitted an Rspack deprecation warning. Browser, staging smoke, live logs, and traffic checks remain separate.

The Convex code-only checklist scored 95/100 (100 − 5 for one medium query freshness issue, zero high or low findings). Authorization and code review ran locally. Live advisor and insights checks were skipped because this review covered the checkout only.
