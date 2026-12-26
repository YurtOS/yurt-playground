#!/bin/bash
# Times program starts in the page of two deployments, each served from this
# machine (mirror.mjs), alternating for five rounds. JSON lines on stdout.
# Env: OLD and NEW (site origins), NODE_PATH with playwright.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
node "$here/mirror.mjs" "$OLD" 8101 & a=$!
node "$here/mirror.mjs" "$NEW" 8102 & b=$!
trap 'kill $a $b' EXIT
sleep 2
for round in 1 2 3 4 5; do
  ports="8101 8102"; ((round % 2)) || ports="8102 8101"
  for port in $ports; do
    printf '{"round":%d,"port":%d,"load":"%s"}\n' "$round" "$port" "$(cut -d' ' -f1 /proc/loadavg)"
    node "$here/process-start.mjs" "http://localhost:$port/?start"
  done
done
