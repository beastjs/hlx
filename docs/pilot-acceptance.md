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

- [ ] Run a thin upload-to-playback flow using the Beast frontend, UpChunk, a real resumable storage session, FFmpeg, and Video.js v10. Interrupt an upload mid-chunk and check that it recovers with the same session.
- [ ] Generate a poster and at least two renditions from a source that supports them. Play and seek in Safari and Chrome, and confirm a quality switch by observing requests for both renditions.
- [ ] Record the upload and asset API shapes, state transitions, queue payload, output layout, and webhook event envelope for implementation agents. Record the upload limits and accepted inputs with the contracts.

**Pass when** the staging flow has reproducible steps and evidence of upload recovery, browser playback, and rendition switching.

## P02 — Firebase identity, Convex project access, and media API foundation

See the [P02 setup and API reference](p02-foundation.md) for configuration and local verification.

- [ ] Configure Convex to verify ID tokens from the environment’s Firebase project. Add profiles, projects, memberships, and preferences. Derive the caller’s identity from the verified token and check current membership for project reads and writes.
- [ ] Accept Firebase ID tokens from dashboard clients and check project membership in Convex. Keep project-scoped keys for developer integrations. Store media records, processing jobs, and events in Convex.
- [ ] Implement authenticated asset list, detail, publish, and delete requests. Allow publication only for ready assets. Make delete mark the asset unavailable and hand off media cleanup to P05.
- [ ] Scope lookups and mutations to the caller’s project. Return stable asset IDs and status to API clients and the dashboard.

**Pass when** two signed-in users can access their own projects in Convex and their own assets through the media API. A caller from the other project is denied through both data paths. A token from a different Firebase project is rejected, and a developer API key cannot read, publish, or delete another project’s asset.

## P03 — Resumable upload and job enqueue

- [ ] Add an authenticated upload endpoint that returns the upload ID, asset ID, session URL, and upload token. Transfer UpChunk requests through the Linux runner to R2 and show progress, recovery, and errors on the dashboard.
- [ ] Validate the finalized R2 object’s ETag and size before enqueueing. Keep upload tokens out of logs and commit part receipts and finalization idempotently.
- [ ] Persist the upload completion time and transition to `queued` with the job record so a retry can recover a failed handoff.

**Pass when** a paused or briefly disconnected browser upload completes in the same session, repeating an accepted part or finalization produces one processing job, and an oversized input does not reach FFmpeg.

## P04 — Transcoding worker

- [ ] Probe inputs and enforce the pilot duration and format limits. Produce aligned HLS renditions and a poster, preserving aspect ratio and skipping upscales. Cover a landscape input, a portrait input, and a clip with no audio.
- [ ] Publish the output pointer after all referenced files exist. Record status, readiness time, and lifecycle events durably. Retry transient failures with bounded attempts and record a clear reason for terminal failures.
- [ ] Handle duplicate job execution and worker restart. Reclaim unfinished work and clean up outputs from abandoned attempts.

**Pass when** supported sources reach `ready`, corrupt and over-duration inputs reach `failed` with a reason, and each recovery scenario produces one playable output set and one logical `asset.ready` event. Exercise both a transient transcode failure and a worker restart.

## P05 — Private playback, public embeds, and deletion

- [ ] Serve ready assets through the media Worker. Issue short-lived signed paths to authorized members and scope them to the asset’s master and variant playlists, segments, and poster.
- [ ] Expose an iframe player for published assets that works on a separate site. Confirm the private storage origin cannot be accessed directly by viewers.
- [ ] On deletion, stop issuing playback access and handle CDN invalidation or expiry. Document and verify separate deadlines for disabling existing playback URLs and removing stored outputs and source media.
- [ ] Record player errors and attribute CDN delivery bytes to the owning project. Make both metrics visible to the pilot operator.

**Pass when** a published embed plays on a separate origin, and requests without a valid grant scoped to the asset are denied for every private media resource even after the CDN cache is warm. Old delivery URLs stop serving within the documented deletion window.

## P06 — Webhook delivery

- [ ] Give the pilot operator a way to configure one HTTPS webhook endpoint and signing secret per project. Deliver signed `asset.ready` and `asset.failed` events with an event ID, asset ID, event timestamp, and asset status. Document how consumers verify signatures and deduplicate events.
- [ ] Retry transient delivery failures with backoff. Keep the event ID and payload stable across retries and expose delivery attempts to the pilot operator.

**Pass when** a test receiver verifies both event types, returns a temporary error for one delivery, then receives and handles the retry as the same event.

## P07 — Dashboard and Cloudflare deployment

- [ ] Wire Firebase sign-in and sign-out into Beast and Octane. Use the Convex JavaScript client for the signed-in user’s profile and projects. Refresh ID tokens when needed and clear private state on sign-out.
- [ ] Build project navigation, asset list, upload progress, and asset detail. Pass Firebase ID tokens to the media API for authenticated actions.
- [ ] Show current processing state, a failure reason when applicable, a private preview for ready assets, and a copyable iframe snippet after publication. Connect publish and delete actions to the API.
- [ ] Configure Wrangler to serve the Rsbuild `dist/` directory as Workers Static Assets with SPA routing. Deploy the staging build with the matching Firebase web config, Convex URL, and media API origin. Verify API CORS and the Firebase authorized domain settings for the selected sign-in method.

**Pass when** a project member can sign in on the deployed dashboard, refresh a project deep link, upload, inspect progress, preview, publish, copy the embed, and delete. An invalid input shows a failure reason. Signing out clears the private project view and access to its actions.

## P08 — Quickstart and integrated release checks

- [x] Write a copyable quickstart covering dashboard sign-in, API credentials, the Linux service, webhook setup, upload, publication, and embedding. [Pilot quickstart](pilot-quickstart.md)
- [ ] Run the quickstart on the Cloudflare staging app with a fresh project and an independent host page.
- [ ] Run `bun run check` and the backend verification commands added by the implementation agents. Record the build or revision, staging environment, browser versions, asset and event IDs, and observed results without including access tokens or session URLs.
- [ ] Surface time from upload completion to asset readiness using the recorded timestamps. Run the release checklist below and save evidence links where the coordinator can access them.

**Pass when** every release check has a recorded result and the quickstart succeeds end to end.

### Verification on December 11, 2026

- Revision `194fedf` passed `bun run check`, `bun run test:media`, and `bun run test:convex`.
- The `rzsh` Linux runner transcoded a 43 MiB MP4 with FFmpeg 9.0.2. The smoke command ran through a local media Worker with an isolated Convex backend and S3-compatible test storage. It repeated the first multipart chunk, checked project isolation and signed playback, read a published HLS playlist and segment, and confirmed the asset disappeared after deletion. The test asset ID was `f1f20a8e-d93b-4a4c-8390-f0d282b43f50`.
- Staging dashboard version `bdf343a7-973b-44da-a532-a3b4bf65fd1d` served a signed-out project deep link and reload in Chrome 158.0.8127.108 and Playwright WebKit 27.2. Two Firebase test identities each saw one separate project on Convex staging, `wooden-sockeye-108`. Signed-out Convex queries returned no projects. [Staging dashboard](https://hlx.phtn458.workers.dev)
- A temporary Cloudflare Tunnel reached a loopback test endpoint on Linux. The staging originals and rendition buckets exist. Live media verification requires the Linux runner's scoped R2 credentials and the media Worker deployment. Safari app playback and staged webhook delivery still require verification.

## Release checklist

- [ ] From the Wrangler-deployed dashboard, a Firebase user can sign in, see their Convex projects, and reload a protected deep link. A token expired during use is refreshed, and signing out clears the protected view. Another project’s data is inaccessible in Convex and through the media API.
- [ ] A fresh project completes the quickstart and plays a published embed on an external page in Safari and Chrome. The player starts, seeks, and switches renditions.
- [ ] An interrupted upload recovers, repeated finalization does not duplicate work, and a terminated worker recovers with one published output set.
- [ ] The receiver verifies `asset.ready` and `asset.failed`, and deduplicates a retried delivery by event ID.
- [ ] The owning project can preview a private asset. Another project cannot access its API record or obtain playback access. Unsigned and expired requests fail for cached private playlists and media files.
- [ ] Deleting a published asset removes it from the library and disables its old delivery URLs within the documented window.
- [ ] The operator can see time from upload completion to playback readiness, playback errors, and delivery volume by project for the staging run.
