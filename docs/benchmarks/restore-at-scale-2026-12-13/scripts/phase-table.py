#!/usr/bin/env python3
"""Median (min-max) of each phase in a phases.py output, per service and random/oldest."""
import json, statistics as st, sys
r = [json.loads(l) for l in open(sys.argv[1])]
for svc in ("py", "sh"):
    for which in ("random", "oldest", None):
        x = [a for a in r if a["svc"] == svc and (which is None or a["which"] == which)]
        if not x:
            continue
        print(svc, which or "all", len(x))
        for k in x[0]:
            if "->" in k or k == "answer_ms":
                v = [a[k] for a in x if a[k] is not None]
                print(f"  {k:28s} {st.median(v):8.1f}  ({min(v)}-{max(v)}) n={len(v)}")
