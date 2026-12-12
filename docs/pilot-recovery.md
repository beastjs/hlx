# HLX staging backup and recovery

## Restore drill on December 12, 2026

The Convex snapshot of staging dev `wooden-sockeye-108` completed at 11:40:31 AM Manila time. The drill loaded the HLX backend from `7d3d40b` on a disposable local deployment bound to loopback, then imported the snapshot into empty tables. [Staging snapshots](https://dashboard.convex.dev/d/wooden-sockeye-108/settings/snapshots)

The source and restore matched on document contents and IDs for all 222 documents in 16 application tables. The restored backend returned the **HLX Beta 01** owner membership and a published asset with its original playback ID. A lookup from another project returned no asset.

## Backup cadence

For the beta, target at most 24 hours of Convex data loss by taking a daily export and keeping 14 days of encrypted copies in a restricted backup location controlled by HLX. Convex keeps manual snapshots for seven days. Use a restricted temporary directory for CLI downloads and remove plaintext copies after verification. [Convex backup and restore](https://docs.convex.dev/database/backup-restore)

```sh
umask 077
bunx convex export --deployment wooden-sockeye-108 --path "$HLX_BACKUP_DIR/hlx-staging-$(date -u +%Y%m%dT%H%M%SZ).zip"
```

The archive covers Convex application documents. Keep separate recovery sources for R2 media, Firebase accounts, deployment configuration, and environment secrets.

## Recover from a snapshot

1. Confirm the named destination and a code revision compatible with the snapshot. For production, obtain explicit approval for that destination before any restore. Pause writes and the media runner during recovery, and take an additional snapshot of the destination for rollback.
2. Restore with the explicit deployment name and the approved snapshot. Replacing tables discards writes made after that snapshot in those tables.

   ```sh
   bunx convex import --deployment "$HLX_RECOVERY_DEPLOYMENT" --replace "$HLX_RECOVERY_SNAPSHOT"
   ```

3. Compare table counts and sample records against the archive. Verify membership and project isolation, a known asset's R2 objects and playback, and quota state. Reconcile any post-snapshot changes to memberships, API keys, invites, jobs, and webhook deliveries before restarting media processing and accepting writes.
