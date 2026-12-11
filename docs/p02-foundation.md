# P02 identity and media API

Firebase issues dashboard ID tokens. The Bun media API verifies them and checks current project membership in Convex. Convex also stores media state, processing and cleanup jobs, webhook deliveries, and key hashes. A developer API key grants access to one project. Only owners can issue or revoke keys. The raw key is returned once at issuance.

Use the internal Convex functions `projects:create` and `projects:addMember` to provision a pilot project. Creation takes `name` and `ownerFirebaseUid`. Adding a member takes `projectId` and `firebaseUid`. Configure the same `FIREBASE_PROJECT_ID` on Convex and the media runner. [Pilot quickstart](pilot-quickstart.md)

## Media endpoints

Dashboard requests send a Firebase ID token in `Authorization: Bearer …` and select the project with `?projectId=…`. Developer requests send a project API key in the same header. The API key determines the project.

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/uploads` | Takes `{ sizeBytes }` for a non-empty MP4 up to 2 GB. Returns `{ assetId, uploadId, uploadUrl, uploadToken }`. |
| `PUT /v1/upload-parts/{uploadId}` | Accepts one 8 MiB chunk or the shorter final chunk. Send `Authorization: Bearer <uploadToken>` and `Content-Range: bytes <start>-<end>/<total>`. A `308` response returns the accepted range. The completed upload returns `201`. |
| `GET /v1/assets` | Lists up to 50 active assets. Use `nextCursor` as the next request's `after` parameter. |
| `GET /v1/assets/{assetId}` | Returns the asset's processing state and playback fields. |
| `POST /v1/assets/{assetId}/playback` | Issues a private manifest and poster URL for a ready asset. The signed path covers its child playlists and segments. |
| `POST /v1/assets/{assetId}/publish` | Assigns a playback ID and embed URL to a ready asset. Repeated requests return the same ID. |
| `GET /v1/playbacks/{playbackId}` | Resolves the public manifest and poster for a published asset. |
| `DELETE /v1/assets/{assetId}` | Marks the asset deleted and enqueues one cleanup job in the same transaction. |
| `POST /v1/api-keys` | Issues a new key for the signed-in project owner. |
| `DELETE /v1/api-keys/{keyId}` | Revokes a key in the signed-in owner's project. |
| `GET /v1/metrics` | Returns recent upload-to-ready samples, average seconds, player errors, `originBytes`, `cacheBytes`, and `deliveryBytes` for the caller's project. |

Convex stores accepted multipart receipts. The API reads the final R2 object's size and ETag before committing one processing job. The runner renews a 45-second lease while encoding. A reclaimed attempt writes to its own prefix, and Convex only accepts results from the current lease.

The media Worker caches published HLS for up to 60 seconds. The runner checks private playback on every request and sends `no-store`. Deletion makes playback unavailable at the origin immediately and queues removal of originals and renditions. Staging acceptance verifies the public cache expiry and cleanup separately.

`deliveryBytes` is the sum of `originBytes` and `cacheBytes`. The media Worker reports cache hits to the runner in the background, and the runner updates the owning project's daily Convex counters. The Worker can keep serving cached video if the runner is temporarily unavailable. Delivery reports made during that period may be missed.

## Webhook delivery

Set `HLX_WEBHOOK_PROJECT_ID`, `HLX_WEBHOOK_URL`, and `HLX_WEBHOOK_SECRET` in the operator's environment. Use an HTTPS endpoint and a secret of at least 32 bytes. Run `bun --env-file=.env.media run media:webhooks` from the runner checkout. The existing service dispatches queued events.

The receiver parses `HLX-Signature` as `t=<unix seconds>,v1=<hex>`. Verify HMAC-SHA256 of `<unix seconds>.<raw body>` using a constant-time comparison, reject stale timestamps, and deduplicate on the event ID. Transient failures retry with the same body.
