# HLX staging backup and recovery

## First scheduled encrypted backup on December 12, 2026

Cloudflare's initial test schedule stored `convex/staging/2026-12-12.zip.age` in private R2 at 2:14:51 PM Manila time. The downloaded archive decrypted successfully with the offline recovery identity and matched the original Convex export byte for byte. An import into a disposable loopback Convex instance preserved all 223 document IDs and contents across 17 application tables, including the **HLX Beta 01** owner membership and a published asset. Cloudflare now has the daily schedule below.

## Restore drill on December 12, 2026

The Convex snapshot of staging dev `wooden-sockeye-108` completed at 11:40:31 AM Manila time. The drill loaded the HLX backend from `7d3d40b` on a disposable local deployment bound to loopback, then imported the snapshot into empty tables. [Staging snapshots](https://dashboard.convex.dev/d/wooden-sockeye-108/settings/snapshots)

The source and restore matched on document contents and IDs for all 222 documents in 16 application tables. The restored backend returned the **HLX Beta 01** owner membership and a published asset with its original playback ID. A lookup from another project returned no asset.

## Backup cadence

`hlx-staging-convex-backup` exports Convex staging dev `wooden-sockeye-108` daily at 03:15 AM Manila time (`15 19 * * *` UTC). The Worker encrypts the export with age before writing it to private R2 bucket `hlx-staging-convex-backups`. It writes one archive per Manila calendar day under `convex/staging/`. The bucket lifecycle rule `expire-convex-staging-after-14-days` expires objects in that prefix after 14 days. [Convex backup and restore](https://docs.convex.dev/database/backup-restore) · [R2 object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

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

2. Confirm the named destination and a code revision compatible with the snapshot. For production, obtain explicit approval for that destination before any restore. Pause writes and the media runner during recovery, and take an additional snapshot of the destination for rollback.
3. Restore with the explicit deployment name and the approved snapshot. Replacing tables discards writes made after that snapshot in those tables.

   ```sh
   bunx convex import --deployment "$HLX_RECOVERY_DEPLOYMENT" --replace "$HLX_RECOVERY_SNAPSHOT"
   ```

4. Compare table counts and sample records against the archive. Verify membership and project isolation, a known asset's R2 objects and playback, and quota state. Reconcile any post-snapshot changes to memberships, API keys, invites, jobs, and webhook deliveries before restarting media processing and accepting writes.
