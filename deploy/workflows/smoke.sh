#!/usr/bin/env bash
# Read-only checks. Never send a bearer token or follow a redirect.
set -euo pipefail
origin="${1:?Supply the HTTPS origin of the selected deployment}"
[[ "$origin" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]] || exit 2
check() {
  local status
  status="$(curl -q --silent --show-error --max-time 15 --output /dev/null \
    --write-out '%{http_code}' "$origin$1" "${@:3}")"
  echo "$1 HTTP $status"
  [[ "$status" == "$2" ]]
}
check /healthz 200
check /console/ 200
check /mcp 401 -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
