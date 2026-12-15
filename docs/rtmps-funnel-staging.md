# HLX livestream: staging rollout with Tailscale Funnel

**Scope:** staging dashboard and staging RTMPS relay only. Do not deploy the production Worker, production Convex, video-on-demand media Worker, or VOD runner. The [direct public ingest runbook](rtmps-ingest.md) is a separate option; this rehearsal does not need its router port-forwarding steps.

## Checkpoint

- [x] Local browser and encrypted-ingest smoke tests passed.
- [x] Live Channels backend is on staging Convex `wooden-sockeye-108`. A dedicated relay token and ingest URL were configured without putting the token into browser code.
- [x] Tested OBS ingest and private HLS playback using the updated local dashboard. Stopped the stream, revoked the rehearsal key, and confirmed Funnel reported `no serve config`.
- [ ] Deploy the updated dashboard to the existing staging site.
- [ ] Start the relay as a Linux user service; prove it stays up independently of SSH.
- [ ] Rehearse OBS from a separate network without Tailscale on the publishing device.

| Component                    | Staging value                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| Existing dashboard           | `https://hlx.phtn458.workers.dev` (Worker `hlx`, Wrangler default environment)       |
| Firebase                     | `hlx-1202`                                                                           |
| Convex client / relay site   | `https://wooden-sockeye-108.convex.cloud` / `https://wooden-sockeye-108.convex.site` |
| VOD media origin (unchanged) | `https://hlx-media-staging.phtn458.workers.dev`                                      |
| OBS server                   | `rtmps://phtn.tail2b316c.ts.net:443/live`                                            |
| Relay                        | `127.0.0.1:8443` on Linux; viewer, HLS and control stay on loopback                  |

## 1. Dry-run and publish the staging dashboard

Review and record the exact revision to ship, including the new Live Channels components and referenced assets. Do not include local archives, tokens, private keys, or environment files in the revision. Record the current active staging Worker version ID in Cloudflare before updating it.

On the Mac, from the HLX repo, with the staging Firebase public web configuration loaded:

```sh
cd ~/Code/hlx
export PUBLIC_CONVEX_URL=https://wooden-sockeye-108.convex.cloud
export PUBLIC_HLX_MEDIA_ORIGIN=https://hlx-media-staging.phtn458.workers.dev
bun run check &&
  bun run test:convex &&
  bun run test:media &&
  bun run test:docs &&
  bunx --no-install wrangler deploy --env '' --dry-run
```

Confirm that Wrangler targets **`hlx`** and uses **`dist/`**, and that the build uses the staging Convex, Firebase and media settings above. In this repository, **`--env staging` targets a different Worker**; `--env production` is out of scope. When the dry run is approved, publish the same build with `bunx --no-install wrangler deploy --env ''`.

Sign in to the hosted staging site as an owner, open a disposable pilot project and confirm **Live channels** appears with the expected OBS server. Check that an existing staging video and public embed still play. Do not use the monitor or staging playback probe projects for livestream tests. See [dashboard deployment](p07-deployment.md).

## 2. Install and verify the Linux relay service

Use the [user service](../infra/hlx-live-staging.service) and [environment template](../infra/live-staging.env.example). The rehearsal files were unpacked into `~/.local/share/hlx-live/releases/funnel.l2AjLL`. Prepare or copy a release matching the reviewed revision and verify MediaMTX is installed there. The unit expects Bun at `~/.bun/bin/bun` and the release to be available through `~/.local/share/hlx-live/current`. On a first install, link `current` to the verified release. If it already exists, record where it points before changing it.

Create `~/.config/hlx/live-staging.env` as the Linux service user with mode `0600`, outside the checkout. Set these values, replacing the home path and token placeholder locally:

```dotenv
HLX_LIVE_SITE_URL=https://wooden-sockeye-108.convex.site
HLX_LIVE_INGEST_URL=rtmps://phtn.tail2b316c.ts.net:443/live
HLX_LIVE_RTMPS_BIND=127.0.0.1:8443
HLX_LIVE_TLS_CERT=/home/plutarch/.config/hlx/live.crt
HLX_LIVE_TLS_KEY=/home/plutarch/.config/hlx/live.key
HLX_LIVE_RELAY_TOKEN=<same value as staging Convex>
```

The token is already in the owner-only file `~/.config/hlx/live-relay.token` from the rehearsal. Copy its value locally without printing or sharing it. Ensure the service user can read the private key and no other users can. Confirm the certificate matches the Funnel hostname and is still valid.

With any foreground rehearsal relay stopped, run on Linux:

```sh
cd ~/.local/share/hlx-live/current
install -Dm644 infra/hlx-live-staging.service ~/.config/systemd/user/hlx-live-staging.service
systemctl --user daemon-reload
systemctl --user start hlx-live-staging
systemctl --user is-active hlx-live-staging
journalctl --user -u hlx-live-staging -n 20 --no-pager
```

Require `active` and `RTMPS listener verified`. Keep Funnel off for this check. If the service must survive logout or reboot, confirm user lingering with the operator, enable the unit only if wanted, and verify it after an intentional restart. Plan certificate renewal before leaving this running long-term.

## 3. Rehearse from a different network

1. With the Linux service healthy, turn on only ingest in a foreground SSH session: `sudo tailscale funnel --tcp=443 tcp://127.0.0.1:8443`. Wait for **Available on the internet**. Keep the operator SSH connection on the current network; use a second device or a genuinely separate connection for OBS. Disconnect Tailscale on the publishing device if installed.
2. Create a disposable key in **Live channels**. In OBS choose **Custom**, enter the staging OBS server from the table, and paste the full stream key separately. Leave **Use authentication** unchecked. Use a test scene, not customer footage. Verify **Publishing** in the dashboard.
3. Verify playback through a private SSH port forward, not Funnel. From the viewing Mac, use `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:3080:127.0.0.1:3080 -L 127.0.0.1:8888:127.0.0.1:8888 plutarch@192.168.1.15`. In the browser open `http://127.0.0.1:3080/watch/PLAYBACK_ID` with the channel's playback ID, not its key.
4. Revoke the test key **while** publishing. Verify OBS disconnects, the viewer returns to Offline, and the revoked key cannot reconnect. Record the revision, test network, timestamps and result. Keep keys out of screenshots and logs.
5. Stop OBS and close Funnel with Ctrl+C. Run `tailscale funnel status` on Linux and require no public listener. If the mapping remains, turn it off explicitly: `sudo tailscale funnel --tcp=443 tcp://127.0.0.1:8443 off`. Close the viewer tunnel. Stop the relay as well if no further testing is scheduled.

### If playback reconnects while OBS is still publishing

If the relay journal reports `unable to extract DTS: too many reordered frames`, turn off **Use B-frames** in OBS under **Settings → Output → Streaming**. If using x264, set `bframes=0` in **x264 Options** instead. Apply the change with streaming stopped, then restart OBS and check that playback and the relay journal stay stable. This was the working setting for the staging rehearsal; leave the other encoder settings unchanged for the comparison.

## Rollback

- **Dashboard regression:** use the recorded previous version ID: `bunx --no-install wrangler rollback <previous-version-id> --env ''`. Verify the old dashboard and an existing embed. Do not roll back the media Worker as part of this.
- **Relay or ingest problem:** close Funnel first and verify no public listener. Stop `hlx-live-staging` with `systemctl --user stop hlx-live-staging`; restore the previous `current` release if one exists. Revoke the disposable key. Leave the staging VOD path untouched.
- **Before inviting outside teams:** set and test capacity limits and verify recovery from brief backend outages and a relay restart. A successful short rehearsal is not a load test.

```zsh
cd "$HOME/.local/share/hlx-live/releases/funnel.l2AjLL" &&
HLX_LIVE_PUBLIC_PLAYBACK_ID="$playback_id" bun --no-env-file live/public-watch.ts
```
