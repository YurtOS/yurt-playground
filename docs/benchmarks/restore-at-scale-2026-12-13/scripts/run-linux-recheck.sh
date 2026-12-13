#!/bin/sh
# Linux re-check of "random is slower than oldest at N = 100" (review B1).
# Runs on the Mac host against colima: a fresh ubuntu:24.04 container with the
# released .deb, a daemon with debug logs (for phases), 100 Python checkpoints
# restored once each, then:
#   A  10 random + 10 oldest, as in the ladder (seed 1213)
#   B  the same, after reading the 10 random picks' files (the checkpoint and
#      its store copy) into the page cache
#   C  5 oldest, each after dropping the VM's page cache
# Usage: run-linux-recheck.sh DL_DIR OUT_DIR   (DL_DIR has the .deb and images)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
DL=${1:?dl dir}; OUT=${2:?out dir}
C=rs-recheck-1213
d() { docker --context colima "$@"; }
x() { d exec $C sh -c "export YURT_HOME=/yrs YURT=/usr/lib/yurt/yurt CKDIR=/ck; cd /tmp; $1"; }
d run -d --name $C -v "$DL":/dl:ro -v "$here":/scripts:ro ubuntu:24.04 sleep infinity >/dev/null
x 'apt-get update -qq && apt-get install -y -qq python3 curl /dl/yurt_0.1.3+playground.2026.12.10.e7aee5a_arm64.deb >/dev/null 2>&1'
x 'mkdir -p /yrs /ck && yurt pull -t playground /dl/playground-image.yurtimg >/dev/null && yurt pull -t slim /dl/playground-slim.yurtimg >/dev/null'
x 'printf "#!/bin/sh\nRUST_LOG=debug exec /usr/lib/yurt/yurt-runtime-wasmtime \"\$@\" 2>>/yrs/runtime.log\n" > /tmp/rt.sh && chmod +x /tmp/rt.sh && RUST_LOG=debug YURT_RUNTIME_BIN=/tmp/rt.sh yurt daemon start >/dev/null && yurt warm >/dev/null 2>&1 || true'
x 'yurt run -d --name py-build playground sleep 1d >/dev/null && yurt cp /scripts/app.py py-build:/home/user/app.py && yurt commit py-build py-server >/dev/null && yurt rm py-build >/dev/null'
x 'yurt run -d --name py -p 127.0.0.1:18080:8080 py-server python3 /home/user/app.py >/dev/null; for i in $(seq 120); do curl -sf localhost:18080 >/dev/null && break; sleep 0.5; done; curl -s localhost:18080 >/dev/null; curl -s localhost:18080 >/dev/null'
L=/tmp/recheck.jsonl
x "python3 /scripts/bench.py make --svc py --upto 100 --log $L && python3 /scripts/bench.py register --svc py --upto 100 --log $L"
# Environment and store facts for the doc
x 'yurt --version; uname -r; . /etc/os-release; echo $PRETTY_NAME; nproc; free -m | head -2; df -h /yrs | tail -1; df -T /yrs | tail -1 | tr -s " " | cut -d" " -f2; tar -tvf /ck/py-0001.ckpt; ls /yrs/state/artifacts | wc -l; yurt prune' > "$OUT/linux-recheck-env.txt" 2>&1
x "python3 /scripts/bench.py timed --svc py --n 100 --tag A --log $L"
x 'python3 - <<PY
import random, hashlib, shutil
rnd = random.Random(1213)
for i in sorted({rnd.randint(1, 100) for _ in range(10)}):
    f = "/ck/py-%04d.ckpt" % i
    h = hashlib.sha256(open(f, "rb").read()).hexdigest()
    open("/yrs/state/artifacts/" + h, "rb").read()
    print("pre-read", i, h[:12])
PY' >> "$OUT/linux-recheck-env.txt"
x "python3 /scripts/bench.py timed --svc py --n 100 --tag B --log $L"
for k in 1 2 3 4 5; do
  colima ssh -- sudo sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'
  x "python3 /scripts/bench.py timed --svc py --n 100 --which oldest --reps 1 --seed $k --tag C --log $L"
done
x "python3 /scripts/phases.py $L /yrs/yurt-sandboxd.log /yrs/runtime.log > /tmp/recheck-phases.jsonl"
d cp $C:$L "$OUT/linux-recheck.jsonl"
d cp $C:/tmp/recheck-phases.jsonl "$OUT/linux-recheck-phases.jsonl"
d rm -f $C >/dev/null
echo RECHECK-DONE
