#!/bin/sh
# The release quality scorecard (step 9 of "Releasing a train", docs/MAINTAINING.md):
# PyPI top 150, npm top 61, the shell/userland suite and a few timings, each run
# inside a sandbox of the playground image by the train's own `yurt` CLI.
#
#   scripts/quality/run.sh OUTDIR
#
# YURT is the `yurt` binary of the train's CLI release (default: `yurt` on PATH). Use a
# private, short YURT_HOME so the run starts its own daemon and leaves yours alone, and
# `yurt pull playground` there first. The suites need the network (pip and npm
# download). Each writes a CSV to OUTDIR: pypi.csv, npm.csv, shell.csv, and timing.out.
# A run takes about 30 minutes on an arm64 Mac.
set -eu
out=${1:?usage: scripts/quality/run.sh OUTDIR}
here=$(cd "$(dirname "$0")" && pwd)
Y=${YURT:-yurt}
mkdir -p "$out"
# limit SECONDS CMD...: run CMD, killed after SECONDS (macOS has no timeout(1)).
limit() { perl -e 'alarm shift; exec @ARGV' "$@"; }

suite() { # suite NAME GUEST-SCRIPT RUNNER CSV ARGS...
	name=$1 script=$2 runner=$3 csv=$4
	shift 4
	# A sandbox left by an aborted run would block this name.
	limit 60 "$Y" rm -f "q-$name" >/dev/null 2>&1 || true
	limit 300 "$Y" run -d --name "q-$name" -m 4000m playground sleep 100000 >/dev/null
	limit 60 "$Y" cp "$here/$script" "q-$name:/tmp/$script"
	limit 10800 "$Y" exec "q-$name" $runner "/tmp/$script" "/tmp/$csv" "$@" >"$out/$csv.out" 2>&1 || true
	limit 60 "$Y" cp "q-$name:/tmp/$csv" "$out/$csv"
	limit 60 "$Y" rm -f "q-$name" >/dev/null
	echo "$name: $(tail -n +2 "$out/$csv" | grep -c ',pass,') of $(tail -n +2 "$out/$csv" | wc -l | tr -d ' ') pass"
}

suite pypi pypitest.py python3 pypi.csv $(cat "$here/pypi-top150.txt")
suite npm npmtest.py python3 npm.csv $(cat "$here/npm-top61.txt")
suite shell shelltest.sh sh shell.csv

limit 60 "$Y" rm -f q-timing >/dev/null 2>&1 || true
limit 300 "$Y" run -d --name q-timing playground sleep 100000 >/dev/null
limit 60 "$Y" cp "$here/timing.py" q-timing:/tmp/timing.py
limit 1200 "$Y" exec q-timing python3 /tmp/timing.py >"$out/timing.out" 2>&1 || true
limit 60 "$Y" rm -f q-timing >/dev/null
echo "timings: $out/timing.out"
