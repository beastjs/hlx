#!/usr/bin/env bash
# Run unprivileged on the Linux host after the production connector starts.
# This checks the connector to Cloudflare, independent of public DNS.
set -euo pipefail

unit=hlx-media-tunnel-production.service
metrics=127.0.0.1:20251
fail() { echo "$*" >&2; exit 1; }
property() { systemctl show "$unit" --property="$1" --value; }
status() { curl -q --noproxy '*' --silent --show-error --max-time 5 -o /dev/null -w '%{http_code}' "http://$1"; }

systemctl is-active --quiet hlx-media-production.service || fail 'Production runner is inactive'
systemctl is-active --quiet "$unit" || fail 'Production connector is inactive'
invocation=$(property InvocationID)
[[ -n $invocation && $(property NeedDaemonReload) == no ]] || fail 'Expected the current systemd unit'
[[ $(property DynamicUser) == yes && $(property User) == hlx-tunnel-prod ]] || fail 'Unexpected connector identity'
[[ $(property NoNewPrivileges) == yes && $(property ProtectSystem) == strict ]] || fail 'Missing service protection'
[[ $(property ProtectHome) == yes && $(property PrivateTmp) == yes ]] || fail 'Missing directory isolation'
[[ -z $(property EnvironmentFiles) ]] || fail 'Connector must not load runner settings'
[[ $(stat -c '%u:%g:%a' /etc/hlx-production) == 0:0:700 ]] || fail 'Unexpected configuration directory permissions'
[[ $(ss -H -ltn 'sport = :20251' | awk '{print $4}') == "$metrics" ]] || fail 'Unexpected connector metrics listener'
[[ $(status 127.0.0.1:3051/internal/health) == 204 ]] || fail 'Production runner failed health check'
[[ $(status "$metrics/ready") == 200 ]] || fail 'Connector is not ready'
connections=$(curl -q --noproxy '*' --fail --silent --show-error --max-time 5 "http://$metrics/metrics" |
  awk '$1 == "cloudflared_tunnel_ha_connections" { print $2 }')
[[ $connections =~ ^[1-9][0-9]*$ ]] || fail 'No active Cloudflare connections'
[[ $(property InvocationID) == "$invocation" ]] || fail 'Connector restarted during verification'
echo "Production connector is ready with $connections active connections."
