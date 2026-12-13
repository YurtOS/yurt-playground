#!/usr/bin/env python3
"""Split restores into phases using log timestamps only (no added code).

Needs a daemon started with RUST_LOG=debug and YURT_RUNTIME_BIN pointing at a
wrapper that execs the released runtime with RUST_LOG=debug and appends its
stderr to $YURT_HOME/runtime.log (the daemon discards the runtime's stderr).

  phases.py RESTORE_LOG.jsonl SANDBOXD_LOG RUNTIME_LOG > phases.jsonl

Marks (first line at or after the restore's start t0):
  daemon   "admitted uid"                       the daemon took the CLI's request
  daemon   "admission: fits image=checkpoint:"   checkpoint registered/found, admitted
  runtime  "yurt-runtime-wasmtime starting"      worker process up
  runtime  "dispatch method=checkpoint.preflight"
  runtime  "dispatch method=checkpoint.restore"
  runtime  first "code_memory" line after restore   first compiled module mapped (the kernel)
  runtime  first "guest module" line after that     first guest process module ready
  runtime  last "guest module" line before restored last guest process module ready
  runtime  "restored from a checkpoint"
  daemon   "sandbox started start=\"restore\""
then the CLI's return (t1) and the first HTTP 200 (t2) from the restore log.
"""
import json, re, sys
from datetime import datetime, timezone

ANSI = re.compile(r"\x1b\[[0-9;]*m")


def lines(path):
    out = []
    for l in open(path, errors="replace"):
        l = ANSI.sub("", l)
        m = re.match(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+)Z", l)
        if m:
            t = datetime.strptime(m.group(1)[:26], "%Y-%m-%dT%H:%M:%S.%f").replace(tzinfo=timezone.utc).timestamp()
            out.append((t, l))
    return out


def first(ls, t, pat, until=None):
    for tt, l in ls:
        if tt >= t and (until is None or tt <= until) and re.search(pat, l):
            return tt
    return None


def last(ls, t, until, pat):
    r = None
    for tt, l in ls:
        if t <= tt <= until and re.search(pat, l):
            r = tt
    return r


recs = [json.loads(l) for l in open(sys.argv[1])]
d, rt = lines(sys.argv[2]), lines(sys.argv[3])
for r in recs:
    if r.get("op") not in ("restore", "conc-restore") or r.get("rc") != 0:
        continue
    t0 = r["t0"]
    t1, t2 = t0 + r["cli_s"], t0 + r["answer_s"]
    m = {"t0": t0}
    m["accepted"] = first(d, t0, r"admitted uid", t1)
    m["admitted"] = first(d, t0, r"admission: fits image=checkpoint:", t1)
    m["worker"] = first(rt, t0, r"yurt-runtime-wasmtime starting", t1)
    m["preflight"] = first(rt, t0, r"method=checkpoint\.preflight", t1)
    m["restore"] = first(rt, t0, r"method=checkpoint\.restore", t1)
    m["restored"] = first(rt, t0, r"restored from a checkpoint", t1)
    m["kernel_mapped"] = first(rt, m["restore"], r"code_memory", m["restored"])
    m["guest1"] = first(rt, m["kernel_mapped"], r"guest module", m["restored"])
    m["guestN"] = last(rt, m["kernel_mapped"], m["restored"], r"guest module")
    m["started"] = first(d, t0, r'sandbox started start="restore"', t1 + 0.01)
    m["cli"] = t1
    m["answer"] = t2
    order = ["t0", "accepted", "admitted", "worker", "preflight", "restore", "kernel_mapped", "guest1", "guestN", "restored", "started", "cli", "answer"]
    ph = {}
    for a, b in zip(order, order[1:]):
        ph[f"{a}->{b}"] = None if m[a] is None or m[b] is None else round((m[b] - m[a]) * 1000, 1)
    print(json.dumps({"svc": r["svc"], "i": r["i"], "n": r.get("n"), "which": r.get("which"), "tag": r.get("tag"), "answer_ms": round(r["answer_s"] * 1000, 1), **ph}))
