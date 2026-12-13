#!/bin/sh
# The N ladder for one machine: make N checkpoints, restore each once (so the
# daemon's store holds all N), then 10 restores of a random one and 10 of the
# oldest; a 10-at-once batch at the largest N. Needs YURT, YURT_HOME, and the
# source sandboxes `py` and `shs` running (see "Reproduce" in docs/BENCHMARKS.md).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
L=${1:?log file}
NS=${NS:-"1 10 100 1000"}
for n in $NS; do
  for svc in py sh; do
    python3 "$here/bench.py" make --svc $svc --upto $n --log "$L"
    python3 "$here/bench.py" register --svc $svc --upto $n --log "$L"
    python3 "$here/bench.py" du --svc $svc --n $n --log "$L"
    python3 "$here/bench.py" timed --svc $svc --n $n --log "$L"
  done
done
for svc in py sh; do
  python3 "$here/bench.py" conc --svc $svc --n $n --k 10 --log "$L"
done
