#!/bin/bash
# Times program starts in the page of two deployments, each served from this
# machine (mirror.mjs), alternating for five rounds. Writes JSON lines to $OUT,
# a new file. Env: OLD and NEW (site origins), OUT, NODE_PATH with playwright.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
[[ ! -e $OUT ]] || { echo "$OUT exists; one log holds one run" >&2; exit 1; }
node "$here/mirror.mjs" "$OLD" 8101 & a=$!
node "$here/mirror.mjs" "$NEW" 8102 & b=$!
trap 'kill $a $b' EXIT
sleep 2
kill -0 $a $b || { echo "a mirror did not start" >&2; exit 1; }
for round in 1 2 3 4 5; do
  ports="8101 8102"; ((round % 2)) || ports="8102 8101"
  for port in $ports; do
    printf '{"round":%d,"port":%d,"load":"%s"}\n' "$round" "$port" "$(cut -d' ' -f1 /proc/loadavg)"
    node "$here/process-start.mjs" "http://localhost:$port/?start"
  done
done > "$OUT"
