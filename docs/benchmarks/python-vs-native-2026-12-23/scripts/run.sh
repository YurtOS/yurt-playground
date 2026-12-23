#!/bin/bash
# Runs every workload in each configuration, one after another, ROUNDS
# times, starting each round one configuration later, so a slow spell of the
# machine does not always hit the same one. Writes JSON lines to $OUT, a new
# file; the first is the plan, which summarize.py holds the rest to.
# Env: BENCH (pyperformance's benchmarks directory), NATIVE (a python3 with
# numpy), YURT_IMAGE (image name), PAGE (playground URL), PYODIDE (its
# directory), OUT, ROUNDS, WORKLOADS, CONFIGS. `yurt` on PATH. The configurations
# yurt-set and yurt-page-set are `yurt run` and the page with the packages of
# PYTHON_SET ("python@V-yurt_N numpy@V-yurt_N") installed first.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
read -ra work <<< "${WORKLOADS:-nbody richards fannkuch spectral_norm float json_loads regex_compile matmul_float64 matmul_int64}"
read -ra configs <<< "${CONFIGS:-native yurt yurt-page pyodide}"
read -ra set_specs <<< "${PYTHON_SET:-}"
[[ " ${configs[*]} " != *-set\ * || ${#set_specs[@]} -gt 0 ]] || { echo "PYTHON_SET is not set" >&2; exit 1; }
box=python-vs-native-$$
rounds=${ROUNDS:-4}
n=${#configs[@]}
((rounds > 0 && n > 0 && ${#work[@]} > 0)) || { echo "nothing to run" >&2; exit 1; }
[[ ! -e $OUT ]] || { echo "$OUT exists; one log holds one run" >&2; exit 1; }
list() { printf '"%s"\n' "$@" | paste -sd,; }
printf '{"plan":{"rounds":%d,"configs":[%s],"workloads":[%s],"python_set":"%s"}}\n' \
  "$rounds" "$(list "${configs[@]}")" "$(list "${work[@]}")" "${set_specs[*]}" > "$OUT"
trap 'yurt rm "$box" > /dev/null 2>&1 || true' EXIT

run_native() { OPENBLAS_NUM_THREADS=1 "$NATIVE" "$here/bench.py" "$BENCH" "${work[@]}"; }
run_yurt() { # [SPEC...]
  local cli
  cli=$(yurt --version)
  yurt run -d --name "$box" "$YURT_IMAGE" > /dev/null
  printf '{"cli":"%s"}\n' "$cli"
  if (($#)); then
    yurt cp "$here/python-set.sh" "$box:/tmp/python-set.sh" > /dev/null
    yurt exec "$box" sh /tmp/python-set.sh "$@" >&2
  fi
  yurt cp -r "$BENCH" "$box:/tmp/b" > /dev/null
  yurt cp "$here/bench.py" "$box:/tmp/bench.py" > /dev/null
  yurt exec -e OPENBLAS_NUM_THREADS=1 "$box" python3 /tmp/bench.py /tmp/b "${work[@]}"
  yurt rm "$box" > /dev/null
}
run_yurt-set() { run_yurt "${set_specs[@]}"; }
run_yurt-page-set() { PYTHON_SET="${set_specs[*]}" node "$here/yurt-page-bench.mjs" "$PAGE" "$BENCH" "${work[@]}"; }
run_yurt-page() { PYTHON_SET='' node "$here/yurt-page-bench.mjs" "$PAGE" "$BENCH" "${work[@]}"; }
run_pyodide() { node "$here/pyodide-bench.mjs" "$PYODIDE" "$BENCH" "${work[@]}"; }

for ((round = 1; round <= rounds; round++)); do
  for ((i = 0; i < n; i++)); do
    c=${configs[(round - 1 + i) % n]}
    printf '{"config":"%s","round":%d,"at":"%s","load":"%s"}\n' \
      "$c" "$round" "$(date -u +%FT%TZ)" "$(cut -d' ' -f1 /proc/loadavg)" >> "$OUT"
    "run_$c" 2>> "$OUT.err" | grep '^{' >> "$OUT"
  done
done
