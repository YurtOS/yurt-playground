#!/bin/bash
# Times `yurt run` with the same image under three CLIs: the installed one, the
# train before it, and the installed one without its precompiled code. Runs as
# root in a directory that holds playground.yurtimg and pyperformance-1.14.0/,
# with the new train's .deb installed. Writes old-new.jsonl, a new file.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=old-new.jsonl
[[ ! -e $out ]] || { echo "$out exists; one log holds one run" >&2; exit 1; }
url=https://github.com/YurtOS/yurt-playground/releases/download/desktop-playground-2026.12.23-05b5f56.2/yurt-x86_64-unknown-linux-gnu.deb
bench=$PWD/pyperformance-1.14.0/pyperformance/data-files/benchmarks
work=(nbody richards spectral_norm regex_compile)
curl -fsSL -o old.deb "$url"
dpkg -x old.deb /opt/old
mkdir -p /opt/noaot/usr/lib
cp -a /usr/lib/yurt /opt/noaot/usr/lib/
rm -rf /opt/noaot/usr/lib/yurt/aot/*
y() { # CONFIG ARG...; each configuration has its own daemon and state
  local c=$1
  shift
  if [[ $c == new ]]; then HOME=/root /usr/lib/yurt/yurt "$@"; else HOME=/root/$c "/opt/$c/usr/lib/yurt/yurt" "$@"; fi
}
for c in new old noaot; do
  mkdir -p "/root/$c"
  y "$c" pull -t playground ./playground.yurtimg
done
trap 'for c in new old noaot; do y "$c" rm ab > /dev/null 2>&1 || true; done' EXIT
for r in 1 2 3 4 5; do
  case $((r % 3)) in 1) order="new old noaot" ;; 2) order="old noaot new" ;; *) order="noaot new old" ;; esac
  for c in $order; do
    echo "{\"config\":\"$c\",\"round\":$r,\"cli\":\"$(y "$c" --version)\"}" >> "$out"
    y "$c" run -d --name ab playground > /dev/null
    y "$c" cp -r "$bench" ab:/tmp/b > /dev/null
    y "$c" cp "$here/bench.py" ab:/tmp/bench.py > /dev/null
    y "$c" exec ab python3 /tmp/bench.py /tmp/b "${work[@]}" 2>> "$out.err" | grep '^{' >> "$out"
    y "$c" rm ab > /dev/null
  done
done
