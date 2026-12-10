# P02 identity and media API

Firebase issues the dashboard’s ID tokens. Convex stores the profiles, projects, and memberships. The media API verifies the Firebase token and checks membership in Convex before accessing the project’s media records in Postgres. Developer keys carry their own project scope. Only project owners can issue or revoke keys, and the raw key is returned once at issuance.

## Configure the services

Set `FIREBASE_PROJECT_ID` on the intended Convex deployment to the project ID used by the Firebase Auth web app. Use the same Firebase project ID in the media API’s environment. The API needs these additional values.

| Variable | Purpose |
| --- | --- |
| `CONVEX_URL` | URL of the Convex deployment that owns project membership. |
| `HLX_MEDIA_DATABASE_URL` | Postgres connection string for media records, jobs, and events. |
| `HLX_APP_ORIGIN` | Dashboard origin allowed by API CORS and used to construct embed URLs. |
| `HLX_SOURCE_BUCKET` | Private GCS bucket for original uploads. |
| `HLX_OUTPUT_BUCKET` | Private GCS bucket that holds attempt-specific HLS output. |
| `HLX_MEDIA_PUBLIC_ORIGIN` | Public HTTPS origin for the media gateway and CDN. |
| `HLX_PLAYBACK_SECRET` | Secret of at least 32 bytes for signing private playback grants. |
| `HLX_PUSH_AUDIENCE` | Audience configured on the authenticated Pub/Sub push subscription. |
| `HLX_PUSH_SERVICE_ACCOUNT` | Service account email configured on the push subscription. |
| `HLX_MEDIA_HOST` | API bind address, defaults to `127.0.0.1`. |
| `HLX_MEDIA_PORT` | API port, defaults to `3050`. |

Apply each new SQL migration once in filename order to the pilot media database, then start the API.

```sh
for migration in media/migrations/*.sql; do
  psql "$HLX_MEDIA_DATABASE_URL" --set ON_ERROR_STOP=1 --single-transaction --file "$migration" || break
done
bun run media:server
```

Use the Convex operator function `projects:create` with `name` and `ownerFirebaseUid` to create the project and its first membership. Use `projects:addMember` with `projectId` and `firebaseUid` to invite an existing Firebase user. `projects:removeMember` takes `projectId` and the Convex `userId`. These are internal functions for administrative use. Signed-in clients can read their profile with `users:viewer` and list their projects with `projects:list`.

## Media endpoints

Send `Authorization: Bearer <credential>` with each request. Dashboard requests use a Firebase ID token and the `projectId` query parameter. Developer requests use an HLX API key and can omit `projectId` because the key determines their project.

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/uploads` | Takes `{ sizeBytes }` for a non-empty MP4 up to 2 GB. Returns `{ assetId, uploadId, uploadUrl }` for a direct resumable upload. |
| `GET /v1/assets` | Lists up to 50 active assets. Use `nextCursor` as the next request’s `after` parameter. |
| `GET /v1/assets/{assetId}` | Returns the asset’s processing state and playback fields. |
| `POST /v1/assets/{assetId}/publish` | Assigns a playback ID to a ready asset. Repeated requests return the same playback ID and embed URL. |
| `DELETE /v1/assets/{assetId}` | Marks the asset deleted and queues one cleanup job in the same transaction. |
| `POST /v1/api-keys` | Issues a key for the signed-in project owner and returns its ID and token. |
| `DELETE /v1/api-keys/{keyId}` | Revokes a key within the signed-in owner’s project. |

Configure the source bucket to send `OBJECT_FINALIZE` notifications to an authenticated Pub/Sub push subscription at `/internal/gcs/finalized`. Its audience and service account must match the API configuration. The API reads the finalized generation from GCS and checks the actual object size before updating the upload and queuing work. Duplicate notifications are safe to retry. [Cloud Storage notifications](https://docs.cloud.google.com/storage/docs/pubsub-notifications) · [Authenticated Pub/Sub push](https://docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions)

Run `bun run media:worker` with Postgres and the output bucket configured. The worker host needs FFmpeg and FFprobe. Workers renew a 45-second lease while encoding, retry transient failures up to three attempts, and isolate each attempt's output. A worker publishes the winning prefix and one lifecycle event in a single transaction after FFmpeg and storage writes succeed.

`POST /v1/assets/{assetId}/playback` returns a short-lived private manifest and poster URL. `GET /v1/playbacks/{playbackId}` resolves a published embed. The gateway authorizes every private resource and marks it `no-store`. Public delivery returns `s-maxage=60, must-revalidate`. The CDN must honor those headers and disable stale serving on media routes. On deletion, the origin declines every old URL immediately. Allow up to 60 seconds for already cached public bytes, and verify the bound on the staging CDN. The worker polls for cleanup every second when idle and retries transient errors. Inspect failed cleanup jobs to track files that need operator attention.

The `media_playback_daily` table records media bytes sent by the origin and reported dashboard player errors by project. CDN cache hits require CDN request logs. Join the public playback ID from the logged path to `media_assets.playback_id` to attribute those bytes.

## Webhook delivery

With `HLX_MEDIA_DATABASE_URL`, `HLX_WEBHOOK_PROJECT_ID`, `HLX_WEBHOOK_URL`, and `HLX_WEBHOOK_SECRET` available to the operator's shell, run `bun run media:webhooks configure`. Use a trusted HTTPS endpoint for the project. Then run `bun run media:webhooks` as a separate delivery process.

The receiver verifies `HLX-Signature` by recomputing HMAC-SHA256 on `<unix seconds>.<raw body>`. Compare the hex digest to `v1` using a constant-time comparison, reject stale timestamps, and deduplicate on the JSON body's event ID. Transient failures retry with the same event body. `media_webhook_attempts` records outcomes and response status for each attempt.

## Verification

```sh
bun run test:convex
HLX_MEDIA_TEST_DB_URL=postgres://localhost/hlx_test bun run test:media
```

Use a disposable Postgres database for the integration suite. It creates and removes a temporary schema. The tests cover Convex membership and profile ownership, Firebase token audience validation, cross-project asset access with either credential type, API-key revocation, repeat publication, and deletion that queues one cleanup job.

Local verification passed against an isolated Convex backend and PostgreSQL 18. The media API also started against the migrated database and rejected an anonymous asset request. `bun run check` passed.

For staging, use genuine Firebase credentials from the configured project, two provisioned users with different project memberships, and a Postgres database with the migration applied. Check the full token path from Firebase through Convex to the media API. [Pilot acceptance checklist](pilot-acceptance.md)
