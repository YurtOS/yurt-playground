#!/bin/sh
# The Linux ladder, run inside the ubuntu:24.04 container with the released
# .deb installed: YURT_HOME=/yrs, these scripts mounted at /scripts, and the
# source sandboxes py and shs running. Python stops at N = 100 (disk).
set -eu
export YURT_HOME=/yrs YURT=/usr/lib/yurt/yurt
L=/tmp/linux.jsonl; B=/scripts/bench.py
for n in 1 10 100 1000; do
  for svc in py sh; do
    if [ $svc = py ] && [ $n = 1000 ]; then continue; fi
    python3 $B make --svc $svc --upto $n --log $L
    python3 $B register --svc $svc --upto $n --log $L
    python3 $B du --svc $svc --n $n --log $L
    python3 $B timed --svc $svc --n $n --log $L
  done
done
python3 $B conc --svc py --n 100 --k 10 --log $L
python3 $B conc --svc sh --n 1000 --k 10 --log $L
echo LADDER-DONE
