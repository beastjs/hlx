# HLX from beta to V1

Draft proposal · December 12, 2026 · [Build plan](build-plan.md) · [Pilot evidence](pilot-acceptance.md)

**Proposed finish line** — An invited team can integrate HLX into a real app, control who can manage and watch its videos, and recover from a failed delivery. The operator can deploy, monitor, roll back, and restore the service with the team's media intact.

Keep the pilot's MP4 input limits, single processing region, private previews, and public iframe. Provision the first production projects by invitation. Revisit open signup, billing, private third-party embeds, live streaming, and DRM after the first production integrations.

## Starting point

P01–P08 passed on staging. The first beta went well. Since `v0.1.0-beta.1`, the repo has gained a redesigned dashboard, staging uptime emails, and [encrypted Convex backups with a restore drill](pilot-recovery.md). The restore drill covered database records. Recovery of the original video files still needs evidence.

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

| Work | Acceptance test |
| --- | --- |
| Give owners a list of current members and a removal action. | Remove a member, then verify subsequent API and dashboard access, owner protection, and cross-project denial. Verify the documented lifetime of previously issued private URLs. |
| Make webhook failures actionable. Show endpoint status and recent attempts, then allow an owner to replay a failed event. Keep initial endpoint provisioning with the operator for this release. | A receiver fails through the retry limit, recovers, verifies a signed replay with the original event ID and body, and deduplicates it. Successful delivery clears the alert. |
| Separate the developer guide from the [operator setup](pilot-quickstart.md). Include a runnable upload and receiver example, error responses, retries, and embed lifecycle. | After project and endpoint provisioning, a new developer can go from a project key to a working external embed using only the guide. |

## 3. Production rehearsal — start alongside the release candidate

- [ ] **Protect storage and quota.** Define an inactivity window for abandoned uploads. Expire only inactive sessions, abort multipart storage, and release reservations once cleanup succeeds. Alert and provide a retry path for exhausted cleanup jobs. Test a stalled upload alongside a slow active one.
- [ ] **Measure capacity.** The [runner](../media/container.ts) currently handles cleanup and encoding in one loop. Run overlapping short and near-limit uploads from two projects while viewers play video. Measure queue delay, upload-to-ready time, playback failures, deletion delay, and storage-check latency. Review live Convex errors and contention during the run. Record the supported concurrency and the thresholds for pausing new invitations.
- [ ] **Isolate production.** Inventory dashboard and media origins, Firebase, Convex, R2, runner, tunnel, credentials, backups, and alerts. Verify production cannot write staging data or accept staging credentials. Keep beta assets and links on staging unless a migration is agreed.
- [ ] **Prove recovery.** Set recovery-time and data-loss targets. Restore a test project and its original media in isolation, recover or regenerate HLS, and play the existing embed. Check revoked access, deleted assets, quota, and pending webhooks before enabling writes. Time the drill and rehearse application rollback.
- [ ] **Monitor the actual service.** Extend the staging health probes with a known published playback check, a controlled upload-to-ready check, and alerts for stale backups and failed cleanup. Exercise a failure and recovery and record who responds.

## 4. V1 — invite the first production team

Run the [release checklist](pilot-acceptance.md#release-checklist) plus the new visibility, access, recovery, and replay tests on the release candidate. Save a release record with the revision, environment, measured limits, test results, and rollback steps. Use disposable test projects for destructive checks.

Start with one invited team. Verify their first signed webhook and external playback, then review queue delay, failed deliveries, player errors, and storage usage before expanding. Pause expansion for unresolved isolation, data-loss, playback, or recovery failures.

## Local verification baseline

At `6a488b1`, `bun run check`, `bun run test:convex` (29 tests), and `bun run test:media` (4 tests) passed. The build emitted an Rspack deprecation warning. Browser, staging smoke, live logs, and traffic checks remain separate.

The Convex code-only checklist scored 95/100 (100 − 5 for one medium query freshness issue, zero high or low findings). Authorization and code review ran locally. Live advisor and insights checks were skipped because this review covered the checkout only.

**Step 2 follow-up** — [projectInvites.list](../convex/projectInvites.ts#L71) filters on the current time and the [dashboard](../src/PilotProjectInvites.btsx) keeps the fetched list in memory. An invite can remain visible after expiry, although redemption checks expiry again. Refresh the list at expiry and test the owner view with a controlled clock.
