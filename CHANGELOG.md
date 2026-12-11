# Changelog

All notable changes to `hlx` will be recorded here.

## [Unreleased]

## [0.1.0-beta.1] - 2026-12-12

- Ship the invite-only staging pilot for video on demand. UpChunk handles resumable MP4 uploads, FFmpeg generates HLS, and Video.js plays private previews and public embeds.
- Run media processing on Linux behind a named Cloudflare Tunnel. Store originals and renditions in private R2 buckets and use Convex for project and media state.
- Add seven-day Firebase project invites, project-scoped developer API keys, signed webhooks with retries, and per-project delivery metrics.
- Show owners stalled encodes and terminal webhook failures. Enforce per-project upload and storage limits for dashboard and API uploads.
