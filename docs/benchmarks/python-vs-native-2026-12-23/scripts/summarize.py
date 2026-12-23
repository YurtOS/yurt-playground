"""Prints the tables from a run.sh log. Usage: python3 summarize.py LOG

Fails unless the log holds exactly the runs its plan names, every answer is the
same in all of them, and each configuration ran the same builds in every round.
"""
import json
import sys
from math import inf, prod
from statistics import median

VALUES = 8  # bench.py keeps this many per workload
plan, seen, bad = None, [], []
values, best, answers, about, boots = {}, {}, {}, {}, {}
for line in open(sys.argv[1]):
    d = json.loads(line)
    if "plan" in d:
        assert plan is None, "two runs in one log"
        plan = d["plan"]
    elif "config" in d:
        config, round_ = d["config"], d["round"]
    elif "workload" in d:
        seen.append((d["workload"], config, round_))
        key = values.setdefault(d["workload"], {}).setdefault(config, {})
        key[round_] = median(d["values"])
        if len(d["values"]) != VALUES:
            bad.append(f"{d['workload']}, {config}, round {round_}: "
                       f"{len(d['values'])} values, not {VALUES}")
        fastest = best.setdefault(d["workload"], {})
        fastest[config] = min(d["values"] + [fastest.get(config, inf)])
        answers.setdefault(d["workload"], {}).setdefault(d["answer"], set()).add(config)
    else:
        known = about.setdefault(config, {})
        # python3, NumPy, browser, CLI, train: one each for the whole run.
        for k, v in {**d.pop("info", {}), **d}.items():
            if k != "boot_ms" and known.setdefault(k, v) != v:
                bad.append(f"{config}, round {round_}: {k} changed from {known[k]} to {v}")
        if "boot_ms" in d:
            boots.setdefault(config, []).append(round(d["boot_ms"]))

assert plan, "no plan line"
configs, rounds = plan["configs"], range(1, plan["rounds"] + 1)
wanted = [(w, c, r) for w in plan["workloads"] for c in configs for r in rounds]
bad += [f"{w}: answers differ: {a}" for w, a in answers.items() if len(a) != 1]
bad += [f"missing: {x}" for x in wanted if x not in seen]
if len(set(wanted)) != len(wanted):
    bad.append("the plan names a workload or configuration twice")
if sorted(seen) != sorted(wanted):
    bad.append(f"{len(seen)} results, {len(wanted)} planned")
if bad or not wanted:
    sys.exit("\n".join(bad) or "nothing planned")

for c, d in about.items():
    print(c, json.dumps(d))
others = [c for c in configs if c != "native"]
pure = [w for w in values if not w.startswith("matmul")]


def geomean(xs):
    return prod(xs) ** (1 / len(xs))


def table(title, cell, ratio):
    """One row per workload; `ratio(w, c)` is c's time over native's."""
    print(f"\n{title}\n\n| Workload | native | " + " | ".join(others) + " |")
    print("| --- |" + " --- |" * len(configs))
    for w in values:
        print(f"| {w} | {cell(w, 'native')} | "
              + " | ".join(f"{ratio(w, c)[0]:.2f}x ({cell(w, c)}{ratio(w, c)[1]})"
                           for c in others) + " |")
    if not pure:
        return
    print(f"| geometric mean, {len(pure)} pure Python | 1x | "
          + " | ".join(f"{geomean([ratio(w, c)[0] for w in pure]):.2f}x"
                       for c in others) + " |")


def median_ratio(w, c):
    # Each round's ratio uses that round's native run.
    r = [values[w][c][n] / values[w]["native"][n] for n in rounds]
    return median(r), f", rounds {min(r):.2f}-{max(r):.2f}"


table(f"Median of {len(rounds)} rounds' medians, ms per loop",
      lambda w, c: f"{median(values[w][c].values()) * 1e3:.3g} ms", median_ratio)
table("Best single value of all rounds, ms per loop",
      lambda w, c: f"{best[w][c] * 1e3:.3g} ms",
      lambda w, c: (best[w][c] / best[w]["native"], ""))
print("\nStart-up, ms: " + json.dumps(boots))
