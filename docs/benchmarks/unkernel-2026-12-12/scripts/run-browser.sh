#!/bin/sh
# Browser batch: per system and workload, one cold session in a new profile
# (with 5 timed runs after a warm-up, in the same page), then two warm
# reloads in that profile. Appends one JSON line per session to $OUT.
# Env: WORK (scratch dir for profiles), OUT (the log). Under the heavy lock.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
bound() { perl -e 'alarm shift; exec @ARGV' "$@"; }
note() { printf '{"note":"%s","at":"%s","load":"%s"}\n' "$1" "$(date -u +%FT%TZ)" "$(sysctl -n vm.loadavg)" >> "$OUT"; }
for w in ${WORKLOADS:-boot shell nbody numpy compile}; do
  for s in ${SYSTEMS:-yurt unkernel}; do
    p=$WORK/prof-$s-$w; rm -rf "$p"; mkdir -p "$p"
    note "$s cold $w"; bound 3600 node "$here/browser-bench.mjs" "$s" "$w" "$p" 5 >> "$OUT" || note "$s cold $w FAILED"
    for i in 1 2; do
      note "$s warm $w $i"; bound 3600 node "$here/browser-bench.mjs" "$s" "$w" "$p" 0 >> "$OUT" || note "$s warm $w $i FAILED"
    done
    rm -rf "$p"
  done
done
note done
