# HLX pilot acceptance

The pilot passes when a developer can follow the quickstart, upload a file, receive a valid `asset.ready` webhook, publish the asset, and play its iframe embed on an external site in Safari and Chrome. The checklist also covers private-media isolation, recovery after failed processing, and deletion. [HLX build plan](build-plan.md)

Assign one agent to each task and one coordinator to integrate the changes. Start with P01. Freeze shared API, event, and storage contracts before splitting implementation work. Agents should return their changes, verification commands and results, and any staging checks that still need to run. The coordinator checks off each task after reviewing its evidence.

| Task | Work | Depends on |
| --- | --- | --- |
| P01 | Staging proof and shared contracts | — |
| P02 | Project and asset API foundation | P01 |
| P03 | Resumable upload and job enqueue | P02 |
| P04 | Transcoding worker | P02 |
| P05 | Private playback, public embeds, and deletion | P02, P04 |
| P06 | Webhook delivery | P02 |
| P07 | Dashboard | P03, P04, P05 |
| P08 | Quickstart and integrated release checks | P03, P04, P05, P06, P07 |

## P01 — Staging proof and shared contracts

The [P01 runbook](p01-spike.md) includes local results and the procedure for staging verification.

- [ ] Run a thin upload-to-playback flow using the Beast frontend, UpChunk, a real resumable storage session, FFmpeg, and Video.js v10. Interrupt an upload mid-chunk and check that it recovers with the same session.
- [ ] Generate a poster and at least two renditions from a source that supports them. Play and seek in Safari and Chrome, and confirm a quality switch by observing requests for both renditions.
- [ ] Record the upload and asset API shapes, state transitions, queue payload, output layout, and webhook event envelope for implementation agents. Record the upload limits and accepted inputs with the contracts.

**Pass when** the staging flow has reproducible steps and evidence of upload recovery, browser playback, and rendition switching.

## P02 — Project and asset API foundation

- [ ] Add persistent projects, project-scoped API keys, uploads, assets, and job and event records. Define the state transitions the upload handler and worker can commit.
- [ ] Implement authenticated asset list, detail, publish, and delete requests. Allow publication only for ready assets. Make delete mark the asset unavailable and hand off media cleanup to P05.
- [ ] Scope lookups and mutations to the caller’s project. Return stable asset IDs and status to API clients and the dashboard.

**Pass when** two staging projects can list and mutate their own test assets, and using one project’s key with the other project’s asset ID cannot read, publish, or delete it.

## P03 — Resumable upload and job enqueue

- [ ] Add an authenticated upload creation endpoint that returns the upload ID, asset ID, and resumable session URL. Provide a browser upload module using UpChunk with progress, interruption recovery, and actionable error states for P07.
- [ ] Validate the finalized object’s identity and size before enqueueing. Keep upload session URLs out of logs and use the object key and generation to deduplicate finalization events.
- [ ] Persist the upload completion time and transition to `queued` with the job record so a retry can recover a failed handoff.

**Pass when** a paused or briefly disconnected browser upload completes in the same session, two deliveries of the finalization event produce one processing job, and an oversized input does not reach the worker.

## P04 — Transcoding worker

- [ ] Probe inputs and enforce the pilot duration and format limits. Produce aligned HLS renditions and a poster, preserving aspect ratio and skipping upscales. Cover a landscape input, a portrait input, and a clip with no audio.
- [ ] Publish the output pointer after all referenced files exist. Record status, readiness time, and lifecycle events durably. Retry transient failures with bounded attempts and record a clear reason for terminal failures.
- [ ] Handle duplicate job execution and worker restart. Reclaim unfinished work and clean up outputs from abandoned attempts.

**Pass when** supported sources reach `ready`, corrupt and over-duration inputs reach `failed` with a reason, and each recovery scenario produces one playable output set and one logical `asset.ready` event. Exercise both a transient transcode failure and a worker restart.

## P05 — Private playback, public embeds, and deletion

- [ ] Serve ready assets through the CDN. Issue short-lived private playback access to authorized project members. Scope access to the asset’s master and variant playlists, segments, and poster.
- [ ] Expose an iframe player for published assets that works on a separate site. Confirm the private storage origin cannot be accessed directly by viewers.
- [ ] On deletion, stop issuing playback access and handle CDN invalidation or expiry. Document and verify separate deadlines for disabling existing playback URLs and removing stored outputs and source media.
- [ ] Record player errors and attribute CDN delivery bytes to the owning project. Make both metrics visible to the pilot operator.

**Pass when** a published embed plays on a separate origin, and requests without a valid grant scoped to the asset are denied for every private media resource even after the CDN cache is warm. Old delivery URLs stop serving within the documented deletion window.

## P06 — Webhook delivery

- [ ] Give the pilot operator a way to configure one HTTPS webhook endpoint and signing secret per project. Deliver signed `asset.ready` and `asset.failed` events with an event ID, asset ID, event timestamp, and asset status. Document how consumers verify signatures and deduplicate events.
- [ ] Retry transient delivery failures with backoff. Keep the event ID and payload stable across retries and expose delivery attempts to the pilot operator.

**Pass when** a test receiver verifies both event types, returns a temporary error for one delivery, then receives and handles the retry as the same event.

## P07 — Dashboard

- [ ] Build project navigation, asset list, upload progress, and asset detail using the existing Beast and Octane stack.
- [ ] Show current processing state, a failure reason when applicable, a private preview for ready assets, and a copyable iframe snippet after publication. Connect publish and delete actions to the API.

**Pass when** a project member can upload, inspect progress, preview, publish, copy the embed, and delete from the dashboard, and can tell what happened when an input fails.

## P08 — Quickstart and integrated release checks

- [ ] Write a copyable quickstart covering API credentials, webhook setup and signature verification, upload creation and transfer, publication, and embedding. Run it with a fresh staging project and an independent host page.
- [ ] Run `bun run check` and the backend verification commands added by the implementation agents. Record the build or revision, staging environment, browser versions, asset and event IDs, and observed results without including access tokens or session URLs.
- [ ] Surface time from upload completion to asset readiness using the recorded timestamps. Run the release checklist below and save evidence links where the coordinator can access them.

**Pass when** every release check has a recorded result and the quickstart succeeds end to end.

## Release checklist

- [ ] A fresh project completes the quickstart and plays a published embed on an external page in Safari and Chrome. The player starts, seeks, and switches renditions.
- [ ] An interrupted upload recovers, repeated finalization does not duplicate work, and a terminated worker recovers with one published output set.
- [ ] The receiver verifies `asset.ready` and `asset.failed`, and deduplicates a retried delivery by event ID.
- [ ] The owning project can preview a private asset. Another project cannot access its API record or obtain playback access. Unsigned and expired requests fail for cached private playlists and media files.
- [ ] Deleting a published asset removes it from the library and disables its old delivery URLs within the documented window.
- [ ] The operator can see time from upload completion to playback readiness, playback errors, and delivery volume by project for the staging run.
