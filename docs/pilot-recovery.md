# HLX backup and recovery

## Recovery targets

For a small pilot project, aim to restore verified playback within **30 minutes** of declaring the outage. Allow at most **24 hours** of ordinary data loss, measured from the last usable checkpoint covering both Convex and original media. These are proposed operating targets. The local fixture exercises the procedure. It cannot predict the time required to restore a full customer library.

A revoked credential, removed membership or deleted video must stay inaccessible even when the change happened after the checkpoint. Keep public access, writes, queue workers and webhook dispatch closed if any later changes are unaccounted for. Reconcile delivery IDs with the receiver before resuming retries.

The daily staging Convex export alone cannot meet the combined recovery target. Before production, retain independently recoverable originals, record the asset ID, object key, size, SHA-256 and multipart layout for each one, and preserve an independent record of security and deletion changes. Verify a complete checkpoint at least daily and alert before it ages out of the 24-hour window. Retain at least 14 daily restore points with matching media and change history, subject to deletion obligations.

## Repeat the local recovery drill

Run `bun run pilot:recovery` from a trusted checkout with dependencies installed. The command needs Bun, Node, Chrome, FFmpeg, FFprobe, Git, tar, unzip, `uvx` and a cached local Convex backend under `~/.cache/convex/binaries/`. It uses the newest cached backend, Moto 5.1.17 for S3 and the repository's age library. First use may download tools. The checkout must include the previous dashboard commit `cffc07f`. Keep loopback ports 34300–34301, 34310–34312 and 34320–34322 free.

The [drill](../scripts/recovery/drill.ts) uses fresh directories, anonymous Convex deployments, dummy credentials and synthetic videos. It builds dashboard bundles from Git and runs the media code from the working tree. It accepts no external snapshot or destination. It deletes its temporary data on completion. The type check runs in CI. The full drill runs separately.

1. Publish two fixtures and play the surviving embed. Encrypt the database export and both originals independently. Verify that modifying the encrypted archive causes decryption to fail.
2. Revoke a key, remove a member and delete one published asset. Save these changes separately. Deliver a pending signed event to an isolated SQLite receiver, then shut down the source.
3. Start a new database and empty object store. Import without replacement, re-export and compare every application document, including IDs. Confirm that the older snapshot still permits revoked access before applying the saved changes in isolation.
4. Restore only the surviving original. Match the multipart boundaries, check the stored generation and compare the content checksum with the original input. Regenerate the renditions and poster into the existing output prefix in the empty destination. Verify each object by reading it back.
5. Check memberships, queue state, reservations, alerts and the pending delivery. Replay it against the same local receiver and require exactly one stored event. Only then expose the loopback read routes and check quota, retired access and playback.
6. Serve the previous dashboard build against the restored backend, repeat the checks and switch back to the current build. Each Chrome check opens the original embed URL in a fresh browser and requires playback through the end.

## Local media restore and dashboard rollback

On December 13, 2026, two local runs against application revision `01f0dc6` restored the same embed URL within the proposed 30-minute target. Timings start at source shutdown and include starting the isolated destination, decryption, import, reconciliation, regeneration, checks and full Chrome playback. Fixture creation, dashboard builds and snapshot creation happened before the simulated outage.

| Measurement | First run | Repeat with archive tamper check |
| --- | ---: | ---: |
| Snapshot age at source shutdown | 2.173 s | 1.873 s |
| Database comparison complete, elapsed | 9.988 s | 9.427 s |
| Original embed finished playing, elapsed | 23.554 s | 25.458 s |
| Dashboard rollback and repeat verification, additional | 10.188 s | 9.962 s |

- All 26 documents across 17 application tables matched. A deliberately corrupted age archive failed authentication. The original MP4 contained 9,504,534 bytes in two parts. Its SHA-256 and stored generation matched after recovery.
- FFmpeg regenerated 360p and 720p HLS and the poster. All 14 output objects passed read-back checks. The limits API returned exactly 12,858,843 stored bytes, with zero outstanding reservations, zero active alerts and all three jobs complete.
- Before reconciliation, the snapshot still resolved the later-revoked key and deleted playback ID. After reconciliation only the two owners retained membership. The revoked key returned 401, a key from the other project returned 404, and the deleted asset and embed lookup returned 404. The deleted original was excluded from rehydration.
- The snapshot contained one pending delivery that the receiver accepted after the snapshot. The restored dispatch reused the event ID. The receiver acknowledged the duplicate and stored one row. No work remained pending.
- Chrome 158.0.8127.108 reached `ended` at 8.067 seconds on all four plays per run. Each play had 11 successful media responses. The current dashboard, prior build `cffc07f` and current build again all used the same restored asset and URL. There was no database rollback.

The drill used a local S3 emulator and anonymous Convex deployments. The synthetic change record and in-memory age identity were specific to the exercise. This proves the small-project procedure. Live R2 permissions and generation handling, durable key custody, independent original backups, a continuous change record and production-scale timings remain unverified. No live service changed.

## First scheduled encrypted backup on December 12, 2026

Cloudflare's initial test schedule stored `convex/staging/2026-12-12.zip.age` in private R2 at 2:14:51 PM Manila time. The downloaded archive decrypted successfully with the offline recovery identity and matched the original Convex export byte for byte. An import into a disposable loopback Convex instance preserved all 223 document IDs and contents across 17 application tables, including the **HLX Beta 01** owner membership and a published asset. Cloudflare now has the daily schedule below.

## Restore drill on December 12, 2026

The Convex snapshot of staging dev `wooden-sockeye-108` completed at 11:40:31 AM Manila time. The drill loaded the HLX backend from `7d3d40b` on a disposable local deployment bound to loopback, then imported the snapshot into empty tables. [Staging snapshots](https://dashboard.convex.dev/d/wooden-sockeye-108/settings/snapshots)

The source and restore matched on document contents and IDs for all 222 documents in 16 application tables. The restored backend returned the **HLX Beta 01** owner membership and a published asset with its original playback ID. A lookup from another project returned no asset.

## Backup cadence

`hlx-staging-convex-backup` exports Convex staging dev `wooden-sockeye-108` daily at 03:15 AM Manila time (`15 19 * * *` UTC). The Worker encrypts the export with age before writing it to private R2 bucket `hlx-staging-convex-backups`. It writes one archive per Manila calendar day under `convex/staging/`. The bucket lifecycle rule `expire-convex-staging-after-14-days` expires objects in that prefix after 14 days. [Convex backup and restore](https://docs.convex.dev/database/backup-restore) · [R2 object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

The optional [staging monitor](pilot-quickstart.md#staging-service-monitoring) checks today's object, falling back to yesterday's only when today's is absent. It compares the original snapshot timestamp to the Manila date in the key and accepts up to 24 hours plus 15 minutes for the daily export. Missing, malformed, future or stale metadata, a suspicious object size or a storage error fails the check. The relay receives only HTTP 204 or 503 through a private service binding. It has no bucket credentials. This check measures staging snapshot age. Decryptability, original media coverage and the proposed production recovery target still require separate verification.

The Worker configuration contains the public age recipient. The corresponding private identity is held at `~/.config/hlx/convex-staging-backup.agekey` on the setup machine. Keep a protected recovery copy of that identity and retain it until all archives encrypted to it have expired. The Worker uses the staging deployment key `hlx-staging-daily-backup` as its `CONVEX_DEPLOY_KEY` secret.

The archive covers Convex application documents. Recover R2 media, Firebase accounts, deployment configuration, and environment secrets from their separate recovery sources.

## Provision the backup job

For a new setup, create the private bucket and its expiration rule. Set `HLX_BACKUP_SECRET_FILE` to a file in a restricted temporary directory before creating the staging deployment key. Delete that file after deploying the Worker. The configured age recipient must match the recovery identity held by the operator.

```sh
umask 077
bunx wrangler r2 bucket create hlx-staging-convex-backups --config wrangler.staging-convex-backup.jsonc
bunx wrangler r2 bucket lifecycle add hlx-staging-convex-backups expire-convex-staging-after-14-days \
  convex/staging/ --expire-days 14 --config wrangler.staging-convex-backup.jsonc
bunx convex deployment token create hlx-staging-daily-backup \
  --deployment wooden-sockeye-108 --save-env "$HLX_BACKUP_SECRET_FILE"
bunx wrangler deploy --config wrangler.staging-convex-backup.jsonc --secrets-file "$HLX_BACKUP_SECRET_FILE"
```

## Recover from a snapshot

1. Download the chosen day's archive and decrypt it in a restricted temporary directory. Use a Manila calendar date for `HLX_BACKUP_DAY`. Delete the temporary files after verification or import.

   ```sh
   umask 077
   HLX_BACKUP_DIR=$(mktemp -d)
   bunx wrangler r2 object get "hlx-staging-convex-backups/convex/staging/$HLX_BACKUP_DAY.zip.age" \
     --config wrangler.staging-convex-backup.jsonc --remote --file "$HLX_BACKUP_DIR/staging.zip.age"
   HLX_RECOVERY_SNAPSHOT="$HLX_BACKUP_DIR/staging.zip"
   age --decrypt --identity "$HOME/.config/hlx/convex-staging-backup.agekey" \
     --output "$HLX_RECOVERY_SNAPSHOT" "$HLX_BACKUP_DIR/staging.zip.age"
   ```

2. Confirm the named destination and a code revision compatible with the snapshot. For production, obtain explicit approval for that destination before any restore. Keep the destination private. Pause writes, scheduled mutations and the media runner, isolate outbound delivery, and take an additional snapshot of the destination for rollback. Prefer an empty, isolated destination. Keep separate copies of the current media inventory and changes since the selected checkpoint.
3. For an empty destination, import without replacement and stop if any table is populated. Use the approved deployment name. For an existing destination, add `--replace` only after explicit approval for losing subsequent writes to those tables.

   ```sh
   bunx convex import --deployment "$HLX_RECOVERY_DEPLOYMENT" "$HLX_RECOVERY_SNAPSHOT"
   ```

4. Compare table counts, IDs and sample records against the archive. Reconcile memberships, API keys, invites and visibility with the independent change history. Check that the identities and storage bindings belong to the destination.
5. Apply the revocation, deletion and visibility changes before restoring any original. Verify the object checksums and stored generations. If an ETag differs, stop and reconcile the new generation against verified bytes before allowing cleanup. Regenerate missing HLS into empty locations and verify every object and the original playback ID. Never overwrite a serving prefix.
6. Confirm that revoked keys, removed memberships and deleted media remain unavailable. Compare object bytes and reservations with the limits API. Check pending jobs and delivery IDs against the independent receiver history. Keep dispatch paused until the receiver can safely acknowledge retries.
7. Test the original embed through the end in a fresh browser. Switch traffic only after the checks pass. If the application fails, route back to a compatible verified build, keep writes paused and repeat the checks. If the data is suspect, keep both destinations isolated while investigating. Record elapsed time and checkpoint age before resuming writes and workers.
