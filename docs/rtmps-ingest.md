# Encrypted publishing to HLX

The staging target is `rtmps://hlx-live-staging.livesnapsnow.com:443/live`. Treat it as a proposed address until the off-network checks below pass. Only publish traffic crosses this boundary. HLS, the viewer, the authorization callback and the control API stay on loopback.

## Rehearse without public DNS

Run `bun install`, `bun run live:setup` and `bun run live:smoke:rtmps` on macOS or Linux with OpenSSL and FFmpeg (H.264 and AAC). Stop other HLX live relays first. The test generates a temporary CA, serves TLS on 127.0.0.1 port 8443, rejects untrusted TLS, plaintext and an invalid key, decodes HLS and tests revocation and reconnect. It uses a simulated session authority. It never installs the CA in the system trust store.

The December 14, 2026 LAN rehearsal used a separate Linux relay, a Mac FFmpeg publisher, a temporary certificate and an isolated Convex backend with a simulated owner. The dashboard query reported an active channel. The Mac decoded ten video frames over a private SSH forward. Owner revocation disconnected the publisher and the old key failed on reconnect. This exercise did not verify public access or OBS.

## Prepare the public route

1. Reserve the runner's LAN address. Forward **TCP 443** on the internet-facing router to **192.168.1.15 TCP 8443**. Permit only the required inbound port on the runner. Keep 1935, 3080, 8888 and 9997 private. Check that the router's WAN address matches the public IPv4 and that upstream NAT or filtering does not block incoming connections.
2. With a temporary listener on the runner, confirm from a different network that the expected listener answers. A local connection alone cannot verify this route. If verification fails, stop here and check the forwarding rule, WAN interface, router management port and upstream connectivity.
3. Create a **DNS-only** A record for the staging host pointing to the verified public IPv4. This publishes the origin IP. Keep it current if the address changes. Add an AAAA record only with a tested IPv6 route. Preserve the existing HTTP tunnels for VOD. Standard OBS needs a direct TCP path. [Cloudflare Tunnel's TCP mode](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/) requires client software.
4. Obtain a publicly trusted certificate for the ingest hostname. Use DNS validation or [TLS-ALPN-01](https://letsencrypt.org/docs/challenge-types/) on public 443 while the relay is stopped. Install the full chain (leaf first) and matching PEM key outside the checkout. Restrict the key and environment file to the service user with mode 0600.

## Bring up the staging service

Use the staging HLX project and its Firebase configuration. Keep the relay token separate from the media service credentials. The relay needs no R2, Firebase admin or Convex deployment keys.

1. Place a release under `~/.local/share/hlx-live/releases/` on Linux. Include `package.json`, `bun.lock`, `live/`, `src/fonts/`, `src/lib/playback-monitor.ts` and `infra/hlx-live-staging.service`. In that directory run `bun install --production --ignore-scripts --frozen-lockfile`, then `bun run live:setup`. Point `~/.local/share/hlx-live/current` at the verified release.
2. Prepare `~/.config/hlx/live-staging.env` from the [environment template](../infra/live-staging.env.example). Set `HLX_LIVE_RTMPS_BIND=192.168.1.15:8443` and absolute certificate and key paths. Generate a fresh 32-byte random token as 64 lowercase hex characters and store it privately as `HLX_LIVE_RELAY_TOKEN`. Keep the site URL at `https://wooden-sockeye-108.convex.site`.
3. Deploy the updated functions to staging. Set the same `HLX_LIVE_RELAY_TOKEN` and `HLX_LIVE_INGEST_URL` on that Convex deployment. The URL must match byte for byte, including the explicit port and `/live`. Never put the token in a client build. The relay verifies the endpoint at startup and on every session request.
4. Install the [systemd user unit](../infra/hlx-live-staging.service) as the runner user. The unit uses Bun at `~/.bun/bin/bun` and requires user lingering to stay up after logout.

```sh
cd ~/.local/share/hlx-live/current
install -Dm644 infra/hlx-live-staging.service ~/.config/systemd/user/hlx-live-staging.service
systemctl --user daemon-reload
systemctl --user enable --now hlx-live-staging
journalctl --user -u hlx-live-staging -n 20 --no-pager
```

Look for `RTMPS listener verified`. This verifies the locally served certificate and hostname. With the same variables exported, `bun run live:rtmps` runs in the foreground. Run only one instance. Startup fails on invalid credentials, an endpoint mismatch, an untrusted chain or an invalid key.

## Verify before inviting broadcasters

From outside the runner's network, check the actual certificate chain and hostname.

```sh
host=hlx-live-staging.livesnapsnow.com
openssl s_client -connect "$host:443" -servername "$host" -verify_hostname "$host" -verify_return_error -brief </dev/null
```

Require successful certificate verification. Publish the matching staging dashboard and use [OBS with a disposable project channel](live-streaming.md#broadcast-from-obs) from a different network. Confirm **Publishing**, then decode video on the runner with `ffmpeg -i "http://127.0.0.1:8888/live/$PLAYBACK_ID/index.m3u8" -frames:v 10 -f null -`. Use the channel's playback ID only. Rotate the key, verify disconnection and rejection of the old key, reconnect with the replacement and revoke it. Rehearse a service restart. Never log or share an encoder URL containing a key.

## Renewal and rollback

Automate renewal before expiry. Install the renewed chain and key with the same permissions. Schedule `systemctl --user restart hlx-live-staging` as the service user in the renewal hook and repeat the external certificate check. A restart interrupts active publishers. DNS validation avoids competing with the running relay for the port.

To roll back, run `systemctl --user disable --now hlx-live-staging`, remove the staging relay token from Convex, clear the staging ingest URL and withdraw the dedicated DNS record. Remove the dedicated forward and firewall rule if retiring this route. Revoke rehearsal keys. Leave VOD services and tunnels in place.
