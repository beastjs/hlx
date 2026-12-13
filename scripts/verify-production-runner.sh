#!/usr/bin/env bash
# Run unprivileged on the Linux host. No secrets or public routes are needed.
set -euo pipefail

unit=hlx-media-production.service
origin=https://hlx-media-production.phtn458.workers.dev
staging=https://hlx-media-staging.phtn458.workers.dev

fail() { echo "$*" >&2; exit 1; }
property() { systemctl show "$unit" --property="$1" --value; }
check() {
  local expected=$1 path=$2 status
  shift 2
  status=$(curl --noproxy '*' --silent --show-error --max-time 5 -o /dev/null -w '%{http_code}' \
    "http://127.0.0.1:3051$path" "$@")
  [[ $status == "$expected" ]] || fail "$path returned $status, expected $expected"
}

systemctl is-active --quiet "$unit" || fail "$unit is inactive"
[[ $(property DynamicUser) == yes && $(property User) == hlx-media-prod ]] || fail 'Unexpected service identity'
[[ $(property WorkingDirectory) == /opt/hlx-production/current ]] || fail 'Unexpected release directory'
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
echo 'Production runner passed systemd, loopback, origin and authentication checks.'
