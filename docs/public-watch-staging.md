# HLX staging: public live watch link

This is a short, opt-in rehearsal for **one** test channel. OBS still publishes to the existing RTMPS endpoint. Viewers open an HTTPS page in a browser and do not need Tailscale, SSH, a stream key or an account. Do not select a private channel or use customer footage. Anyone with the resulting link can watch until the public origin or tunnel is stopped.

## Start the loopback watch origin

1. Leave the staging RTMPS relay service running on Linux. Its viewer and HLS ports must remain bound to loopback. Install the reviewed release, or copy the updated `live/public-watch.ts` and `live/viewer.ts` into a rehearsal release containing the existing relay dependencies, HTML and fonts. This is a separate process and does not require a relay restart or a hosted dashboard redeploy.
2. In the hosted staging dashboard, find **OBS rehearsal** and copy the 32-character **playback ID**, not the password-bearing stream key. On Linux, from the updated release:

   ```sh
   HLX_LIVE_PUBLIC_PLAYBACK_ID=YOUR_PLAYBACK_ID bun --no-env-file live/public-watch.ts
   ```

   Confirm it reports loopback port 3081. Missing or invalid IDs prevent startup. No tunnel starts automatically. The public origin serves only the selected watch page, its status, and its HLS files. Other channel IDs, private relay APIs, and publishing routes are not exposed.
3. Confirm it locally via `http://127.0.0.1:3081/watch/YOUR_PLAYBACK_ID` on Linux, or temporarily SSH-forward just port 3081 to your Mac.

## Make it reachable for the test

1. In a separate Linux terminal, run `cloudflared tunnel --url http://127.0.0.1:3081` for a temporary [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/). If an existing tunnel configuration prevents this, leave the VOD connector alone; use a separate, explicitly configured watch tunnel instead. Never point the public viewer tunnel at ports 3080, 8443, 8888 or 9997.
2. Open `https://<printed-host>.trycloudflare.com/watch/YOUR_PLAYBACK_ID` from a browser on a different network. Confirm the page reports **Offline** before a broadcast. Publish a disposable test scene in OBS; confirm the page changes to **Live** and the video advances. Stop OBS and confirm the page returns to **Offline**. Test phone and desktop playback. Live responses use `Cache-Control: no-store`; do not add a cache rule that overrides it.
3. Stop the public watch tunnel and confirm the external link no longer loads. Stop the watch process, revoke the disposable stream key, and close the separate RTMPS Funnel when finished. Verify Funnel has no active configuration. Do not stop or reconfigure any VOD services.

A Quick Tunnel has a temporary URL and is for tests only. A stable staging URL needs its own named HTTP tunnel and DNS hostname. Before production, design explicit per-channel publish/unpublish, viewer-access rules, load limits, monitoring and playback delivery independently of ingest.
