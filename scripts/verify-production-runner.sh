#!/usr/bin/env bash
# Run unprivileged on the Linux host. No secrets or public routes are needed.
set -euo pipefail

unit=hlx-media-production.service
origin=https://hlx-media-production.phtn458.workers.dev
staging=https://hlx-media-staging.phtn458.workers.dev
port=3051

fail() { echo "$*" >&2; exit 1; }
property() { systemctl show "$unit" --property="$1" --value; }
check() {
  local expected=$1 path=$2 status
  shift 2
  status=$(curl -q --noproxy '*' --silent --show-error --max-time 15 -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:$port$path" "$@")
  [[ $status == "$expected" ]] || fail "Port $port $path returned $status, expected $expected"
}

[[ $# == 0 || ( $# == 1 && $1 == --before-tunnel ) ]] || fail 'Usage: verify-production-runner.sh [--before-tunnel]'
systemctl is-active --quiet "$unit" || fail "$unit is inactive"
invocation=$(property InvocationID)
[[ -n $invocation && $(property NeedDaemonReload) == no ]] || fail 'Expected a running service with its current unit loaded'
[[ $(property DynamicUser) == yes && $(property User) == hlx-media-prod ]] || fail 'Unexpected service identity'
[[ $(property WorkingDirectory) == /opt/hlx-production/current ]] || fail 'Unexpected release directory'
[[ $(property EnvironmentFiles) == '/etc/hlx-production/media.env (ignore_errors=no)' ]] || fail 'Unexpected environment file'
[[ $(property UMask) == 0077 ]] || fail 'Unexpected service umask'
[[ $(property NoNewPrivileges) == yes && $(property ProtectSystem) == strict ]] || fail 'Missing service protection'
[[ $(property ProtectHome) == yes && $(property PrivateTmp) == yes ]] || fail 'Missing directory isolation'
[[ $(stat -c '%u:%g:%a' /etc/hlx-production) == 0:0:700 ]] || fail 'Unexpected configuration directory permissions'
[[ $(ss -H -ltn 'sport = :3051' | awk '{print $4}') == 127.0.0.1:3051 ]] || fail 'Expected only 127.0.0.1:3051'

check 204 /internal/health
check 401 /internal/edge-delivery -X POST
check 403 /v1/limits
check 403 /v1/limits -H "HLX-Media-Origin: $staging"
check 403 /v1/limits -H "HLX-Media-Origin: $origin" -H 'Origin: https://hlx.phtn458.workers.dev'
check 401 /v1/limits -H "HLX-Media-Origin: $origin"
check 204 /v1/limits -X OPTIONS -H "HLX-Media-Origin: $origin" -H 'Origin: https://hlx-production.phtn458.workers.dev'
# These read-only lookups require the runner's authenticated Convex connection.
check 401 /v1/limits -H "HLX-Media-Origin: $origin" -H 'Authorization: Bearer hlx_invalid-production-verification'
check 404 "/v1/playbacks/$(cat /proc/sys/kernel/random/uuid)" -H "HLX-Media-Origin: $origin"
[[ $(property InvocationID) == "$invocation" ]] || fail 'Runner restarted during verification'
echo 'Production runner passed systemd, loopback, origin, authentication and Convex checks.'

if [[ ${1:-} == --before-tunnel ]]; then
  playback="/media/public/$(cat /proc/sys/kernel/random/uuid)/master.m3u8"
  check 403 "$playback" -H "HLX-Media-Origin: $staging"
  check 404 "$playback" -H "HLX-Media-Origin: $origin"
  port=3050
  check 204 /internal/health
  check 403 /v1/limits
  check 401 /v1/limits -H "HLX-Media-Origin: $staging"
  check 403 /v1/limits -H "HLX-Media-Origin: $origin"
  check 403 "$playback" -H "HLX-Media-Origin: $origin"
  check 404 "$playback" -H "HLX-Media-Origin: $staging"
  echo 'Both runners rejected the other environment’s origin.'
fi
