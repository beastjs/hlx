# P01 upload-to-playback spike

This runbook covers the original local media spike. Current pilot setup uses Convex and R2. [Pilot quickstart](pilot-quickstart.md)

The Beast frontend uploads an MP4 directly to a Cloud Storage resumable session using UpChunk. After the browser finishes, the API verifies the stored object size and starts FFmpeg. The page polls for readiness and plays the master HLS playlist with Video.js v10. The spike packages HLS segments as fragmented MP4 for the Video.js SPF playback component. [Video.js HLS component](https://videojs.org/docs/framework/html/reference/components/hls-video)

The API binds to loopback and keeps asset state in memory. Restarting it discards the asset records. It uses a local temporary directory for transcoded media and a `spike/` prefix in the selected bucket for original uploads. Keep the API local and use a dedicated test bucket with an expiration policy for that prefix.

## Run with the storage emulator

Install Bun, FFmpeg with `libx264`, and [fake-gcs-server](https://github.com/fsouza/fake-gcs-server). Start the emulator in one terminal.

```sh
fake-gcs-server -scheme http -host 127.0.0.1 -port 4443 \
  -external-url http://127.0.0.1:4443 -backend memory \
  -cors-headers Content-Range,Content-Type -log-level warn
```

Create a bucket in the emulator and start the API in a second terminal.

```sh
curl --fail --silent --show-error -X POST \
  -H 'Content-Type: application/json' -d '{"name":"hlx-spike"}' \
  'http://127.0.0.1:4443/storage/v1/b?project=hlx-spike' -o /dev/null

STORAGE_EMULATOR_HOST=http://127.0.0.1:4443 HLX_GCS_BUCKET=hlx-spike bun run spike:server
```

In a third terminal, run `bun run dev` and open `http://127.0.0.1:3000`. For staging verification, point the same API at a dedicated GCS bucket using Application Default Credentials and `HLX_GCS_BUCKET`, with `STORAGE_EMULATOR_HOST` unset. The browser's resumable uploads then go to that bucket. [Cloud Storage resumable uploads](https://docs.cloud.google.com/storage/docs/resumable-uploads)

## Verify the spike

Generate a 720p fixture large enough to exercise several 8 MiB chunks.

```sh
ffmpeg -hide_banner -loglevel error \
  -f lavfi -i 'testsrc2=size=1280x720:rate=30' -f lavfi -i 'sine=frequency=440' \
  -t 24 -c:v libx264 -preset ultrafast -crf 8 -pix_fmt yuv420p -c:a aac /tmp/hlx-p01.mp4
```

1. Upload the fixture. Interrupt one chunk using browser request interception or disconnect and reconnect briefly. Check that the browser retries with the same upload session and completes without creating another asset.
2. Play the video in Chrome and Safari. Seek, change quality through the player settings, and confirm requests for both variants in the network inspector. The master playlist should list 360p and 720p, and the poster should load.
3. Upload a corrupt MP4 and confirm the page shows a processing error. Run `bun run check` to verify type checking and the production frontend build.

Keep upload session URLs out of test reports. The final [pilot acceptance checklist](pilot-acceptance.md) records which checks still require staging evidence.

## Local verification

- Chrome 158 retried a connection reset on the second chunk using the original emulator session and completed the upload.
- Chrome 158 and Playwright WebKit 27.2 played and sought the result. Both requested the 360p and 720p variants after quality selection, and the poster loaded.
- A corrupt MP4 showed a readable failure in the dashboard. `bun run check` passed.

Staging sign-off requires a dedicated GCS bucket and a run in the Safari app. Safari WebDriver on the development host requires the Allow Remote Automation setting.

## Spike API

| Request | Behavior |
| --- | --- |
| `POST /api/spike/uploads` | Takes `{ size }` in bytes. Returns `201` with `{ assetId, uploadUrl }`. |
| `POST /api/spike/assets/{id}/complete` | Starts processing once the uploaded object exists. Repeating a completion request during processing or after readiness returns the current state. |
| `GET /api/spike/assets/{id}` | Returns `{ id, state }`, with `manifestUrl` and `posterUrl` when ready or `error` on failure. |

## Pilot contracts for implementation

| Contract | Pilot behavior |
| --- | --- |
| Upload creation | `POST /v1/uploads` takes `{ sizeBytes }` and returns `{ uploadId, assetId, uploadUrl }`. Each new asset starts private. Authenticate dashboard requests with Firebase ID tokens and check project membership in Convex. Developer requests use project-scoped API keys. |
| Asset management | `GET /v1/assets`, `GET /v1/assets/{assetId}`, `POST /v1/assets/{assetId}/publish`, and `DELETE /v1/assets/{assetId}` act within the caller’s project. Publish returns the asset’s public playback ID and embed URL once it is ready. |
| Lifecycle | `awaiting_upload → queued → processing → ready`. Invalid input and exhausted processing attempts move to `failed`. Track public visibility and deletion separately from processing state. |
| Job handoff | A finalized source object creates a durable job with `{ assetId, bucket, objectKey, generation }`. Use the object key and generation for deduplication. Queue creation and the transition to `queued` commit together. |
| Storage | Originals live under `projects/{projectId}/uploads/{uploadId}/`. Each processing attempt writes `master.m3u8`, variant playlists, segments, and `poster.jpg` under `projects/{projectId}/assets/{assetId}/attempts/{attemptId}/`. A ready asset points at one completed attempt. |
| Events | `asset.ready` and `asset.failed` use `{ id, type, createdAt, data: { assetId, status } }`. Keep the event ID and body stable across delivery attempts. Sign each delivery using HMAC-SHA256 over the delivery timestamp and exact request body, with a documented verification procedure. |

The pilot replaces the spike’s browser completion request with storage finalization events. It moves job and asset state to Postgres, uses Convex for user and project data, and serves ready outputs through the CDN. The pilot dashboard deploys to Cloudflare with Wrangler. [Pilot architecture](build-plan.md)
