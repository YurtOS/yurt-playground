"""Prints the table of a process-start.sh or an old-new.sh log.

Usage: python3 summarize-pairs.py LOG

Fails unless every one of the five rounds is there in full, for each side.
"""
import json
import sys
from math import prod
from statistics import median

ROUNDS = range(1, 6)
seen, side, round_ = {}, None, None
for line in open(sys.argv[1]):
    d = json.loads(line)
    if "round" in d:
        round_, side = d["round"], d.get("config")
    elif "train" in d:
        side = d["train"]
    elif "command" in d or "workload" in d:
        key = (d.get("command") or d["workload"], side, round_)
        assert key not in seen, f"twice: {key}"
        seen[key] = median(d.get("ms") or d["values"])
names = list(dict.fromkeys(k[0] for k in seen))
sides = list(dict.fromkeys(k[1] for k in seen))
missing = [(n, s, r) for n in names for s in sides for r in ROUNDS if (n, s, r) not in seen]
if missing or len(sides) < 2 or len(names) < 3:
    sys.exit(f"incomplete: {len(names)} names, sides {sides}, missing {missing}")

if "new" not in sides:  # process starts, ms per command
    for n in names:
        for s in sides:
            v = [seen[n, s, r] for r in ROUNDS]
            print(f"{n}, {s}: {median(v):.1f} ({min(v):.1f}-{max(v):.1f})")
    sys.exit()
for a, b in (("new", "old"), ("new", "noaot"), ("noaot", "old")):
    each = {n: [seen[n, a, r] / seen[n, b, r] for r in ROUNDS] for n in names}
    for n, v in each.items():
        print(f"{a}/{b} {n}: {median(v):.3f} ({min(v):.3f}-{max(v):.3f})")
    print(f"{a}/{b} geometric mean: "
          f"{prod(median(v) for v in each.values()) ** (1 / len(each)):.3f}")
