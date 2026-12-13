# Staging capacity rehearsal

**December 13, 2026 · Hold new invitations.** A short video queued behind a long one crossed the five-minute stall threshold. The subsequent [playback fix](pilot-acceptance.md#playback-reliability-staging-verification) passed single and paired Chrome checks. The updated runner passed a [local rehearsal](#local-runner-rehearsal). Schedule long uploads separately until processing and cleanup pass the mixed workload on staging.

The test ran against the staging dashboard, media Worker, Linux runner and [Convex development deployment](https://dashboard.convex.dev/d/wooden-sockeye-108/logs) after the upload expiry milestone (`75b730d`). No production traffic or customer videos were used. Two isolated projects started empty with no webhook endpoints and the normal project limits. All times below use the Manila time zone.

## Workload and results

Two simultaneous 24-second uploads established the baseline. We published A's video for Chrome and kept B's video for a deletion test. While two viewers played A, we started a 29-minute 50-second upload in A and another short upload in B. Both sent their first 8 MiB concurrently. We held B's last part until A was processing, then deleted B's first video.

| Project and asset | Queue | Upload complete to ready | Attempts |
| --- | ---: | ---: | ---: |
| B · short baseline | 2.028 s | 37.268 s | 1 |
| A · short baseline | 37.838 s | 75.307 s | 1 |
| A · 29 min 50 s under load | 0.518 s | 423.233 s | 1 |
| B · 24 s under load | 418.167 s | 440.649 s | 1 |

Queue time runs from the upload's `completedAt` to the first transcode job's `startedAt`. Readiness uses the same starting point and the asset's `readyAt`. Both exclude client transfer. One setup request hit the client's 30-second timeout. Both baseline encodes completed on their first attempt, and the harness resumed from the existing assets.

A's long transfer took 21.714 seconds including session creation. B's short transfer took 31.747 seconds including the deliberate wait. Both returned 201. After encoding, each owner could read the first and last private HLS segments from the first rendition. Requests for the other project's asset returned 404.

### Queue and cleanup

B's delete returned 204 in 648 ms. The next read returned 404, but the 30 output objects remained while A was processing. The staging runner wrote individual HLS files sequentially. For A, R2 showed 6 output objects at 01:11:53, 464 at 01:15:12 and 899 at completion, including 895 media segments. The runner handled the next jobs in this order.

| Time | Observation |
| --- | --- |
| 01:11:16 | A's long encode started. |
| 01:11:25 | B's second video entered the queue. |
| 01:11:26 | B deleted its first video. |
| 01:17:10 | Convex raised the stalled-encode alert for B. |
| 01:18:19 | A became ready. |
| 01:18:23 | B's cleanup completed 416.945 seconds after deletion. |
| 01:18:24 | B's second encode started and the alert cleared. |
| 01:18:46 | B became ready after 22.482 seconds of processing. |

After the playback checks, deleting the two remaining short videos took 4.449 and 7.618 seconds through cleanup. The long video's 899 output objects and source took 123.990 seconds. All four cleanup jobs succeeded on their first attempt. At 01:21:17 both projects had empty libraries, zero open multipart uploads, zero original and output objects, zero reserved or used bytes and no active alerts. The new capacity project remains available for repeat runs.

### Playback

Chrome 158.0.8127.108 opened the staging embed in separate browser contexts. The first two viewers started before the mixed uploads. Later runs used repeated loads of the same public video. Each attempt had a 15-second limit without forward progress.

| Test | Attempts | Result |
| --- | ---: | --- |
| Initial paired viewers | 6 | One player error at 15.398 s during upload. Five stopped near 23.986 s. |
| Paired viewers with native video inspection | 8 | All stopped near 23.986 s. |
| Single viewer | 2 | Both stopped at the same point. |
| Two rounds of the committed Chrome probe | 4 | All stalled. All 68 media responses returned HTTP 200. |

None of these 20 attempts signalled `ended`. One additional navigation interrupted during the change of probes is excluded. The native video reported a duration of 24.066666 seconds and a buffered end of 24.023219 seconds. A separate single-viewer control serving the same HLS files from local copies reproduced the stall. Live network delivery is unnecessary to reproduce that symptom. The cause of the earlier mid-video error is unconfirmed.

The project's player error count stayed at zero during this run. At that point only private previews reported errors. [Public reporting](p02-foundation.md#playback-errors) now covers player errors, lookup failures and prolonged stalls. Keep browser checks for playback completion.

### Storage checks and Convex

We timed authenticated `GET /v1/limits` responses through the public media API from the client. This includes transport, identity checks, the quota snapshot and R2 listings. We sampled both projects concurrently, waiting 12 seconds between pairs under load. Percentiles use nearest rank.

| Phase | Requests | Median | p95 | Maximum |
| --- | ---: | ---: | ---: | ---: |
| Empty projects | 6 | 948 ms | 2,009 ms | 2,009 ms |
| Mixed workload, both projects | 74 | 876 ms | 1,195 ms | 1,362 ms |
| A only, up to 929 output objects | 37 | 1,040 ms | 1,252 ms | 1,362 ms |
| B only | 37 | 800 ms | 943 ms | 1,082 ms |
| Verification and teardown | 22 | 838 ms | 1,230 ms | 1,702 ms |

All 74 mixed-workload checks succeeded. During the mixed workload, the largest rolling p95 across 20 checks was 1,252 ms. No project crossed the 1,000-object page boundary in an output listing.

Between 01:08:44 and 01:18:52 the deployment-wide Convex stream contained 3,646 completion records, zero function errors and zero HTTP action responses of 400 or higher. There were 21 automatic conflict retries for `mediaAssets:recordPlayback` and 306 non-retry completions for that mutation. No other function retried. The 72-hour Insights view showed four retried calls on `mediaPlaybackDaily` both before and immediately after the run. These windows and units differ. The live count measures retry attempts, not distinct failed requests.

## Local runner rehearsal

On December 13, 2026, we repeated the workload with a local macOS runner, FFmpeg, the built dashboard and a disposable local Convex deployment. Two new projects used separate API keys and isolated prefixes in both staging R2 buckets. The staging Linux runner, public Worker, tunnel and hosted Convex deployment were outside this test.

The [runner](../media/container.ts) now has two encode slots and a separate cleanup slot. The [worker](../media/worker.ts) limits each job to eight concurrent object writes or deletes. A failed batch stops taking new objects and waits for outstanding requests. An uncertain write keeps its reservation until a later cleanup. Both job types renew their leases every ten seconds.

| Project and asset | Queue | Upload complete to ready | Delete to cleanup |
| --- | ---: | ---: | ---: |
| B · short baseline | 1.974 s | 10.311 s | 2.523 s |
| A · short baseline | 1.243 s | 10.837 s | 1.263 s |
| A · 29 min 50 s under load | 0.969 s | 62.205 s | 20.108 s |
| B · 24 s under load | 1.624 s | 10.425 s | 3.192 s |

B deleted its baseline video while A's long encode was running. The next read returned 404. B's cleanup and second encode both finished before A was ready. We deleted the other three assets together after playback checks. All four encodes and all four cleanups completed on the first attempt.

- Chrome 158 completed two paired rounds and one single play. All five plays reached `ended` at 24.067 seconds with no stalls, player errors or failed media requests. The first pair started before the mixed uploads.
- Each owner could read the first and last segments of the first private rendition. Cross-project asset reads returned 404 for all four assets.
- From the start of the mixed uploads through private playback verification, 58 authenticated limits checks succeeded over localhost. Median latency was 217 ms, p95 was 445 ms and the highest rolling p95 over 20 requests was 455 ms.
- The available local Convex log sample covered 12:31:03–12:32:10 Manila time. Its 1,013 completions showed no errors or conflict retries. The sample excludes the start of the workload and final cleanup.
- Both libraries ended empty with no alerts, open multipart uploads, stored objects or reserved bytes. We revoked both temporary keys.

The host and network paths differ between runs. Repeat the [staging rehearsal](#repeat-the-rehearsal) before changing the invitation limit.

## Invitation criteria

The original staging runner handled one cleanup and one encode in sequence. Two simultaneous short transfers worked in this sample. Treat that as the tested ceiling for supervised rehearsals. The follow-up playback check covered up to two viewers. This run exercised the duration limit with one rendition. It cannot establish throughput for 2 GB files, long 1080p sources, larger libraries or more viewers.

The five-minute queue threshold follows the [existing alert scan](../convex/mediaAlerts.ts). The remaining thresholds are proposed operating limits. Operators decide when to pause invitations.

| Signal | Pause invitations when |
| --- | --- |
| Queue or cleanup | A video waits five minutes to start, or deleted media still occupies storage after five minutes. |
| Readiness | A 24-second reference clip takes over two minutes from upload completion to ready, or any encode exhausts its retries. |
| Playback | A viewer sees a player error, stops progressing for 15 seconds, or fails to reach `ended`. Check both cold and repeated loads. |
| Storage checks | The 95th percentile of the last 20 authenticated limits requests exceeds two seconds, or a request times out. |
| Backend | An unresolved function failure, exhausted write conflict, cross-project read or leaked reservation appears. Investigate automatic retries separately. |

Repeat the two-project test after resolving the failures. Verify complete playback with one and two viewers, normal cleanup under load and no active alerts before opening another invitation. Keep production isolation and recovery as separate [release requirements](v1-release-plan.md).

## Repeat the rehearsal

1. Choose two disposable staging projects with no webhook endpoints. Check both libraries, outstanding jobs and storage. Verify the target is `wooden-sockeye-108` and capture `bunx convex insights --deployment wooden-sockeye-108 --json` before and after. Start `bunx convex logs --deployment wooden-sockeye-108 --history 50 --success --jsonl` in a separate terminal. Filter locally by timestamps, `error`, `occInfo` and `willRetry`. Keep raw logs and credentials outside the repository.
2. Use a 24-second 1280×720 MP4 with 30 fps H.264 and AAC audio (13,222,421 bytes here). Generate the single-rendition long input with FFmpeg. Our file was 27,110,429 bytes.

   ```sh
   ffmpeg -f lavfi -i testsrc=size=640x360:rate=12 -t 1790 \
     -c:v libx264 -preset veryfast -pix_fmt yuv420p -b:v 120k \
     -threads 3 -movflags +faststart long.mp4
   ```

3. Follow the [upload protocol](p02-foundation.md#media-endpoints) in the order above. As soon as the two upload sessions exist, run the read-only sampler with their asset IDs. Start another sampler for the second pair. It reads only staging using the signed-in Convex CLI. Output numbers correspond to argument order. Run until both deletions finish or press Ctrl+C. A null queue time means the first running lease was missed or hasn't started yet. The runner clears the timestamp at completion.

   ```sh
   bun run pilot:timing "$ASSET_A" "$ASSET_B"
   ```

4. Publish only A's short test video. Use the returned playback ID and installed Chrome to run one or two viewers in independent contexts. The last argument selects one to five rounds. Begin the mixed uploads once both viewers start playing. The command prints one JSON result per viewer per round and exits nonzero on a failed run. It requires an actual `ended` event near the reported duration. Review waiting events and failed requests even when the player recovers. Use a short reference video because each play has a 90-second budget.

   ```sh
   bun run pilot:playback "$PLAYBACK_ID" 2 2
   bun run pilot:playback "$PLAYBACK_ID" 1 1
   ```

5. Time authenticated `GET /v1/limits` requests for both projects before uploads, during processing and during cleanup. Verify that the deleted asset immediately returns 404. Measure the cleanup job's successful completion separately. Confirm the other project gets 404 for each new asset and read the first and last private HLS segments as its owner.
6. Delete only the rehearsal assets. Verify zero open multipart uploads, zero source and output objects, no active alerts and zero storage usage for each project. Revoke any temporary keys. Hourly upload starts remain counted.
