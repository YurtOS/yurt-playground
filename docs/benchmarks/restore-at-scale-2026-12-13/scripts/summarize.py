#!/usr/bin/env python3
"""Tables from a bench.py log: restore-to-answer by N, first restores, disk, concurrency."""
import json, statistics, sys


def pct(xs, p):
    xs = sorted(xs)
    k = (len(xs) - 1) * p
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def ms(x):
    return f"{x * 1000:.0f}"


def row(xs):
    return f"{ms(statistics.median(xs))} | {ms(pct(xs, 0.9))} | {ms(min(xs))}-{ms(max(xs))}"


recs = [json.loads(l) for l in open(sys.argv[1])]
bad = [r for r in recs if r.get("op") in ("restore", "first-restore", "conc-restore") and (r.get("rc") != 0 or not r.get("state_ok"))]
print(f"records {len(recs)}, failed or wrong state: {len(bad)}")
for r in bad[:5]:
    print("  ", r)

print("\n## Restore to answer (ms): median | p90 | min-max; CLI return median")
for svc in ("py", "sh"):
    for n in sorted({r["n"] for r in recs if r.get("op") == "restore" and r["svc"] == svc}):
        for which in ("random", "oldest"):
            rs = [r for r in recs if r.get("op") == "restore" and r["svc"] == svc and r["n"] == n and r["which"] == which]
            if not rs:
                continue
            a = [r["answer_s"] for r in rs]
            c = [r["cli_s"] for r in rs]
            g = [r["first_get_after_cli_s"] for r in rs]
            print(f"{svc} N={n} {which} ({len(rs)}): {row(a)} | cli {ms(statistics.median(c))} | get after cli {statistics.median(g) * 1000:.1f}")
    b = [r for r in recs if r.get("op") == "batch" and r["svc"] == svc]
    print("  load1 before batches:", [x["load1"] for x in b])

print("\n## First restore of each checkpoint (registers it in the store), by store size bucket")
for svc in ("py", "sh"):
    rs = [r for r in recs if r.get("op") == "first-restore" and r["svc"] == svc]
    for lo, hi in ((0, 1), (1, 10), (10, 100), (100, 500), (500, 1000)):
        a = [r["answer_s"] for r in rs if lo <= r["stored_before"] < hi]
        if a:
            print(f"{svc} stored {lo}-{hi - 1} ({len(a)}): {row(a)}")

print("\n## Checkpoint (write) time")
for svc in ("py", "sh"):
    a = [r["s"] for r in recs if r.get("op") == "checkpoint" and r["svc"] == svc]
    if a:
        print(f"{svc} ({len(a)}): {row(a)}; size {[r['bytes'] for r in recs if r.get('op') == 'checkpoint' and r['svc'] == svc][0]}")

print("\n## Disk")
for r in recs:
    if r.get("op") == "du":
        print(f"{r['svc']} N={r['n']}: files {r['files_apparent_bytes'] / 2**20:.1f} MiB apparent, ckdir du {r['ckdir_du_kib'] / 1024:.1f} MiB (both services), store artifacts {r['store_artifacts_du_kib'] / 1024:.1f} MiB in {r['store_artifacts_count']} entries, state {r['state_du_kib'] / 1024:.1f} MiB")

print("\n## Concurrent")
for svc in ("py", "sh"):
    rs = sorted([r for r in recs if r.get("op") == "conc-restore" and r["svc"] == svc], key=lambda r: r["answer_s"])
    if rs:
        print(f"{svc} N={rs[0]['n']} k={len(rs)}: answer s " + ", ".join(f"{r['answer_s']:.2f}" for r in rs) + f"; cli s " + ", ".join(f"{r['cli_s']:.2f}" for r in rs) + f"; max start skew {max(r['start_skew_s'] for r in rs) * 1000:.0f} ms")
