# P02 identity and media API

Firebase issues dashboard ID tokens. The Bun media API verifies them and checks current project membership in Convex. Convex also stores media state, processing and cleanup jobs, webhook deliveries, and key hashes. A developer API key grants access to one project. Only owners can issue or revoke keys. The raw key is returned once at issuance.

Use the internal Convex functions `projects:create` and `projects:addMember` to provision a pilot project. Creation takes `name` and `ownerFirebaseUid`. Adding a member takes `projectId` and `firebaseUid`. Configure the same `FIREBASE_PROJECT_ID` on Convex and the media runner. [Pilot quickstart](pilot-quickstart.md)

Owners can [remove project members](pilot-quickstart.md#remove-a-project-member) in the dashboard. Subsequent requests with the removed member's Firebase token return HTTP 403 for that project. Project keys remain valid until revoked. Signed private playback URLs expire 35 minutes after issuance, even if access changes in the meantime.

## Media endpoints

Dashboard requests send a Firebase ID token in `Authorization: Bearer …` and select the project with `?projectId=…`. Developer requests send a project API key in the same header. The API key determines the project.

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/uploads` | Takes `{ sizeBytes }` for a non-empty MP4 up to 2 GB. Returns `{ assetId, uploadId, uploadUrl, uploadToken }`. |
| `GET /v1/limits` | Returns `usedUploads`, `uploadLimit`, `resetAt` in Unix milliseconds, `storageUsedBytes`, and `storageLimitBytes` for the caller's project. |
| `PUT /v1/upload-parts/{uploadId}` | Accepts one 8 MiB chunk or the shorter final chunk. Send `Authorization: Bearer <uploadToken>` and `Content-Range: bytes <start>-<end>/<total>`. A `308` response returns the accepted range. The completed upload returns `201`. |
| `GET /v1/assets` | Lists up to 50 active assets. Use `nextCursor` as the next request's `after` parameter. |
| `GET /v1/assets/{assetId}` | Returns the asset's processing state and playback fields. |
| `POST /v1/assets/{assetId}/playback` | Issues a private manifest and poster URL for a ready asset. The signed path covers its child playlists and segments. |
| `POST /v1/assets/{assetId}/publish` | Assigns a playback ID and embed URL to a ready asset. Repeated requests return the same ID while published. Publishing after unpublish creates a new ID and URL. |
| `POST /v1/assets/{assetId}/unpublish` | Retires the public playback ID. Returns the ready asset with `playbackId` and `embedUrl` set to `null`. Repeating the request on a private ready asset also succeeds. |
| `GET /v1/playbacks/{playbackId}` | Resolves the public manifest and poster for a published asset. |
| `DELETE /v1/assets/{assetId}` | Marks the asset deleted and enqueues one cleanup job in the same transaction. |
| `POST /v1/api-keys` | Issues a new key for the signed-in project owner. Returns HTTP 201 with `{ id, token }` once. |
| `DELETE /v1/api-keys/{keyId}` | Revokes a key in the signed-in owner's project. Returns HTTP 204, including for a repeated request. |
| `GET /v1/metrics` | Returns recent upload-to-ready samples, average seconds, player errors, `originBytes`, `cacheBytes`, and `deliveryBytes` for the caller's project. |

Convex stores accepted multipart receipts. The API reads the final R2 object's size and ETag before committing one processing job. The runner renews a 45-second lease while encoding. A reclaimed attempt writes to its own prefix, and Convex only accepts results from the current lease.

Project members and project API keys can publish and unpublish with an empty POST body. Both return the asset with HTTP 200, HTTP 409 for an asset that is not ready, or HTTP 404 for missing, deleted, or other projects' assets. Unpublishing preserves private preview, stored files, and quota usage. It does not trigger processing or another lifecycle webhook.

After unpublishing, the old playback lookup immediately returns 404. Replace any embedded iframe with the new snippet after republishing. The media Worker can serve previously cached public playlists, segments, and posters for up to 60 seconds. Viewers may still have buffered or downloaded video. The runner checks private playback on every request and sends `no-store`. Deletion makes playback unavailable at the origin immediately and queues removal of originals and renditions. Staging acceptance verifies the public cache expiry and cleanup separately.

`deliveryBytes` is the sum of `originBytes` and `cacheBytes`. The media Worker reports cache hits to the runner in the background, and the runner updates the owning project's daily Convex counters. The Worker can keep serving cached video if the runner is temporarily unavailable. Delivery reports made during that period may be missed.

## Playback errors

`GET /v1/metrics` includes `playback.playerErrors` for the current seven UTC dates. The dashboard uses the authenticated asset error endpoint. The public player sends a best-effort report to Convex when the public lookup fails, the player fails or the playhead stops moving for 15 seconds during attempted playback. Pausing and reaching the end stop the timer.

The anonymous mutation accepts only the public playback ID and one of `lookup`, `player` or `stalled`. It verifies that the asset is ready and still public, derives the owning project, and increments the error count without changing delivery bytes. Look for **Public playback failure** and the asset ID in Convex logs. Retired, unknown and deleted IDs do not count. A player instance reports once, and repeated reports for the same playback ID count at most once per minute across viewers. Browser reports can be missed or forged. Use them for diagnosis and confirm failures with the [Chrome playback check](pilot-capacity.md#repeat-the-rehearsal).

## Upload expiry

An unfinished upload expires 24 hours after creation or its last valid part transfer. A valid new part or an identical retry restarts the clock. Reading status, listing assets and sending conflicting bytes do not extend the session. After expiry, part requests return HTTP 404. Start a new upload and use the new asset ID and credentials. Completed uploads have no inactivity deadline.

Every five minutes, Convex marks up to 50 expired uploads as deleted and queues cleanup in the same transaction. An expired asset can still appear in the list until its batch runs. The first scan of a session created before this change gives it a full 24 hours. The runner aborts unfinished multipart uploads and removes stored files. Expiry and manual deletion both retain reservations until cleanup succeeds and leave the hourly upload count intact.

After eight unsuccessful cleanup attempts, the project owner can [retry cleanup](pilot-quickstart.md#retry-failed-storage-cleanup) from Alerts. The alert stays open until the runner confirms success.

## API key management

Only a project owner's Firebase session can manage keys. A developer key cannot create or revoke credentials. The dashboard reads active and revoked keys separately through `projectKeys.list` in Convex. Each page contains up to 25 records, newest first, with key ID, optional name, creation time, and revocation time. The list never returns the token or its hash.

Names are project metadata. Owners can use `projectKeys.rename` to give any active key a name of 1 to 80 characters. The dashboard saves the name after issuance. If that step fails, the token remains valid and the key appears as **Unnamed key**. Match its ID before renaming or revoking it.

[Rotate a key](pilot-quickstart.md#rotate-an-api-key) by issuing a replacement and revoking the original after switching clients. New requests using a revoked key return HTTP 401. Previously issued private playback URLs have a separate 35-minute lifetime. Revoking a developer key does not unpublish a video.

## Project limits

The beta defaults are 20 upload starts per UTC hour and 10,000,000,000 bytes of storage per project. An operator can override both with the internal Convex function `mediaQuotas:setLimits` using `projectId`, `uploadLimit`, and `storageLimitBytes`. Project members and developer keys share the same project limits. A successful `POST /v1/uploads` uses one start. Chunk retransmissions and completion use the existing upload, and deletion leaves that hour's count intact.

Upload creation returns `429` with `Retry-After` when the hourly limit is reached and `409` when the declared upload would exceed the storage limit. The runner also checks storage before writing an encode's outputs. If there is insufficient room for its HLS and poster files, the asset receives a storage-limit failure and emits `asset.failed`. Delete test videos or abandoned uploads to release space after R2 cleanup. Usage may be temporarily higher while completed R2 writes and their reservations overlap.

## Webhook delivery

Set `HLX_WEBHOOK_PROJECT_ID`, `HLX_WEBHOOK_URL`, and `HLX_WEBHOOK_SECRET` in the operator's environment. Use an HTTPS endpoint and a secret of at least 32 bytes. Run `bun --env-file=.env.media run media:webhooks` from the runner checkout. The existing service dispatches queued events.

The receiver parses `HLX-Signature` as `t=<unix seconds>,v1=<hex>`. Verify HMAC-SHA256 of `<unix seconds>.<raw body>` using a constant-time comparison, reject stale timestamps, and deduplicate on the event ID. Check freshness against the signature timestamp. A replay can carry an older event creation time. Return a 2xx response for an already processed event.

HLX waits up to ten seconds for a response. It retries connection failures, HTTP 408, HTTP 429, and HTTP 5xx after 10, 20, 40, 80, and 160 seconds. After the sixth unsuccessful attempt or a permanent rejection, the owner can [replay the failed event](pilot-quickstart.md#replay-a-failed-webhook). Each replay starts a fresh retry schedule. The runner signs the original body with the current signing secret on each send. The event ID, creation time, and asset status in that body stay unchanged.

Only owners can inspect delivery history or request a replay. The dashboard shows the current endpoint origin, up to 15 events per page and the six latest recorded attempts per event. Endpoint paths, query strings, signing secrets and raw payloads stay private. Events created before endpoint setup have no delivery to replay. Replaying leaves the alert active until a delivery succeeds. The operator manages endpoint setup and can disconnect an endpoint with the internal Convex mutation `mediaWebhooks:disconnectWebhook`, supplying the project ID and matching `expectedUrl`.
