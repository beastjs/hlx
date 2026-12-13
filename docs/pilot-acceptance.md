# HLX pilot acceptance

The pilot passes when a project member can sign in with Firebase on the Cloudflare staging app and see their Convex projects. A developer can follow the quickstart, upload a file, receive a valid `asset.ready` webhook, publish the asset, and play its iframe embed on an external site in Safari and Chrome. [HLX build plan](build-plan.md)

Assign one agent to each task and one coordinator to integrate the changes. Start with P01. Freeze shared API, event, and storage contracts before splitting implementation work. Agents should return their changes, verification commands and results, and any staging checks that still need to run. The coordinator checks off each task after reviewing its evidence.

| Task | Work | Depends on |
| --- | --- | --- |
| P01 | Staging proof and shared contracts | — |
| P02 | Firebase identity, Convex project access, and media API foundation | P01 |
| P03 | Resumable upload and job enqueue | P02 |
| P04 | Transcoding worker | P02 |
| P05 | Private playback, public embeds, and deletion | P02, P04 |
| P06 | Webhook delivery | P02 |
| P07 | Dashboard and Cloudflare deployment | P02, P03, P04, P05 |
| P08 | Quickstart and integrated release checks | P03, P04, P05, P06, P07 |

## P01 — Staging proof and shared contracts

The [P01 runbook](p01-spike.md) includes local results and the procedure for staging verification.

- [x] Run a thin upload-to-playback flow using the Beast frontend, UpChunk, a real resumable storage session, FFmpeg, and Video.js v10. Interrupt an upload mid-chunk and check that it recovers with the same session.
- [x] Generate a poster and at least two renditions from a source that supports them. Play and seek in Safari and Chrome, and confirm a quality switch by observing requests for both renditions.
- [x] Record the upload and asset API shapes, state transitions, queue payload, output layout, and webhook event envelope for implementation agents. Record the upload limits and accepted inputs with the contracts.

**Pass when** the staging flow has reproducible steps and evidence of upload recovery, browser playback, and rendition switching.

## P02 — Firebase identity, Convex project access, and media API foundation

See the [P02 setup and API reference](p02-foundation.md) for configuration and local verification.

- [x] Configure Convex to verify ID tokens from the environment’s Firebase project. Add profiles, projects, memberships, and preferences. Derive the caller’s identity from the verified token and check current membership for project reads and writes.
- [x] Accept Firebase ID tokens from dashboard clients and check project membership in Convex. Keep project-scoped keys for developer integrations. Store media records, processing jobs, and events in Convex.
- [x] Implement authenticated asset list, detail, publish, and delete requests. Allow publication only for ready assets. Make delete mark the asset unavailable and hand off media cleanup to P05.
- [x] Scope lookups and mutations to the caller’s project. Return stable asset IDs and status to API clients and the dashboard.

**Pass when** two signed-in users can access their own projects in Convex and their own assets through the media API. A caller from the other project is denied through both data paths. A token from a different Firebase project is rejected, and a developer API key cannot read, publish, or delete another project’s asset.

## P03 — Resumable upload and job enqueue

- [x] Add an authenticated upload endpoint that returns the upload ID, asset ID, session URL, and upload token. Transfer UpChunk requests through the Linux runner to R2 and show progress, recovery, and errors on the dashboard.
- [x] Validate the finalized R2 object’s ETag and size before enqueueing. Keep upload tokens out of logs and commit part receipts and finalization idempotently.
- [x] Persist the upload completion time and transition to `queued` with the job record so a retry can recover a failed handoff.

**Pass when** a paused or briefly disconnected browser upload completes in the same session, repeating an accepted part or finalization produces one processing job, and an oversized input does not reach FFmpeg.

## P04 — Transcoding worker

- [x] Probe inputs and enforce the pilot duration and format limits. Produce aligned HLS renditions and a poster, preserving aspect ratio and skipping upscales. Cover a landscape input, a portrait input, and a clip with no audio.
- [x] Publish the output pointer after all referenced files exist. Record status, readiness time, and lifecycle events durably. Retry transient failures with bounded attempts and record a clear reason for terminal failures.
- [x] Handle duplicate job execution and worker restart. Reclaim unfinished work and clean up outputs from abandoned attempts.

**Pass when** supported sources reach `ready`, corrupt and over-duration inputs reach `failed` with a reason, and each recovery scenario produces one playable output set and one logical `asset.ready` event. Exercise both a transient transcode failure and a worker restart.

## P05 — Private playback, public embeds, and deletion

- [x] Serve ready assets through the media Worker. Issue short-lived signed paths to authorized members and scope them to the asset’s master and variant playlists, segments, and poster.
- [x] Expose an iframe player for published assets that works on a separate site. Confirm the private storage origin cannot be accessed directly by viewers.
- [x] On deletion, stop issuing playback access and handle CDN invalidation or expiry. Document and verify separate deadlines for disabling existing playback URLs and removing stored outputs and source media.
- [x] Record player errors and attribute CDN delivery bytes to the owning project. Make both metrics visible to the pilot operator.

**Pass when** a published embed plays on a separate origin, and requests without a valid grant scoped to the asset are denied for every private media resource even after the CDN cache is warm. Old delivery URLs stop serving within the documented deletion window.

## P06 — Webhook delivery

- [x] Give the pilot operator a way to configure one HTTPS webhook endpoint and signing secret per project. Deliver signed `asset.ready` and `asset.failed` events with an event ID, asset ID, event timestamp, and asset status. Document how consumers verify signatures and deduplicate events.
- [x] Retry transient delivery failures with backoff. Keep the event ID and payload stable across retries and expose delivery attempts to the pilot operator.

**Pass when** a test receiver verifies both event types, returns a temporary error for one delivery, then receives and handles the retry as the same event.

## P07 — Dashboard and Cloudflare deployment

- [x] Wire Firebase sign-in and sign-out into Beast and Octane. Use the Convex JavaScript client for the signed-in user’s profile and projects. Refresh ID tokens when needed and clear private state on sign-out.
- [x] Build project navigation, asset list, upload progress, and asset detail. Pass Firebase ID tokens to the media API for authenticated actions.
- [x] Show current processing state, a failure reason when applicable, a private preview for ready assets, and a copyable iframe snippet after publication. Connect publish and delete actions to the API.
- [x] Configure Wrangler to serve the Rsbuild `dist/` directory as Workers Static Assets with SPA routing. Deploy the staging build with the matching Firebase web config, Convex URL, and media API origin. Verify API CORS and the Firebase authorized domain settings for the selected sign-in method.

**Pass when** a project member can sign in on the deployed dashboard, refresh a project deep link, upload, inspect progress, preview, publish, copy the embed, and delete. An invalid input shows a failure reason. Signing out clears the private project view and access to its actions.

## P08 — Quickstart and integrated release checks

- [x] Write a copyable quickstart covering dashboard sign-in, API credentials, the Linux service, webhook setup, upload, publication, and embedding. [Pilot quickstart](pilot-quickstart.md)
- [x] Run the quickstart on the Cloudflare staging app with a fresh project and an independent host page.
- [x] Run `bun run check` and the backend verification commands added by the implementation agents. Record the build or revision, staging environment, browser versions, asset and event IDs, and observed results without including access tokens or session URLs.
- [x] Surface time from upload completion to asset readiness using the recorded timestamps. Run the release checklist below and save evidence links where the coordinator can access them.

**Pass when** every release check has a recorded result and the quickstart succeeds end to end.

### Local verification on December 11, 2026

- Revision `194fedf` passed `bun run check`, `bun run test:media`, and `bun run test:convex`.
- The `rzsh` Linux runner transcoded a 43 MiB MP4 with FFmpeg 9.0.2. The smoke command ran through a local media Worker with an isolated Convex backend and S3-compatible test storage. It repeated the first multipart chunk, checked project isolation and signed playback, read a published HLS playlist and segment, and confirmed the asset disappeared after deletion. The test asset ID was `f1f20a8e-d93b-4a4c-8390-f0d282b43f50`.
- Staging dashboard version `bdf343a7-973b-44da-a532-a3b4bf65fd1d` served a signed-out project deep link and reload in Chrome 158.0.8127.108 and Playwright WebKit 27.2. Two Firebase test identities each saw one separate project on Convex staging, `wooden-sockeye-108`. Signed-out Convex queries returned no projects. [Staging dashboard](https://hlx.phtn458.workers.dev)

### Live staging verification on December 11, 2026

- The build and the media and Convex test suites passed. Dashboard version `b97f7ecc-9877-4bb8-99a0-fcb9b07269ea` uses Convex `wooden-sockeye-108`. Media Worker version `3e0ef5b4-250b-40c3-a99e-2c7ea3cc51b7` reaches `rzsh` via Quick Tunnel. Both private R2 buckets passed read, write, and delete checks. [Dashboard](https://hlx.phtn458.workers.dev) · [Media API](https://hlx-media-staging.phtn458.workers.dev/v1/assets)
- Two synthetic Firebase accounts each saw only their own Convex project. Chrome 158.0.8127.108 loaded a protected deep link after Firebase SDK sign-in, refreshed the token after a 401, and cleared private state on sign-out. The other project's key could neither read, publish, delete, nor obtain playback access for the test asset.
- The live API smoke run repeated an 8 MiB part, transcoded a 13 MB MP4, played private and public HLS, and deleted its test asset `0da353d3-15c0-479b-aa4a-6430ff477aa8`. Chrome resumed a deliberately interrupted upload in its original session, opened the private preview, published asset `7bb26105-eaf9-4f9d-8800-7dad115c217b`, copied the responsive iframe, and deleted the asset through the dashboard. Chrome and Playwright WebKit 27.2 played and sought the external iframe and confirmed both quality selections. Safari 27.2 played the same external embed, selected 360p and 720p, and scrubbed to 0:11.
- Shutting down the service while FFmpeg was encoding forced a new lease. The runner recovered asset `667b56b9-ca3f-444f-b394-7d02533b22d9`, idempotently finalized the upload, and published one playback ID and one R2 rendition set. A local FFmpeg run with an injected transient storage error requeued the first attempt and kept the second output. Live staging kept the silent portrait at 360 × 640 and rejected a corrupt MP4, a source longer than 30 minutes, and an upload request above 2 GB.
- The temporary receiver verified the HMAC of both event types. `asset.ready` event `35328edb-5e40-4d1c-9b0b-9b1509d5c824` returned 503 on its first delivery and 204 on the retry with the same event ID and body. The receiver accepted `asset.failed` event `bfee71fe-afcf-4aba-86af-e7af1add609e` and refused unsigned requests.
- The R2 origin refused unsigned access. Private playlists used `no-store`, and unsigned and expired grants were refused. After deletion, playback discovery returned 404 immediately. The three warmed public HLS URLs returned 404 by the 62.3-second sample with 2.5-second polling. R2 originals and renditions were absent at the 23-second check.
- The operator metrics endpoint showed an average of 24.846 seconds from upload completion to readiness across two normal pilot encodes. A synthetic player-error report incremented only the owning project's count. Three cache hits on a 140-byte manifest attributed 420 cache bytes to its project. Convex added those bytes to the project's total delivery counter. The other project's cache counter stayed at zero.

### Beta integration rehearsal on December 11, 2026

- The pilot owner's published video played in signed-out Chrome from a page served on a separate origin.
- A fresh developer key uploaded and published test asset `1760ce0f-98c8-497b-aab9-7cf2e77066dd`. The temporary HTTPS receiver refused unsigned requests and verified the HMAC on `asset.ready` event `4fe990a5-60d6-4276-ada1-0dcb980031eb` for that asset. The smoke run deleted the asset and both temporary keys were revoked.
- Staging media Worker version `0866a9b9-38bb-45d0-8230-82be6be70662` uses the named tunnel on `hlx-origin-staging.livesnapsnow.com`. Both Linux services restarted and the same Worker deployment recovered. With the Quick Tunnel stopped, a new upload processed, its public HLS manifest served, and the previous published video's playback still resolved.

### First beta release

- The staging rehearsal verified browser invite redemption with a verified Firebase account, quota enforcement on originals and renditions, terminal webhook alerts, R2 cleanup, and HLS playback after an upload with a developer key. The stalled-encode scan ran on staging, and automated tests covered detection and recovery.
- **HLX Beta 01** is the dedicated staging project for the first tester. The pilot owner can provision access using the [pilot quickstart](pilot-quickstart.md#first-beta-project).

### Beta 2 staging verification

On December 12, 2026, the candidate built from `6a488b1` plus the uncommitted Beta 2 changes passed type checks, the build, 30 Convex tests and 5 media tests. The source fingerprint was `c98aa92f4032d032f33c339cc27c4554075e9050d4e5fd8a15ebf56cdef89873`. Reproduce it from the candidate checkout with `git ls-files -- src media convex infra spike public | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256`.

- Convex staging dev `wooden-sockeye-108` gained `mediaAssets:unpublishAsset` and retained all previous functions. The Linux runner received the three updated media modules after the job queue drained. The [dashboard](https://hlx.phtn458.workers.dev) deployed as `5e95921e-13e7-494c-8c1e-9e7f3739ade1`. The served JavaScript matched the build. The media Worker stayed on `0866a9b9-38bb-45d0-8230-82be6be70662`.
- The public API smoke test used asset `13cd3c8e-6733-4d21-912c-67f73538aeac`. Another project's key could neither publish nor unpublish it. Two consecutive unpublish requests succeeded. Public lookup returned 404 on the first check, the existing private manifest remained readable, and a new private grant succeeded. Republish changed the playback ID and left the previous ID unavailable.
- With 2.5-second polling between checks, the old public segment first returned 404 at 59.765 seconds, both playlists at 59.766 seconds, and the poster at 62.678 seconds from the start of the unpublish request. These are observations with network and polling delay. The configured edge lifetime is 60 seconds.
- Chrome 158.0.8127.108 used a synthetic Firebase account to sign in, reload a project, switch projects, recover an interrupted upload in the same session, preview and publish asset `dc68d8e0-6e88-4776-9f05-69b678578b99`, and copy the snippet. Cancelling unpublish kept the embed available. Confirming it preserved private playback. Signed-out Chrome and native Safari 27.2 played the replacement iframe on an independent origin and showed the old embed as unavailable. Chrome also verified dashboard deletion, loss of public lookup, and sign-out.
- Both temporary key pairs returned 401 after revocation. The API, dashboard, and preliminary Convex test assets each had one encode attempt and completed cleanup. The rehearsal project had no active assets, no R2 objects in either bucket, and zero storage usage. The tunnel returned 204 and the media API rejected an unauthenticated request with 401.

**Rollback** — The previous dashboard version is `bfe451de-f5dd-417f-a21e-b7c3ef393bd0`. Roll back the dashboard first. The runner's prior `api.ts`, `convex-store.ts`, and `store.ts` are under `~/.hlx-beta2.TZiBoT5Z/previous/` on the staging host and match `6a488b1`. Restore them under `~/hlx/media/` with an idle queue and restart `hlx-media.service` if required. The additive Convex change requires no schema rollback. Retired links should remain inactive.

### API key management staging verification

On December 12, 2026, Convex staging dev `wooden-sockeye-108` added the project and revocation index, the optional key name, and the owner-only `projectKeys.list` and `projectKeys.rename` functions. Dashboard version `f1d3774f-b1f6-4708-9d5e-5c599f054763` served the verified build. The runner and media Worker were unchanged.

- Chrome 158.0.8127.108 used a synthetic owner in the rehearsal project to issue and rename a key. Leaving the key screen cleared its token. After rotation and a reload the owner could identify both keys, and each authenticated to the media API.
- Cancelling revocation kept the original usable. Confirming revocation moved it to read-only history. The original returned 401 and the replacement returned 200 on `GET /v1/limits`. The owner revoked the replacement and verified 401 and zero remaining active keys in the fixture.
- Another project's Firebase user could neither read nor rename keys. A developer key could not issue credentials. Local tests covered member denial, metadata-only responses, pagination, and repeat revocation. The build, type checks, 33 Convex tests and 6 media tests passed. Chrome and Playwright WebKit also exercised the local name-save failure case.

### Member management staging verification

On December 12, 2026, Convex staging dev `wooden-sockeye-108` added `projects.listMembers`, `projects.removeProjectMember`, and indexes for project membership and accepted invitations. All 54 previous functions remained available. The served JavaScript for dashboard version `1a77ba14-0a0e-41e4-b66c-619ae5241c82` matched the build. The runner and media Worker were unchanged.

- Chrome 158.0.8127.108 used separate owner and member sessions in the rehearsal project. Only the owner saw **Members**. The list fit a 375-pixel viewport and offered removal only for the member. Direct attempts by the member to list or remove members failed, including an attempt to use the membership ID in another project they owned.
- Cancelling removal kept `GET /v1/limits` at 200. Confirming cleared the member’s open dashboard and a reload showed **Project unavailable**. The same Firebase token returned 403 for limits, asset listing, and new playback requests. Limits for the member’s other project still returned 200.
- Advancing the browser clock seven days cleared the pending invite row and share link. The temporary invitation was revoked on the server. The fixture ended with its original owner and unchanged pre-existing invitation.
- Type checks, build, 36 Convex tests and 7 media tests passed. Tests covered direct owner removal, pagination, duplicate invitations, and stale confirmations after rejoining. A controlled media clock verified that existing private playlist and poster URLs returned 200 immediately before the 35-minute deadline and 403 at expiry.

### Webhook replay staging verification

On December 13, 2026, Convex staging dev `wooden-sockeye-108` retained all 56 prior functions and added owner-only history and replay, an internal operator disconnect mutation and a project index for events. The JavaScript served by dashboard version `2dff205b-78df-4307-a5f5-fbc299e1c198` matched the build. The Linux runner and media Worker stayed unchanged.

- A temporary HTTPS receiver rejected an unsigned request. It processed `asset.ready` event `c3a469f7-0ebb-465a-ac34-f6e31f9f31c6` once and returned HTTP 503 on all six automatic attempts. The observed intervals were 12, 21, 42, 82 and 162 seconds.
- Chrome 158.0.8127.108 showed the six failures and fit the history at 375 pixels wide. **Review delivery** opened the exact event. Cancelling replay left the failure in place. Confirming replay sent a fresh signature over the same event ID and byte-identical body. The receiver verified all seven requests, recorded one side effect and returned HTTP 204 on replay.
- The active alert cleared. **Delivered** persisted after reload and the replay action disappeared. A different project's owner could neither read this history nor retrieve the event through their own project.
- The temporary receiver was disconnected and the video deleted. Storage usage returned to zero. The dashboard retained the event history and showed no configured endpoint. Type checks, build, 39 Convex tests and 8 media tests passed.

### Developer docs staging verification

On December 13, 2026, the [HLX developer docs](https://hlx.phtn458.workers.dev/docs) shipped with dashboard version `630d34e6-048a-4fe4-a925-d0f5c761a2b8`. The deployed entry script and both example downloads matched the checked build. Convex, the media Worker and the Linux runner were unchanged.

- Chrome 158.0.8127.108 visited all 14 articles without signing in. Sidebar and section links, search by HTTP status, keyboard selection, anchor reload, theme persistence, mobile navigation at 375 pixels, pagination, back navigation, missing pages and the dashboard entry point passed. Copied example code matched the downloads.
- The downloaded receiver rejected an unsigned POST with 401. The rehearsal project used a temporary key and HTTPS endpoint. The downloaded uploader sent a 13,222,421-byte MP4 in two parts and published asset `b592d3fe-9878-4e00-b08c-13985f66e558`. SQLite contained one matching `asset.ready` event and HLX recorded HTTP 204. Chrome played the generated iframe on an independent local origin.
- Unpublishing retired the playback lookup with 404. The test video was deleted, the project key revoked and the temporary receiver disconnected. Storage usage returned to zero.
- Type checks, build, 39 Convex tests, 8 media tests and 2 example tests passed. The example tests cover upload credentials, byte ranges, opt-in publication, signature verification and duplicate events.

### Upload expiry staging verification

On December 13, 2026, staging ran dashboard version `1d8b62f1-ed26-4781-861c-2d5e6b0ae0b7` and Convex source tree `11258800ba24`. The media Worker and Linux runner were unchanged. Three disposable uploads reserved 13,222,421 bytes each. A temporary internal function set the stalled session's deadline in the past, shortened the active session's deadline and seeded a deleted asset with eight failed cleanup attempts. The function was removed before the scheduled cleanup ran.

- The active upload sent 8 MiB and renewed its 24-hour window. Convex logged expiry scans at 00:49:30 and 00:54:30 Manila time. The second scan queued the stalled upload for cleanup. Its token returned HTTP 404. Only the active and failed uploads remained open in R2, with 26,444,842 bytes still reserved.
- Chrome 158.0.8127.108 showed the owner the failed asset ID and eight attempts. The alert fit at 375 pixels and persisted after cancellation and reload. Confirming **Retry cleanup** cleared the alert in the open tab. One multipart upload and 13,222,421 reserved bytes remained.
- The active upload finished with HTTP 201 and reached `ready`. Its private HLS master playlist, rendition playlist, first segment and poster returned HTTP 200. Deleting the test video left zero open multipart uploads, active assets, active alerts or bytes in use.
- Type checks, build, 44 Convex tests, 9 media tests and 2 docs tests passed. A controlled clock exercised 73 hours of intermittent progress, full grace periods for existing sessions, repeated failures, expired leases and stale retry requests. A simulated R2 failure verified that cleanup reports failure when multipart abort fails.

### Capacity rehearsal on December 13, 2026

The [two-project staging run](pilot-capacity.md) completed all four uploads and identified two release blockers. A 24-second clip waited 418.167 seconds for the runner. None of 20 measured public playback attempts reached `ended` in Chrome. The earlier playback checks established startup and seeking. Full playback now has a separate check.

The build, type checks, 44 Convex tests, 9 media tests and 2 docs tests passed. The timing sampler tracked the queued job through cleanup. The new Chrome check returned a failing exit code on staging and correctly distinguished a simulated player error from a completed play in local checks.

### Playback reliability staging verification

On December 13, 2026, staging dashboard version `88349701-5c44-4db0-bf98-124e512cedc1` switched public embeds and private previews to the Video.js HLS.js adapter. The adapter loads when the player opens. Convex dev `wooden-sockeye-108` added `mediaAssets:reportEmbedFailure`. The Linux runner, media Worker and encoding settings stayed unchanged.

- **End of stream.** With the same local HLS files, Chrome rejected the previous engine's attempt to set the MediaSource duration below the highest presentation timestamp. It never reached `endOfStream()` and the playhead stopped at 23.986 s. The new adapter completed at 24.067 s. A silent portrait fixture also finished.
- **Segment recovery.** A delayed failure of segment 8 caused the previous engine to stop at 15.309 s. The replacement recovered and finished. A separate single HTTP 503 was retried successfully. Repeated 503s on that segment produced a stall report. These simulations reproduce a possible failure path. The original [capacity test](pilot-capacity.md#playback) did not establish what caused its mid-video error.
- **Live playback.** Chrome 158.0.8127.108 completed all five full plays of the 24-second fixture, one alone and four in two paired rounds. The first pair played while another 13,222,421-byte upload completed. Three plays recorded waiting events and one recorded a failed network request. All reached `ended` at the reported duration with no player errors. Playwright WebKit 27.2 also completed one play. Both the private preview and the public embed passed seeking to 20 seconds, pausing for 16 seconds, resuming, finishing and replaying in Chrome.
- **Reporting.** The project error count stayed at zero during normal playback. Two browser-local 404 responses for the master playlist produced two Convex calls, one logged failure and exactly one additional error in `GET /v1/metrics`. [Reporting limits](p02-foundation.md#playback-errors)
- **Verification.** The build, type checks, 45 Convex tests, 12 media tests and two documentation tests passed. The Chrome probe now checks that the final position is within 100 ms of the reported duration when `ended` fires. Deleting both test assets retired the public lookup with HTTP 404 and left the project with zero storage usage, no R2 objects and no open multipart uploads.

## Queue verification on the local runner

On December 13, 2026, the [local two-project rehearsal](pilot-capacity.md#local-runner-rehearsal) verified overlapping encodes, independent cleanup, Chrome playback and quota release. The [queue tests](../media/queue.test.ts) cover concurrency limits, shutdown, failed jobs, pagination, lost leases and uncertain writes.

## Queue verification on staging

On December 13, 2026, Linux runner revision `3b04a10` passed the [two-project workload](pilot-capacity.md#staging-runner-verification). The second project's short video was ready in 11.984 seconds while the first project's long video processed. All five Chrome plays finished. All four videos passed private playback and cross-project checks. Cleanup left no stored objects, open multipart uploads, reservations or active alerts in either project.

The build, type checks, 45 Convex tests, 19 media tests and two documentation tests passed. To roll back this runner change, drain active jobs, restore `media/container.ts` and `media/worker.ts` from `933a038`, restart `hlx-media` and verify HTTP 204 on `/internal/health`. Resume separate scheduling for long uploads if rolled back.

## Local monitoring drill

On December 13, 2026, a disposable anonymous Convex deployment and local S3 emulator exercised the media API on loopback. The staging-only actions remained disabled there. A local test routed the same probe requests to the disposable server. No staging data changed and no mail left the test harness.

- The first playback run exposed a literal `init_%v.mp4` in single-rendition FFmpeg output. A regression test reproduced the failure and passed with `8be17a5`. A newly published fixture then returned HTTP 200 for lookup, master, rendition, initialization file and first segment.
- A separate private 2,055-byte MP4 produced HTTP 201 for creation and transfer, reached ready, returned 204 on deletion and 404 on the subsequent lookup. After the cleanup worker ran, project storage usage was zero.
- [Convex tests](../convex/mediaUptime.test.ts) simulated a stale backup, truncated segment and unresolved cleanup failure together. Each check notified once. After recovery, a new stale backup notified again. A simulated two-minute timeout retired its upload, suppressed a second creation that hour and recovered the next hour.
- [Worker tests](../scripts/monitoring.test.ts) covered the freshness boundary, metadata errors, relay authorization, credential isolation and fixed email content. Both staging Worker dry runs passed.

## Staging monitoring drill

On December 13, 2026, staging Convex dev `wooden-sockeye-108` and the two monitoring Workers received revision `627642c`. The Linux runner received the encoder fix from `8be17a5` after the queue drained. All times below are in Manila.

| Staging Worker | Active version | Previous version |
| --- | --- | --- |
| `hlx-staging-convex-backup` | `586c6482-1c65-440b-a8bc-c3aa046b422e` | `0a3ec099-1c88-47af-a5e1-4d7dc94800b9` |
| `hlx-uptime-notify-staging` | `47038d35-9331-4db0-8b4d-b18549879348` | `f4f6b391-3ec8-42e5-8bed-f3cc7cf27547` |

- The tunnel returned HTTP 204. The public limits endpoint returned the expected missing-bearer 401. The backup status endpoint returned 401 without a credential and 204 through the authenticated private service binding. No cleanup alert was open.
- **HLX Staging Playback** and **HLX Staging Monitor** each had only the existing HLX Pilot owner and no webhook. The publishing key was revoked immediately after publishing the synthetic clip. Chrome 158 reached the end at 2.25 seconds with six HTTP 200 responses, no waits after startup and no request or page errors.
- For the [alert drill](pilot-quickstart.md#respond-and-rehearse), only the monitor's configured playback ID changed. The real embed stayed published. Two on-demand checks at 20:29:11.575 and 20:29:17.645 failed playback, passed backup and cleanup, and recorded the same relay receipt. The **staging operator** confirmed exactly one email in the verified inbox.
- Restoring the published ID cleared the outage and re-armed notifications at 20:29:25.444. The on-demand drill took **13.869 seconds** from the first failed observation to the first healthy one. The next scheduled check at 20:31:10 passed playback, backup and cleanup.
- At 20:37:22 the hourly cron started a private 2,055-byte upload. The stored upload completion and ready timestamps were **3.531 seconds** apart. Deletion returned 204 and the asset lookup returned 404. Cleanup finished **2.114 seconds** after deletion. Encoding and cleanup each took one attempt.
- The monitor project used one session and had an empty library, zero reserved bytes and zero bytes of storage usage afterward. Direct checks of its prefixes in both R2 buckets found zero objects and zero open multipart uploads. All five [monitoring status rows](pilot-quickstart.md#check-the-latest-results) were healthy. The public playback fixture stays published in its separate project.

The build, type checks, 50 Convex tests, 31 media tests and three documentation tests passed. The build retained the existing Rspack deprecation warning.

To pause the new checks, disable `HLX_STAGING_MONITORING_ENABLED` on staging and follow the [rollback procedure](pilot-quickstart.md#respond-and-rehearse). If both Workers need reverting, roll back the relay first. Keep the expanded Convex schema while the new monitoring rows exist.

## Release checklist

- [x] From the Wrangler-deployed dashboard, a Firebase user can sign in, see their Convex projects, and reload a protected deep link. A token expired during use is refreshed, and signing out clears the protected view. Another project’s data is inaccessible in Convex and through the media API.
- [x] A fresh project completes the quickstart and plays a published embed on an external page in Safari and Chrome. The player starts, seeks, and switches renditions.
- [x] An interrupted upload recovers, repeated finalization does not duplicate work, and a terminated worker recovers with one published output set.
- [x] The receiver verifies `asset.ready` and `asset.failed`, and deduplicates a retried delivery by event ID.
- [x] The owning project can preview a private asset. Another project cannot access its API record or obtain playback access. Unsigned and expired requests fail for cached private playlists and media files.
- [x] Deleting a published asset removes it from the library and disables its old delivery URLs within the documented window.
- [x] The operator can see time from upload completion to playback readiness, playback errors, and delivery volume by project for the staging run.
