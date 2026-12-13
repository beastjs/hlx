#!/usr/bin/env bash
# Verify unit syntax and dependencies without installing units or starting services.
set -euo pipefail
root=$(mktemp -d)
trap 'rm -r -- "$root"' EXIT
units="$root/etc/systemd/system"
mkdir -p "$units" "$root/opt/hlx-production/bin" "$root/usr/bin"
cp infra/hlx-media{,-tunnel}-production.service "$units/"
cp /usr/lib/systemd/system/{basic,sysinit,sockets,shutdown,network-online,multi-user}.target "$units/"

# The verifier checks executable paths, so provide inert stand-ins in the test root.
for binary in "$root/opt/hlx-production/bin/"{bun,cloudflared} "$root/usr/bin/curl"; do
  cp /usr/bin/true "$binary"
done
systemd-analyze verify --root="$root" --generators=no --man=no \
  hlx-media-production.service hlx-media-tunnel-production.service
