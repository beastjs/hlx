# HLX build plan

HLX is a developer-first video hosting API. A customer uploads a video, receives an `asset.ready` webhook, and embeds an adaptive player in their app. The invite-only pilot focuses on video on demand. HLX uses Mux’s open-source browser tools and runs its own upload, processing, and delivery pipeline.

**December 13, 2026** · All eight pilot tasks passed. [Reversible publishing](pilot-acceptance.md#beta-2-staging-verification), [API key management](pilot-acceptance.md#api-key-management-staging-verification), [member management](pilot-acceptance.md#member-management-staging-verification), and [webhook recovery](pilot-acceptance.md#webhook-replay-staging-verification) passed staging verification. The [developer docs](https://hlx.phtn458.workers.dev/docs) passed [end-to-end verification](pilot-acceptance.md#developer-docs-staging-verification). [Upload expiry and cleanup retries](pilot-acceptance.md#upload-expiry-staging-verification) passed the first production rehearsal on staging.

**Staging capacity verified.** The [playback fix](pilot-acceptance.md#playback-reliability-staging-verification) and [updated Linux runner](pilot-capacity.md#staging-runner-verification) passed the two-project rehearsal. A short video waited 1.687 seconds while another project processed a 29-minute video. [Production isolation safeguards](production-isolation.md) passed local checks with synthetic settings. Two [local recovery drills](pilot-recovery.md#local-media-restore-and-dashboard-rollback) restored an original, regenerated HLS and verified dashboard rollback. [Staging monitoring](pilot-acceptance.md#staging-monitoring-drill) is active. The operator confirmed one playback alert, and the first scheduled private upload reached ready in 3.531 seconds. The [production service files](production-isolation.md#production-runner-and-tunnel) passed isolated Linux checks. The [default production Convex deployment](production-isolation.md#convex-deployment-selection) is `wry-hamster-217`. The [production Firebase app](production-isolation.md#production-firebase-verification) and [three private R2 buckets](production-isolation.md#production-r2-verification) are provisioned. The dedicated production media key passed live R2 checks and both Worker dry runs passed. The [production secrets](production-isolation.md#production-secrets) passed preflight and Convex readback. The production backend is deployed and its media authorization checks passed. The [private Linux runner](production-isolation.md#private-runner-verification) passed live checks. The [two-way origin checks](production-isolation.md#two-way-origin-verification) passed. The [production tunnel](production-isolation.md#production-cloudflare-tunnel) has four active connections. Next, configure production DNS and the media Worker for rehearsal. Verify production isolation, recovery and independent alerts before inviting a team. [V1 release plan](v1-release-plan.md)

## Pilot scope

- Firebase sign-in for the dashboard, project membership in Convex, and project-scoped API keys for developer integrations.
- A dashboard for uploading, listing, previewing, publishing, and deleting assets.
- Resumable uploads with progress and retry feedback. The initial input profile is MP4 with H.264 video and optional AAC audio, up to 2 GB and 30 minutes. Output is capped at 1080p and preserves the source aspect ratio.
- Adaptive HLS and a poster image. Assets start private. Project members can preview them in the dashboard, then publish them for playback in a public iframe.
- Signed `asset.ready` and `asset.failed` webhooks, plus an API endpoint to check asset status.
- One processing region. Track time from upload completion to playback readiness, playback failures, and delivery GB by project.

[Live streaming](live-streaming.md) has a separate local prototype and hosted service roadmap. DRM, private third-party embeds and billing remain future work.

## Architecture

The dashboard, public embed, and upload-to-playback flow have passed live staging checks. The staging media Worker forwards requests through a named Cloudflare Tunnel to the Linux runner.

```mermaid
flowchart LR
    dashboard["Dashboard browser<br/>Beast, Octane, UpChunk"]
    viewer["Public iframe<br/>Video.js and HLS"]
    developer["Developer API client"]
    firebase["Firebase Auth"]
    convex["Convex<br/>Projects, media records, jobs and webhooks"]
    customer["Customer webhook endpoint"]

    subgraph cloudflare["Cloudflare"]
        frontend["Dashboard Worker<br/>Static assets via Wrangler"]
        edge["Media Worker<br/>API forwarding and public HLS cache"]
        tunnel["Cloudflare Tunnel"]
        r2["Private R2 buckets<br/>Originals, HLS and posters"]
    end

    subgraph linux["Linux media runner"]
        api["Bun media API"]
        encoder["FFmpeg worker"]
        webhook["Webhook dispatcher"]
    end

    dashboard -->|Sign in| firebase
    dashboard -->|Project queries with Firebase ID token| convex
    dashboard -->|Load app| frontend
    dashboard -->|API requests and resumable chunks| edge
    viewer -->|Load embed| frontend
    viewer -->|Request HLS| edge
    developer -->|Project API key| edge
    edge -->|HTTPS upstream| tunnel
    tunnel -->|Loopback port 3050| api
    api -->|Asset and upload state| convex
    api -->|Multipart uploads and playback reads| r2
    encoder <-->|Leased jobs and results| convex
    encoder <-->|Read originals and write renditions| r2
    webhook <-->|Events and delivery attempts| convex
    webhook -->|Signed events| customer
```

[Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) · [R2 multipart uploads](https://developers.cloudflare.com/r2/objects/upload-objects/)

## Stack

| Layer | Pilot choice |
| --- | --- |
| Dashboard | Keep the [Beast, Octane, and Rsbuild starter](../README.md). Deploy `dist/` as Cloudflare Workers Static Assets with Wrangler and enable SPA routing for dashboard deep links. [Cloudflare SPA deployment](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/) |
| Authentication | Firebase Auth issues user ID tokens. The media API validates them for dashboard requests. Project-scoped API keys authenticate developer integrations. [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens) |
| Data | Convex owns profiles, projects, memberships, preferences, API keys, assets, upload receipts, processing jobs, and webhook state. Its custom JWT provider validates Firebase ID tokens. [Convex JavaScript clients](https://docs.convex.dev/client/javascript/overview) · [Custom JWT provider](https://docs.convex.dev/auth/advanced/custom-jwt) |
| Browser uploads | Mux’s `@mux/upchunk` sends 8 MiB chunks to the media API. The API records each accepted part in Convex and completes the corresponding R2 multipart upload. [UpChunk](https://github.com/muxinc/upchunk) · [R2 multipart uploads](https://developers.cloudflare.com/r2/objects/upload-objects/) |
| Playback | Bundle Video.js v10’s HTML components and point them at HLX HLS URLs. Mux recommends Video.js for new web projects and has moved Mux Player for Web into maintenance mode. [Video.js self-hosting](https://videojs.org/docs/framework/html/guides/self-hosting) · [Mux announcement](https://www.mux.com/blog/video-js-v10-is-ready-for-your-mux-videos) |
| Media API and processing | Bun serves the API on Linux and runs native FFmpeg on leased jobs. The media Worker forwards requests through Cloudflare Tunnel. FFmpeg generates aligned HLS renditions and a poster, preserving the source aspect ratio. [FFmpeg HLS packaging](https://ffmpeg.org/ffmpeg-formats.html#hls-2) |
| Delivery | R2 buckets hold originals and HLS privately. The media API checks an asset-scoped signed path for private playback. Published HLS can be cached at the edge. |

## Identity and deployment

1. The dashboard signs users in with Firebase and supplies refreshed ID tokens to the Convex client and the media API. Configure Convex’s custom JWT provider with RS256, the Firebase project ID as the audience, `https://securetoken.google.com/<firebase-project-id>` as the issuer, and Google’s Firebase signing keys as the JWKS. Key profile lookups by the verified issuer and subject. [Convex custom JWT provider](https://docs.convex.dev/auth/advanced/custom-jwt) · [Firebase ID token claims](https://firebase.google.com/docs/auth/admin/verify-id-tokens) · [Firebase JWKS](https://www.googleapis.com/service_accounts/v1/jwk/securetoken%40system.gserviceaccount.com)
2. Convex checks membership before serving project data. For a dashboard API request, the media API validates the Firebase token, then checks the caller’s current membership in Convex using that identity. It scopes the media operation to the authorized project. Each developer API key identifies its own project.
3. The Cloudflare build uses the Firebase public web configuration, the Convex deployment URL, and the media API origin for its environment. Keep the Convex service token, R2 credentials, and playback signing secret on Linux. The media Worker forwards browser API and media requests through the tunnel.

## Asset flow

1. A project member or API client creates an upload. HLX records the upload and asset, then issues a storage session for the assigned object key.
2. UpChunk transfers the video in chunks. HLX verifies the completed R2 object and records its ETag with one processing job in Convex.
3. The worker validates the source and writes outputs under an attempt-specific prefix. HLX publishes the output pointer when the full output set is available.
4. The asset moves through `awaiting_upload → queued → processing → ready`, with invalid or exhausted work ending in `failed`. Readiness and public visibility are separate. A project member or API client can publish a ready asset, unpublish it while keeping private preview, and republish with a new embed URL.
5. HLX records the webhook event with the status transition and delivers it asynchronously. Retries carry the same event ID so receivers can deduplicate.

## Build order

1. **Prove the full path in staging.** Upload a file from the existing frontend with UpChunk, interrupt and recover the upload, produce a two-rendition HLS stream and poster, and play the stream in Safari and Chrome.
2. **Build identity, project access, and the media API.** Wire Firebase token verification and Convex membership checks. Then implement upload sessions, asset status and deletion, retryable processing, and signed lifecycle webhooks. Commit the asset output pointer only after processing succeeds.
3. **Ship the dashboard and delivery.** Wire sign-in, the asset library, upload progress, private preview, publication, and the public iframe. Deploy the dashboard to Cloudflare with Wrangler and verify private-media authorization through the CDN.
4. **Run the pilot.** Follow the developer quickstart against the deployed staging app with two projects. Collect evidence for sign-in, cross-project isolation, browser playback, retries, and deletion before inviting customers. [Pilot tasks and acceptance](pilot-acceptance.md)
