# HLX build plan

HLX is a developer-first video hosting API. A customer uploads a video, receives an `asset.ready` webhook, and embeds an adaptive player in their app. The invite-only pilot focuses on video on demand. HLX uses Mux’s open-source browser tools and runs its own upload, processing, and delivery pipeline.

## Pilot scope

- Project-scoped API keys and a dashboard for uploading, listing, previewing, publishing, and deleting assets.
- Direct, resumable uploads with progress and retry feedback. The initial input profile is MP4 with H.264 video and optional AAC audio, up to 2 GB and 30 minutes. Output is capped at 1080p and preserves the source aspect ratio.
- Adaptive HLS and a poster image. Assets start private. Project members can preview them in the dashboard, then publish them for playback in a public iframe.
- Signed `asset.ready` and `asset.failed` webhooks, plus an API endpoint to check asset status.
- One processing region. Track time from upload completion to playback readiness, playback failures, and delivery GB by project.

Later phases can add live streaming, DRM, private third-party embeds, and billing once pilot usage informs their priority.

## Stack

| Layer | Pilot choice |
| --- | --- |
| Dashboard | Keep the [Beast, Octane, and Rsbuild starter](../README.md). Use HTML custom elements for the player. |
| Browser uploads | Use Mux’s `@mux/upchunk` with a Google Cloud Storage resumable session issued by the API. The browser sends bytes directly to storage. [UpChunk](https://github.com/muxinc/upchunk) · [Cloud Storage resumable uploads](https://docs.cloud.google.com/storage/docs/performing-resumable-uploads) |
| Playback | Bundle Video.js v10’s HTML components and point them at HLX HLS URLs. Mux recommends Video.js for new web projects and has moved Mux Player for Web into maintenance mode. [Video.js self-hosting](https://videojs.org/docs/framework/html/guides/self-hosting) · [Mux announcement](https://www.mux.com/blog/video-js-v10-is-ready-for-your-mux-videos) |
| API and state | TypeScript API, Postgres, and one durable job queue. Assign separate IDs to uploads, assets, and playback resources. |
| Processing | Run FFmpeg in a container worker. Probe the source, generate an H.264/AAC rendition ladder as applicable, align segment boundaries across variants, and generate a poster. Use the renditions the source supports without upscaling. [FFmpeg HLS packaging](https://ffmpeg.org/ffmpeg-formats.html#hls-2) |
| Delivery | Keep originals private. Use Cloud CDN for published HLS and short-lived, asset-scoped signed access for first-party private playback. Verify access to the master playlist, variant playlists, segments, and poster. [Cloud CDN signed cookies](https://docs.cloud.google.com/cdn/docs/using-signed-cookies) |

## Asset flow

1. A project member or API client creates an upload. HLX records the upload and asset, then issues a storage session for the assigned object key.
2. UpChunk transfers the video. A storage finalization event confirms the source object, and HLX queues processing once for that object generation.
3. The worker validates the source and writes outputs under an attempt-specific prefix. HLX publishes the output pointer when the full output set is available.
4. The asset moves through `awaiting_upload → queued → processing → ready`, with invalid or exhausted work ending in `failed`. Readiness and public visibility are separate. A project member or API client can publish a ready asset to enable its public embed.
5. HLX records the webhook event with the status transition and delivers it asynchronously. Retries carry the same event ID so receivers can deduplicate.

## Build order

1. **Prove the full path in staging.** Upload a file from the existing frontend with UpChunk, interrupt and recover the upload, produce a two-rendition HLS stream and poster, and play the stream in Safari and Chrome.
2. **Build the asset API and worker.** Implement project ownership, upload sessions, status and deletion, retryable processing, and signed lifecycle webhooks. Commit the asset output pointer only after processing succeeds.
3. **Ship the dashboard and delivery.** Wire the asset library, upload progress, failure details, authenticated preview, publish action, and public iframe. Verify private-media authorization through the CDN.
4. **Run the pilot.** Follow the developer quickstart against staging with two projects. Collect evidence for the browser, retry, access, and deletion scenarios before inviting customers. [Pilot tasks and acceptance](pilot-acceptance.md)
