#!/bin/sh
# Native batch: for each workload, one cold session (fresh caches, downloads
# included) and three warm ones (the first with 5 timed runs after the
# warm-up). Appends one JSON line per session to $OUT.
# Env: YURT_CLI_DIR (the unpacked release's lib/yurt), SLIM (slim .yurtimg),
#      WORK (a scratch dir), OUT (the log). Run under the heavy-build lock.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
# `env` scopes each variable to its one command (a prefix on a shell
# function would outlive the call).
bound() { perl -e 'alarm shift; exec @ARGV' "$@"; }
phase() { case " ${PHASES:-yurt-cold yurt-warm unkernel-cold unkernel-warm} " in *" $1 "*) return 0;; esac; return 1; }
note() { printf '{"note":"%s","at":"%s","load":"%s"}\n' "$1" "$(date -u +%FT%TZ)" "$(sysctl -n vm.loadavg)" >> "$OUT"; }
export YURT_BIN=$YURT_CLI_DIR/yurt
export YURT_HOME=/tmp/yhb
fresh_yurt() {
  "$YURT_BIN" daemon stop >/dev/null 2>&1 || true
  rm -rf "$YURT_HOME"; mkdir -p "$YURT_HOME"
}
for w in ${WORKLOADS:-boot shell nbody numpy compile}; do
  img=playground; [ "$w" = compile ] && img=slim
  # Yurt cold: an empty store; `yurt pull playground` downloads the image.
  if phase yurt-cold; then
  fresh_yurt
  if [ "$img" = playground ]; then
    note "yurt cold $w"; env GH_TOKEN="$(gh auth token)" PULL=1 perl -e 'alarm shift; exec @ARGV' 3600 node "$here/yurt-native.mjs" "$w" playground 0 >> "$OUT"
  else
    note "yurt cold $w (slim pulled from disk)"; env PULL=1 perl -e 'alarm shift; exec @ARGV' 3600 node "$here/yurt-native.mjs" "$w" "$SLIM" 0 >> "$OUT"
  fi
  fi
  if phase yurt-warm; then
  [ -f "$YURT_HOME/images/$img.yurtimg" ] || env PULL=1 GH_TOKEN="$(gh auth token)" "$YURT_BIN" pull $([ "$img" = slim ] && echo "-t slim $SLIM" || echo playground) >/dev/null
  for i in 1 2 3; do
    runs=0; [ $i = 1 ] && runs=5
    note "yurt warm $w $i"; env -u PULL perl -e 'alarm shift; exec @ARGV' 3600 node "$here/yurt-native.mjs" "$w" "$img" $runs >> "$OUT"
  done
  fi
  # Unkernel cold: an empty download cache and a new data disk.
  if phase unkernel-cold; then
  rm -rf "$WORK/ukcache" "$WORK/uk-$w.img"
  note "unkernel cold $w"; env UNKERNEL_CACHE_DIR="$WORK/ukcache" perl -e 'alarm shift; exec @ARGV' 3600 node --experimental-wasm-jspi "$here/uk-native.mjs" "$w" "$WORK/uk-$w.img" 0 >> "$OUT"
  fi
  phase unkernel-warm || continue
  for i in 1 2 3; do
    runs=0; [ $i = 1 ] && runs=5
    note "unkernel warm $w $i"; env UNKERNEL_CACHE_DIR="$WORK/ukcache" perl -e 'alarm shift; exec @ARGV' 3600 node --experimental-wasm-jspi "$here/uk-native.mjs" "$w" "$WORK/uk-$w.img" $runs >> "$OUT"
  done
done
"$YURT_BIN" daemon stop >/dev/null 2>&1 || true
note done
