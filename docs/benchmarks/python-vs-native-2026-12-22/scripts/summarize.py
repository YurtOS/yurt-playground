"""Prints the tables from a run.sh log. Usage: python3 summarize.py LOG

Fails if a workload is missing from a configuration in any round, or if its
answer differs between configurations.
"""
import json
import sys
from math import inf, prod
from statistics import median

values, best, answers, about, boots = {}, {}, {}, {}, {}
for line in open(sys.argv[1]):
    d = json.loads(line)
    if "config" in d:
        config, round_ = d["config"], d["round"]
    elif "workload" in d:
        key = values.setdefault(d["workload"], {}).setdefault(config, {})
        key[round_] = median(d["values"])
        fastest = best.setdefault(d["workload"], {})
        fastest[config] = min(d["values"] + [fastest.get(config, inf)])
        answers.setdefault(d["workload"], {}).setdefault(d["answer"], set()).add(config)
    else:
        about.setdefault(config, {}).update(d)
        if "boot_ms" in d:
            boots.setdefault(config, []).append(round(d["boot_ms"]))

configs = list(about)
rounds = {r for w in values.values() for c in w.values() for r in c}
bad = [f"{w}: answers differ: {a}" for w, a in answers.items() if len(a) != 1]
for w, by in values.items():
    bad += [f"{w}: {c} has rounds {sorted(by.get(c, {}))}, not {sorted(rounds)}"
            for c in configs if set(by.get(c, {})) != rounds]
if bad or not values:
    sys.exit("\n".join(bad) or "no results")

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
