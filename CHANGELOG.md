# Changelog

All notable changes to `hlx` will be recorded here.

## [Unreleased]

- Add Open Graph and X previews with branded images and metadata in the initial HTML.
- Use TanStack Router for homepage navigation. Get started opens Google sign-in for guests and the dashboard for signed-in users.
- Add a public HLX homepage with a looping astronaut video, a music fade at the midpoint, API examples and developer guides. Move the video library to `/dashboard`.
- Add TLS-only RTMPS publishing for project channels, an OBS server address in the dashboard and an encrypted publishing rehearsal with revocation checks.
- Let project owners create live channels and issue, rotate or revoke stream keys. Disconnect retired publishers while keeping the viewer link stable.
- Add a local live channel with RTMP publishing, a rotating stream key, HLS playback, automatic viewer reconnection and a two-viewer Chrome rehearsal.
- Require matching media origins on staging and production API and playback routes. Check both directions before connecting the production tunnel.
- Pin the verified production R2 media access ID fingerprint, reject it in staging and add a repeatable storage permission check.
- Configure the production Firebase dashboard app and Google sign-in. Pin the web key fingerprint and reserve the project for production.
- Reserve three private production R2 buckets and prevent both media runners from using the backup bucket.
- Restrict production dashboard builds to the eight approved public settings and ignore unrelated environment files.
- Add separate production runner and tunnel service definitions, a production environment template and Linux verification in CI.
- Enable staging checks for published HLS, private upload readiness, stale Convex snapshots and unresolved cleanup failures. Verify alert delivery, recovery and storage release on staging.
- Fix single-rendition HLS playback for new encodes by naming the initialization file `init_0.mp4` explicitly.
- Add `bun run pilot:recovery` to rehearse encrypted snapshot recovery, original media restoration, HLS regeneration, access checks, webhook deduplication and dashboard rollback on loopback.
- Separate production dashboard builds and media routing from staging. Check deployment settings before startup, restrict R2 bucket access and require an explicit media origin in the downloadable uploader.
- Run up to two video encodes alongside one cleanup job. Limit each job to eight concurrent HLS writes or deletes and wait for outstanding requests before settling quota.
- Fix Chrome playback stopping just before the end of a video. Load the Video.js HLS.js adapter when opening a preview or embed. Count public playback failures and prolonged stalls in project metrics.
- Add staging checks for upload queue time, readiness, cleanup delay and Chrome playback completion. Record the two-project capacity results and invitation criteria.
- Expire unfinished uploads after 24 hours of inactivity. Keep storage reserved until cleanup succeeds and let owners retry failed cleanup from Alerts.
- Publish the HLX developer guide at `/docs` with searchable API and playback references, downloadable Bun examples for uploads and signed webhooks, and example tests in CI.
- Let owners inspect webhook delivery attempts and replay failed events from the dashboard. A successful replay clears the alert and preserves the original event ID and payload.
- Let project owners review and remove members. Close the removed member’s open project and clear expired invite links from the dashboard.
- Let owners name, rotate, and revoke project API keys from the dashboard. Show active keys and revocation history without revealing saved credentials.
- Let project members and API clients unpublish ready videos while retaining private preview. Publishing again creates a new embed URL and leaves the old link inactive.
- Check the build and backend tests on pull requests. Extend the two-project smoke test to verify private preview and expiry of retired public playback URLs.
- Redesign the HLX dashboard with responsive navigation, light and dark themes, video status counts, usage meters, and search by ID or status on the current page.
- Add dedicated project alert, invite, and API key screens for owners. Keep local upload previews available until the tab reloads.

## [0.1.0-beta.1] - 2026-12-12

- Ship the invite-only staging pilot for video on demand. UpChunk handles resumable MP4 uploads, FFmpeg generates HLS, and Video.js plays private previews and public embeds.
- Run media processing on Linux behind a named Cloudflare Tunnel. Store originals and renditions in private R2 buckets and use Convex for project and media state.
- Add seven-day Firebase project invites, project-scoped developer API keys, signed webhooks with retries, and per-project delivery metrics.
- Show owners stalled encodes and terminal webhook failures. Enforce per-project upload and storage limits for dashboard and API uploads.
