import upload from '../../../public/examples/hlx-upload.mjs?raw'
import receiver from '../../../public/examples/hlx-receiver.mjs?raw'

export type DocSection = {
  id: string
  title: string
  paragraphs?: string[]
  list?: string[]
  code?: { code: string; filename: string; language: string }
  link?: { label: string; href: string; download?: string }
  table?: { headers: string[]; rows: string[][] }
  note?: { title: string; body: string; tone?: 'warning' }
}
export type DocPage = {
  slug: string
  group: string
  title: string
  description: string
  sections: DocSection[]
}

const configuredOrigin = import.meta.env.PUBLIC_HLX_MEDIA_ORIGIN?.trim()
const origin = configuredOrigin ? new URL(configuredOrigin).origin : 'https://media.invalid'
const shell = (code: string) => ({ language: 'bash', filename: 'Terminal', code })
const json = (data: object) => ({ language: 'json', filename: 'Response', code: JSON.stringify(data, null, 2) })
const link = (slug: string, label: string) => ({ label, href: '/docs/' + slug })
const download = (file: string) => ({ label: 'Download ' + file, href: '/examples/' + file, download: file })
const request = (method: string, path: string) =>
  'curl -i -X ' + method + ' "$HLX_MEDIA_ORIGIN/v1/' + path + '" \\\n  -H "Authorization: Bearer $HLX_API_KEY"'
const asset = '26b37cf4-8402-46c6-8f54-fab34d2677a2'
const event = { id: 'cb619bf2-b0c9-4564-acc5-eaf2d8b2d7d0', type: 'asset.ready', createdAt: '2026-12-13T02:00:00.000Z', data: { assetId: asset, status: 'ready' } }
const checkKey = shell(request('GET', 'limits'))

export const pages: DocPage[] = [
  {
    slug: 'overview', group: 'Get started', title: 'Overview',
    description: 'HLX turns an uploaded MP4 into an adaptive HLS stream, a poster and an embeddable player.',
    sections: [
      { id: 'workflow', title: 'The video lifecycle', table: { headers: ['Stage', 'What your app does'], rows: [
        ['Upload', 'Create a session on your server and transfer the original file in order. Save the returned `assetId`.'],
        ['Process', 'Wait for `asset.ready` or `asset.failed`. Check the asset directly if a webhook is delayed.'],
        ['Preview', 'Request short-lived URLs for a ready video. New assets are private.'],
        ['Publish', 'Store the returned `embedUrl` in your app. Anyone with that URL can watch.'],
        ['Retire', 'Unpublish to keep the original, or delete the asset to reclaim storage.'],
      ] } },
      { id: 'access', title: 'What you need', paragraphs: ['The beta is invite-only. Ask your project owner for an API key. A webhook is optional for the first upload. An operator provisions the HTTPS endpoint and signing secret when your receiver is ready.'], link: link('get-started', 'Start with a test MP4 →') },
      { id: 'identifiers', title: 'Which ID should I store?', paragraphs: ['Use `assetId` as the stable identifier for a video. The `uploadId` belongs to the file transfer. The `playbackId` changes if you unpublish and publish again. Deduplicate webhook deliveries by event `id`, since one event can arrive more than once.'] },
    ],
  },
  {
    slug: 'get-started', group: 'Get started', title: 'Quick start',
    description: 'Use Bun and a project key to upload a short MP4 and play it from another website.',
    sections: [
      { id: 'requirements', title: '1. Prepare a test video', paragraphs: ['Use Bun 1.4 or later, curl and a video you can share publicly. Save it as `clip.mp4` in a new folder. Choose a non-empty MP4 up to 2,000,000,000 bytes and 30 minutes.'], link: { label: 'Install Bun ↗', href: 'https://bun.sh/' } },
      { id: 'key', title: '2. Check your key', paragraphs: ['Ask the owner for an API key for this environment or create one in the dashboard under API keys. Paste this block into Bash or Zsh, then enter the key at the hidden prompt. Use the same terminal for later steps. Expect HTTP 200 and the project limits.'],
        code: shell("{\n  export HLX_MEDIA_ORIGIN=" + origin + "\n  printf 'Project key (hidden) '\n  read -rs HLX_API_KEY\n  export HLX_API_KEY\n  echo\n  " + checkKey.code + '\n}'),
        note: { title: 'Keep the key on your server', body: 'The key can publish and delete videos. Never put it in frontend JavaScript, an iframe, a public repository or a URL.', tone: 'warning' } },
      { id: 'download', title: '3. Download the uploader', paragraphs: ['Save the linked file next to `clip.mp4`. It uses Bun’s built-in APIs. You can inspect the complete source under Examples.'], link: download('hlx-upload.mjs') },
      { id: 'publish', title: '4. Upload and publish', paragraphs: ['Run this once. The script prints an asset ID to the terminal, uploads 8 MiB parts and polls until the video is ready. The `--publish` flag makes it public and writes the iframe to `player.html` through shell redirection. Use a new filename if that file already exists.'], code: shell('bun hlx-upload.mjs ./clip.mp4 --publish > player.html'), note: { title: 'Private by default', body: 'To keep a video private, run `bun hlx-upload.mjs ./clip.mp4` instead. Preview it in the dashboard. Running the uploader again creates another asset.' } },
      { id: 'watch', title: '5. Play it outside HLX', paragraphs: ['Open `player.html` in your browser and press play. Copy its iframe into a page in your application. If you use a Content Security Policy, allow the returned iframe origin in `frame-src`. No API key is required for playback.'], link: link('embeds', 'Manage public playback →') },
      { id: 'cleanup', title: '6. Retire the test embed', paragraphs: ['Set `ASSET_ID` to the ID printed in step 4. Unpublish and reload the player page. The old iframe should become unavailable. Delete the test asset from the dashboard if you no longer need it.'], code: shell('export ASSET_ID="replace-with-your-asset-id"\n' + request('POST','assets/$ASSET_ID/unpublish')), link: link('errors', 'Troubleshoot an API response →') },
    ],
  },
  {
    slug: 'authentication', group: 'Get started', title: 'Authentication',
    description: 'Use a project key on the server and a separate, scoped token for the file transfer.',
    sections: [
      { id: 'project-key', title: 'Project API keys', paragraphs: ['A project owner opens API keys → Create key, enters a name and stores the token when it appears. Send `Authorization: Bearer <project key>` with each management request. The key selects one project automatically.'], code: checkKey, link: { href: '/dashboard', label: 'Open the dashboard ↗' } },
      { id: 'permissions', title: 'Credential boundaries', table: { headers: ['Credential', 'Use it for'], rows: [
        ['Project key', 'Server-side uploads, status, preview, publishing, deletion, limits and metrics.'],
        ['Upload token', 'Only the PUT requests to the returned `uploadUrl` for one file.'],
        ['Webhook signing secret', 'Verify requests to your receiver. Keep it separate from your project key.'],
        ['Dashboard session', 'Firebase sign-in. Only owners can manage members, keys, invitations, alerts and replay.'],
      ] } },
      { id: 'rotation', title: 'Rotate a key', paragraphs: ['Create a replacement, update every service, then verify `GET /v1/limits` before revoking the old key. Both work until revocation. A revoked key returns 401. Removing someone from a project leaves project keys active, so rotate any keys they could use.'] },
    ],
  },
  {
    slug: 'api', group: 'API reference', title: 'Endpoints',
    description: 'Send HTTPS requests to the media API. All paths below are relative to the media origin.',
    sections: [
      { id: 'base-url', title: 'Base URL', code: shell('export HLX_MEDIA_ORIGIN=' + origin), paragraphs: ['Use your project key from a server or terminal. Requests with a browser Origin outside the HLX dashboard can return 403. All examples use the shell variables from Quick start.'], link: link('authentication','Authentication and permissions →') },
      { id: 'management', title: 'Video management', table: { headers: ['Method and path', 'Success'], rows: [
        ['POST /v1/uploads', '201 · Create an asset and upload session with `{ "sizeBytes": 123456 }`.'],
        ['PUT /v1/upload-parts/{uploadId}', '308 · More bytes needed. 201 · Complete. Use the upload token.'],
        ['GET /v1/assets', '200 · List active assets. Pass `?after=` with the previous `nextCursor`.'],
        ['GET /v1/assets/{assetId}', '200 · Read processing state and playback fields.'],
        ['DELETE /v1/assets/{assetId}', '204 · Remove the video and queue file cleanup.'],
      ] } },
      { id: 'playback', title: 'Playback and visibility', table: { headers: ['Method and path', 'Success'], rows: [
        ['POST /v1/assets/{assetId}/playback', '200 · Issue private playback URLs.'],
        ['POST /v1/assets/{assetId}/publish', '200 · Get a public playback ID and iframe URL.'],
        ['POST /v1/assets/{assetId}/unpublish', '200 · Retire the public ID.'],
        ['GET /v1/playbacks/{playbackId}', '200 · Resolve public playback URLs without a key.'],
        ['POST /v1/assets/{assetId}/playback-errors', '204 · Record a player error.'],
      ] } },
      { id: 'usage', title: 'Usage', table: { headers: ['Method and path', 'Success'], rows: [['GET /v1/limits','200 · Current upload and storage limits.'],['GET /v1/metrics','200 · Processing and delivery metrics.']] }, link: link('limits','Read project usage →') },
    ],
  },
  {
    slug: 'uploads', group: 'API reference', title: 'Upload sessions',
    description: 'Transfer an MP4 in ordered 8 MiB chunks and recover from interrupted requests.',
    sections: [
      { id: 'create', title: 'Create the session', paragraphs: ['Send the exact file length in bytes. A 201 response contains `assetId`, `uploadId`, `uploadUrl` and `uploadToken`. Save the asset ID and keep the session credentials private. Creating a second session consumes another upload.'], code: shell(request('POST','uploads') + ' \\\n  -H "Content-Type: application/json" -d \'{"sizeBytes":10485760}\'') },
      { id: 'parts', title: 'Send each part', paragraphs: ['PUT raw bytes to the returned upload URL. Use `Authorization: Bearer <uploadToken>`. The end offset is inclusive. For a 10 MiB file the requests look like this.'], table: { headers: ['Content-Range', 'Expected response'], rows: [['bytes 0-8388607/10485760','308 with `Range: bytes=0-8388607`'],['bytes 8388608-10485759/10485760','201, transfer complete']] }, note: { title: 'Handle 308 manually', body: 'A 308 acknowledges a partial upload. Disable automatic redirect following and advance only after checking the accepted range.' } },
      { id: 'expiry', title: 'Inactive uploads', paragraphs: ['An unfinished session expires after 24 hours without a valid part transfer. Sending a valid part or retransmitting the same bytes restarts the window. Listing videos and checking status do not extend it. Expired upload tokens return 404. Start a new session and use its new asset ID.', 'HLX removes the incomplete asset and queues storage cleanup. Reserved space stays in use until cleanup succeeds. If automatic cleanup fails repeatedly, a project owner can retry it under Alerts. Completed uploads do not expire.'] },
      { id: 'retry', title: 'Recover a transfer', paragraphs: ['If the connection drops, send the same range with identical bytes and the same session credentials. Never skip a part or change the bytes for an accepted range. A completed session returns 201 on retransmission. After a 409 or 416, verify the next offset, total size and source file before continuing.'], link: link('uploader','See the complete upload implementation →') },
    ],
  },
  {
    slug: 'assets', group: 'API reference', title: 'Assets and processing',
    description: 'Follow a video from its first byte to a ready stream and diagnose failed encodes.',
    sections: [
      { id: 'status', title: 'Check a video', paragraphs: ['Set `ASSET_ID` to the ID returned by the upload request. A 201 from the final PUT means the file arrived. Wait for `ready` before requesting playback.'], code: shell(request('GET','assets/$ASSET_ID')) },
      { id: 'states', title: 'Processing states', table: { headers: ['State', 'Next action'], rows: [
        ['awaiting_upload', 'Complete the file transfer.'],
        ['queued', 'The source is waiting for a worker.'],
        ['processing', 'Encoding is in progress. Wait for a webhook or poll every few seconds.'],
        ['ready', 'Preview privately or publish. A private video has a null `playbackId`.'],
        ['failed', 'Read `failureReason`, correct the source or free space and upload a new file.'],
      ] }, code: json({ id: asset, state: 'ready', createdAt: '2026-12-13T01:59:00.000Z', playbackId: null, embedUrl: null, failureReason: null }) },
      { id: 'list', title: 'List videos', paragraphs: ['`GET /v1/assets` returns up to 50 active videos in `data`. Send the returned `nextCursor` in the next request’s `after` parameter until the cursor is null.'], code: shell(request('GET','assets')) },
      { id: 'delete', title: 'Delete an asset', paragraphs: ['DELETE returns 204. The asset disappears from lists and stops serving at the origin. Storage usage drops after asynchronous cleanup.'], note: { title: 'Permanent deletion', body: 'Use unpublish if you only want to retire the public iframe.', tone: 'warning' }, code: shell(request('DELETE','assets/$ASSET_ID')) },
    ],
  },
  {
    slug: 'limits', group: 'API reference', title: 'Limits and metrics',
    description: 'Check available storage, hourly upload capacity and playback activity for a project.',
    sections: [
      { id: 'limits', title: 'Read current limits', paragraphs: ['Dashboard users and project keys share the same limits. A successful session creation consumes one upload. Resending chunks consumes no extra starts. Read `resetAt` as Unix milliseconds.'], code: checkKey },
      { id: 'capacity', title: 'Plan for processing', paragraphs: ['The beta defaults to 20 uploads per UTC hour and 10 GB of storage. Read the actual values for your project. Storage includes originals, encoded renditions and reservations. Deleting files can take time to release capacity.'], code: json({ usedUploads: 3, uploadLimit: 20, resetAt: 1797123600000, storageUsedBytes: 324000000, storageLimitBytes: 10000000000 }) },
      { id: 'metrics', title: 'Read delivery metrics', paragraphs: ['Check upload-to-ready processing times and player errors. `deliveryBytes` combines `originBytes` and `cacheBytes`. Cache reports arrive asynchronously and may be incomplete during outages.', '`playerErrors` includes reports from the dashboard and public embeds. An embed reports a lookup failure, a player error or 15 seconds without progress during playback. HLX counts at most one public report per playback ID per minute. Treat this as a troubleshooting signal because browser reports can be missing or duplicated.'], code: shell(request('GET','metrics')) },
    ],
  },
  {
    slug: 'errors', group: 'API reference', title: 'Errors and retries',
    description: 'Decide when to wait, change the request, or ask a project owner for help.',
    sections: [
      { id: 'response', title: 'Read the status first', paragraphs: ['Management endpoints usually return an `error` message with a non-2xx response. Upload parts and media requests can return an empty body. A 308 on a non-final chunk is expected.'], code: json({ error: 'Only ready assets can be published.' }) },
      { id: 'codes', title: 'HTTP status codes', table: { headers: ['Status', 'How to recover'], rows: [
        ['400 Bad Request','Check JSON, file size, resource ID, cursor and Content-Range syntax.'],
        ['401 Unauthorized','Check the bearer credential. Use the upload token for parts and a current project key for management.'],
        ['403 Forbidden','Check project membership, owner permissions and browser origin. Renew expired private links.'],
        ['404 Not Found','Check the project, asset ID and playback state. A retired playback ID cannot be reused.'],
        ['409 Conflict','Check processing state, conflicting bytes or available storage. Fix the cause before retrying.'],
        ['410 Gone','The upload is no longer available. Check the asset before creating another session.'],
        ['416 Range Not Satisfiable','Align the offset to 8 MiB and send the exact remaining length for the final part.'],
        ['429 Too Many Requests','Wait for `Retry-After` seconds or the project reset time.'],
        ['5xx or timeout','Retry reads with bounded backoff. Repeat an uncertain upload chunk with identical bytes.'],
      ] } },
      { id: 'duplicates', title: 'Avoid duplicate uploads', paragraphs: ['After an ambiguous response to `POST /v1/uploads`, check the asset list before creating another session. Publishing an already public video and unpublishing an already private ready video are safe to repeat.'], link: link('replay', 'Handle webhook retries →') },
    ],
  },
  {
    slug: 'playback', group: 'Playback', title: 'Private playback',
    description: 'Request short-lived URLs for a ready video without publishing it.',
    sections: [
      { id: 'grant', title: 'Issue a preview', paragraphs: ['Check your viewer’s authorization in your app before requesting a private grant from your server. Use the returned `manifestUrl` in an HLS player and `posterUrl` for the cover image.'], code: shell(request('POST','assets/$ASSET_ID/playback')) },
      { id: 'expiry', title: 'Refresh expired URLs', paragraphs: ['The grant includes an ISO timestamp in `expiresAt`. Links last 35 minutes from issuance, including child playlists and segments. On expiry, verify the viewer’s access again before requesting another grant.'], note: { title: 'Treat URLs like credentials', body: 'Anyone with a valid private URL can use it. Removing a member or revoking a project key does not expire an existing grant. Keep the URLs out of logs and public pages.', tone: 'warning' } },
    ],
  },
  {
    slug: 'embeds', group: 'Playback', title: 'Public embeds',
    description: 'Publish a ready video, add the iframe to your site and retire old links.',
    sections: [
      { id: 'publish', title: 'Make a video public', paragraphs: ['Send an empty POST. Copy `embedUrl` from the returned asset. Repeating publish while the video is public returns the same URL.'], code: shell(request('POST','assets/$ASSET_ID/publish')) },
      { id: 'iframe', title: 'Embed the player', paragraphs: ['Replace the placeholder with the complete `embedUrl`. Set the title to describe the video. The URL uses the dashboard origin. Keep the project key out of this page.'], code: { filename: 'player.html', language: 'html', code: '<iframe\n  src="REPLACE_WITH_EMBED_URL"\n  title="Product walkthrough"\n  style="width:100%;aspect-ratio:16/9;border:0"\n  allowfullscreen>\n</iframe>' } },
      { id: 'public-hls', title: 'Use your own HLS player', paragraphs: ['`GET /v1/playbacks/{playbackId}` returns `manifestUrl` and `posterUrl` without authentication for a published asset. Use the playback ID returned by publish.'] },
      { id: 'unpublish', title: 'Unpublish and republish', paragraphs: ['Unpublish clears `playbackId` and `embedUrl` while keeping the asset ready for private preview. The old lookup returns 404. Cached playlists, posters and segments may last up to 60 seconds. Viewers may have saved copies. Publishing again gives you a new URL. Replace the old iframe in your app.'], code: shell(request('POST','assets/$ASSET_ID/unpublish')) },
    ],
  },
  {
    slug: 'webhooks', group: 'Webhooks', title: 'Events and signatures',
    description: 'Receive signed notifications when a video finishes processing or fails.',
    sections: [
      { id: 'setup', title: 'Connect your receiver', paragraphs: ['Ask the operator to configure one HTTPS URL per project and share a signing secret of at least 32 bytes through a secure channel. The sample listens for POST requests on `/events`. Register the endpoint before starting the upload.'], link: link('receiver','Run the webhook receiver →') },
      { id: 'payload', title: 'Event body', paragraphs: ['`asset.ready` signals a playable video. For `asset.failed`, `data.status` is `failed`. Fetch the asset to inspect `failureReason`. Publishing and unpublishing do not emit processing events.'], code: { ...json(event), filename: 'asset.ready' } },
      { id: 'verify', title: 'Verify HLX-Signature', list: [
        'Parse `HLX-Signature: t=<unix seconds>,v1=<hex>`. Reject missing or malformed headers and timestamps outside your tolerance. The sample uses five minutes.',
        'Compute HMAC-SHA256 over the timestamp, a single period and the exact raw HTTP body using the signing secret.',
        'Compare the binary digest with the decoded v1 value in constant time. Only then parse the JSON.',
        'Commit the event once using its `id` as a unique key. Return 2xx for duplicates as well as first deliveries.',
      ] },
    ],
  },
  {
    slug: 'replay', group: 'Webhooks', title: 'Retries and replay',
    description: 'Recover from receiver outages without processing the same event twice.',
    sections: [
      { id: 'schedule', title: 'Automatic retries', paragraphs: ['HLX waits up to ten seconds for a response. Network errors, 408, 429 and 5xx responses trigger retries after 10, 20, 40, 80 and 160 seconds. After six failed attempts or a permanent rejection, the project owner sees an alert.'] },
      { id: 'recover', title: 'Replay a failed event', list: ['Open Alerts → Review delivery or find the event under Webhooks. Expand the attempt list for HTTP results and times.', 'Fix the receiver and confirm the endpoint with the operator. Check that the event ID is safe to process again.', 'Select Replay event and confirm. The current endpoint receives the original body with a fresh signature. A successful response clears the alert.'], link: { label: 'Open dashboard ↗', href: '/dashboard' } },
      { id: 'deduplication', title: 'Handle duplicate delivery', paragraphs: ['A timeout can occur after a successful database write. Use the event ID as a durable unique key and store any pending work in the same transaction. Use the signature timestamp for freshness. The original `createdAt` can be much older on a replay.'] },
    ],
  },
  {
    slug: 'uploader', group: 'Examples', title: 'Upload script',
    description: 'Run a complete Bun uploader with bounded part retries, status polling and optional public playback.',
    sections: [
      { id: 'run', title: 'Run locally', paragraphs: ['Set both `HLX_API_KEY` and `HLX_MEDIA_ORIGIN` as shown in Quick start. Use a key issued for that origin. Omit `--publish` for a private upload.'], code: shell('bun hlx-upload.mjs ./clip.mp4 --publish'), link: download('hlx-upload.mjs') },
      { id: 'source', title: 'Source code', code: { filename: 'hlx-upload.mjs', language: 'javascript', code: upload.trimEnd() } },
      { id: 'result', title: 'Use the result', paragraphs: ['The asset ID goes to standard error, so you can redirect standard output to a new HTML file for a public embed. If the script times out, look up the asset before starting a new upload.'], link: link('embeds','Embed the player →') },
    ],
  },
  {
    slug: 'receiver', group: 'Examples', title: 'Webhook receiver',
    description: 'Verify signatures and store one record per event using Bun and SQLite.',
    sections: [
      { id: 'run', title: 'Start the receiver', paragraphs: ['Save the file in a private directory. Set `HLX_WEBHOOK_SECRET` to the signing secret shared with your operator. Forward your registered HTTPS endpoint to `http://127.0.0.1:3051/events`. Preserve the signature header and raw body.'], link: download('hlx-receiver.mjs'), code: shell('bun hlx-receiver.mjs') },
      { id: 'source', title: 'Source code', code: { filename: 'hlx-receiver.mjs', language: 'javascript', code: receiver.trimEnd() } },
      { id: 'test', title: 'Test a delivery', paragraphs: ['From a second terminal, send an unsigned request. Expect 401. Then upload a video with the configured project. Check the receiver log for the event ID and asset ID, and the Webhooks screen for HTTP 204.'], code: shell('curl -i -X POST http://127.0.0.1:3051/events'), note: { title: 'Keep the database', body: 'The local `hlx-events.sqlite` file stores accepted payloads across restarts. For multiple instances, use a shared durable database with a unique event ID.' } },
    ],
  },
]
