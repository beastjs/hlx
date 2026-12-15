# HLX Live

**Project channels** · Each project can have multiple named channels, with one active publisher per channel. Owners manage stream keys in the dashboard. For remote encoders, configure [encrypted RTMPS ingest](rtmps-ingest.md). The viewer and HLS feed remain local to the relay. The standalone test broadcast below works without an account.

## Run project channels

These steps run a local RTMP relay. Leave `HLX_LIVE_INGEST_URL` unset on both sides for this mode.

1. Use a development deployment with the [HLX dashboard and Firebase project access](pilot-quickstart.md) configured. Run the updated Convex functions and dashboard against the same deployment. Install the relay with `bun run live:setup` after `bun install`.
2. Generate a dedicated 32-byte random value as 64 lowercase hex characters. Store it as `HLX_LIVE_RELAY_TOKEN` on that Convex deployment and in the relay process environment. Set `HLX_LIVE_SITE_URL` on the relay to the deployment's HTTP actions origin, such as `https://your-deployment.convex.site` or `http://127.0.0.1:34411` for a local backend. Use no trailing slash. Keep the relay credential separate from the media service token and out of browser settings.
3. Run `bun run live:projects` with those two variables exported. Stop any standalone demo first. The project command does not load a default stream key.
4. As an owner, open **Project → Live channels**, enter a name and select **Create channel**. Copy the entire stream key before selecting **Done**. Use the [OBS settings below](#broadcast-from-obs) with the dashboard key. **Open local viewer** uses a stable `/watch/<playbackId>` link. Anyone with access to the local machine and link can watch.
5. **Rotate key** immediately invalidates the previous key and shows its replacement once. **Revoke key** disables publishing until the owner selects **Issue new key**. Both operations stop an active publisher. Update the encoder and reconnect to resume at the same viewer URL. Previously downloaded video may continue playing briefly.

The [channel backend](../convex/liveChannels.ts) verifies current ownership and the channel's project in the transaction. It stores a SHA-256 digest, deployment identity and revision. Project queries return public metadata only. A stale revision cannot replace a newer key. Reissue keys after restoring channels to a different deployment. Reconcile later revocations before restoring an older snapshot on the original deployment.

The [relay](../live/project.ts) authenticates each new publisher through a private callback and sends the digest to `POST /live/session`. It rechecks the connection every two seconds, even with zero viewers. Revocation or an authorization outage triggers a disconnect on the next check. If the relay cannot enforce a disconnect it shuts down. A lost relay leaves a maximum 15-second lease. A late disconnect is scoped to the previous connection ID.

## Watch a test broadcast

Use Bun on macOS or Linux (arm64 or x64) with FFmpeg, including libx264 and AAC. From the project root, install dependencies and the local relay, then start the demo.

```sh
bun install
bun run live:setup
bun run live:demo
```

Open [the live channel](http://127.0.0.1:3080) in two tabs. The test pattern and quiet tone come from a real-time FFmpeg publisher. Playback starts muted. **Copy HLS link** gives a local playback URL. The timer measures time since the relay accepted the broadcast. It does not measure viewer delay.

Stop with Ctrl+C before switching modes. [Setup](../live/setup.ts) checks the SHA-256 of the pinned [MediaMTX v1.22.1 release](https://github.com/bluenviron/mediamtx/releases/tag/v1.22.1) and extracts the binary and license under `node_modules/.cache/hlx-live`. Run it again if the project cache is cleared.

## Broadcast from OBS

1. For project channels, open **Project → Live channels**. For standalone mode, run `bun run live` and open the [standalone viewer](http://127.0.0.1:3080).
2. In **OBS → Settings → Stream**, select **Custom**. For remote publishing, select **Copy server** under **Encrypted ingest** in HLX and paste the complete `rtmps://` address into **Server**. If HLX shows **Local relay**, publishing is available only on the relay computer at `rtmp://127.0.0.1:1935/live`. Standalone mode uses that same local address.
3. Paste the **entire stream key** into **Stream Key**, including the query string. Use the dashboard key for project mode or the terminal key for standalone mode. Leave the separate authentication checkbox off. Use H.264, AAC and a one-second keyframe interval. Start with a test scene. Select **Start Streaming** and check for **Publishing** in the dashboard or playback in the local viewer.
4. Stop streaming and watch the viewer return to offline. Start again with the same key, without reloading the viewer. Restarting the standalone command rotates its key. Project keys persist across restarts.

Keep the key out of screenshots and logs. The demo uses a disposable key visible in the local FFmpeg command line. Anyone on the relay machine with the playback ID can watch. Only the RTMPS listener is intended for remote access.

## How it works

| Endpoint | Responsibility |
| --- | --- |
| RTMPS (configured TCP port) | In encrypted mode, the relay accepts only TLS connections and checks project keys. This replaces the plaintext listener. |
| RTMP 1935 | [MediaMTX](../live/relay.ts) accepts one publisher per `live/<playbackId>` in project mode or one on `live/main` in standalone mode. |
| HLS 8888 | The relay repackages the source into a rolling seven-segment fMP4 window in memory. The encoder supplies the quality and keyframe cadence. |
| Control API 9997 | The [Bun server](../live/server.ts) uses a separate credential to read readiness. The viewer gets only the session start time and HLS URL. |
| HTTP 3080 | The [viewer](../live/viewer.ts) uses the same Video.js HLS adapter and stall monitor as the VOD player. It replaces the player when a new session starts. |

The prototype is independent of the upload queue, completed-asset records and public VOD cache. A live playlist changes continuously. Reusing the VOD cache lifetime of 60 seconds would leave viewers behind the rolling window. See the MediaMTX [OBS guide](https://mediamtx.org/docs/publish/obs-studio), [authentication guide](https://mediamtx.org/docs/features/authentication) and [configuration reference](https://mediamtx.org/docs/references/configuration-file).

## Verification

On December 14, 2026, a local Convex deployment and two FFmpeg publishers verified concurrent project channels. Rotation disconnected the first publisher, the old key failed and Chrome resumed on the replacement at the same URL. Revocation stopped the replacement and refused reconnection while the other channel stayed online. A Chrome component test used a simulated owner identity to verify creation, one-time display, rotation, revocation, reissue and phone layout. Hosted sign-in and external streaming remain untested.

Stop the local server and run `bun run live:smoke` with Chrome installed. The [test](../live/smoke.ts) starts its own relay and synthetic publisher. It checks an invalid key, an early viewer, refusal of a competing publisher, a second viewer at phone width, a moving playlist without an end marker, disconnect and playback on a new session in both browsers. It closes the browsers and relay afterward. The lightweight relay settings tests run with `bun run test:media`.

On December 14, 2026, the first local run reached two seconds of Chrome playback 5.328 seconds after starting FFmpeg. The HLS media sequence advanced and both viewers resumed without a reload. This is a startup observation for one local test. OBS, Safari, internet delivery, sustained load and end-to-end latency still need verification.

## Path to a hosted live service

1. **Project channels and keys.** Verified locally. Repeat the [project workflow](#run-project-channels) against staging with separate owners before onboarding a broadcaster.
2. **Staging ingest.** Follow the [RTMPS runbook](rtmps-ingest.md) to verify the public route and certificate. Rehearse an OBS broadcast from another network, disconnect, reconnect, key rotation and service restart.
3. **Viewer delivery.** Add a live embed with waiting, playing, reconnecting and ended states. Use HTTPS, bypass caching for moving playlists and isolate immutable segment names by session. Test late joins and reconnects in Chrome and Safari. Measure camera-to-screen delay with a clock visible at the source. Choose standard HLS, low-latency HLS or WebRTC against the actual delay requirement.
4. **Pilot operations.** Measure concurrent viewers, bitrate, egress, stalls and dropped publishers. Set project limits, alert on missing media or stalled playlists, and rehearse an outage. Add adaptive renditions after measuring encoder capacity. Offer recording as an explicit option that hands a finished recording to the existing VOD pipeline.
5. **First event.** Run a private rehearsal at the expected audience size and duration. Agree on latency and reliability targets, rehearse the fallback and invite one broadcaster before expanding.
