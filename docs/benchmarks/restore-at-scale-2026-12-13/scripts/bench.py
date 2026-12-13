#!/usr/bin/env python3
"""Restore on a warm daemon that holds many checkpoints (2026-12-13).

Drives the released `yurt` CLI against a private daemon (YURT_HOME). Every
result is one JSON line appended to --log.

  bench.py make     --svc py --upto N     checkpoints 1..N of the running source sandbox
  bench.py register --svc py --upto N     restore each not-yet-restored checkpoint once
  bench.py timed    --svc py --n N        10 restores of a random one and 10 of the oldest
  bench.py conc     --svc py --n N --k 10 K restores started at once
  bench.py du       --svc py --n N        disk use of the files and the daemon's store

Readiness: an HTTP 200 on /ping whose body carries the count the checkpointed
service would give next (count = the last answer before the checkpoint + 1)
and, for Python, the same started_ms: the state came back.
"""
import argparse, json, os, random, re, subprocess, sys, threading, time, urllib.request

YURT = os.environ["YURT"]  # path to the released yurt CLI
HOME = os.environ["YURT_HOME"]
CK = os.environ.get("CKDIR", "/tmp/yrs-ck")
SRC = {"py": ("py", 18080), "sh": ("shs", 18090)}
PORT0 = 18200


def log(path, rec):
    rec["wall"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with open(path, "a") as f:
        f.write(json.dumps(rec) + "\n")


def get(port, timeout=2.0):
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/ping", timeout=timeout) as r:
        return r.status, r.read().decode()


def parse(body):
    m = re.search(r"count=(\d+)", body)
    s = re.search(r"started_ms=(\d+)|pid=(\d+)", body)
    return int(m.group(1)), s.group(0)


def ck(svc, i):
    return f"{CK}/{svc}-{i:04d}.ckpt"


def expected_path(svc):
    return f"{CK}/{svc}-expected.json"


def load_expected(svc):
    p = expected_path(svc)
    return json.load(open(p)) if os.path.exists(p) else {}


def quiet_check():
    """Load average, and whether a build was running; wait while one runs.

    Only build tools are looked for and nothing else about the machine's
    processes is recorded."""
    waited = 0
    for _ in range(120):
        ps = subprocess.run(["ps", "-Ao", "comm"], capture_output=True, text=True).stdout
        busy = [l for l in ps.splitlines() if re.search(r"\b(cargo|rustc|clang|cc1|ld|lld|wasm-opt)\b", l)]
        if not busy:
            break
        print("waiting for a build to finish", file=sys.stderr)
        time.sleep(10)
        waited += 10
    return {"load1": round(os.getloadavg()[0], 2), "build_running": bool(busy), "waited_s": waited}


def make(a):
    name, port = SRC[a.svc]
    exp = load_expected(a.svc)
    start = max([int(k) for k in exp] + [0]) + 1
    for i in range(start, a.upto + 1):
        for _ in range(100):  # the sh loop is not listening between two nc runs
            try:
                _, body = get(port)
                break
            except Exception:
                time.sleep(0.02)
        c, tag = parse(body)
        if a.svc == "sh":
            time.sleep(0.05)  # let the loop reach the next nc
        t0 = time.time()
        r = subprocess.run([YURT, "checkpoint", name, ck(a.svc, i)], capture_output=True, text=True)
        dt = time.time() - t0
        if r.returncode != 0:
            sys.exit(f"checkpoint {i} failed: {r.stderr[-500:]}")
        exp[str(i)] = {"count": c + 1, "tag": tag}
        log(a.log, {"op": "checkpoint", "svc": a.svc, "i": i, "s": round(dt, 4), "bytes": os.path.getsize(ck(a.svc, i))})
        if i % 50 == 0:
            json.dump(exp, open(expected_path(a.svc), "w"))
            print(f"made {i}", file=sys.stderr)
    json.dump(exp, open(expected_path(a.svc), "w"))


def restore_once(svc, i, name, port, exp, rm=True):
    t0 = time.time()
    r = subprocess.run([YURT, "restore", "--name", name, "-p", f"127.0.0.1:{port}:8080", ck(svc, i)], capture_output=True, text=True)
    t1 = time.time()
    rec = {"svc": svc, "i": i, "rc": r.returncode, "t0": t0, "cli_s": round(t1 - t0, 4)}
    if r.returncode != 0:
        rec["err"] = r.stderr[-400:]
        return rec
    body, polls = None, 0
    deadline = t1 + 60
    while time.time() < deadline:
        polls += 1
        try:
            st, body = get(port)
            if st == 200:
                break
        except Exception:
            time.sleep(0.002)
    t2 = time.time()
    rec.update({"answer_s": round(t2 - t0, 4), "first_get_after_cli_s": round(t2 - t1, 4), "polls": polls, "body": (body or "").strip()})
    if body:
        c, tag = parse(body)
        e = exp[str(i)]
        rec["state_ok"] = c == e["count"] and (svc == "sh" or tag == e["tag"])
    if rm:
        t3 = time.time()
        subprocess.run([YURT, "rm", name], capture_output=True)
        rec["rm_s"] = round(time.time() - t3, 4)
    return rec


def register(a):
    exp = load_expected(a.svc)
    done_p = f"{CK}/{a.svc}-registered.json"
    done = set(json.load(open(done_p))) if os.path.exists(done_p) else set()
    for i in range(1, a.upto + 1):
        if i in done:
            continue
        rec = restore_once(a.svc, i, f"reg-{a.svc}", PORT0, exp)
        rec.update({"op": "first-restore", "stored_before": len(done)})
        log(a.log, rec)
        if rec["rc"] != 0 or not rec.get("state_ok"):
            sys.exit(f"restore {i} failed: {rec}")
        done.add(i)
        if i % 50 == 0:
            json.dump(sorted(done), open(done_p, "w"))
            print(f"registered {i}", file=sys.stderr)
    json.dump(sorted(done), open(done_p, "w"))


def timed(a):
    exp = load_expected(a.svc)
    q = quiet_check()
    log(a.log, {"op": "batch", "svc": a.svc, "n": a.n, "tag": a.tag, **q})
    rnd = random.Random(a.seed)
    for which in ("random", "oldest") if a.which == "both" else (a.which,):
        for k in range(a.reps):
            i = rnd.randint(1, a.n) if which == "random" else 1
            rec = restore_once(a.svc, i, f"t-{a.svc}", PORT0, exp)
            rec.update({"op": "restore", "n": a.n, "which": which, "rep": k, "tag": a.tag})
            log(a.log, rec)
            print(f"{a.svc} n={a.n} {which} #{k} i={i} cli={rec['cli_s']} answer={rec.get('answer_s')} ok={rec.get('state_ok')}", file=sys.stderr)


def conc(a):
    exp = load_expected(a.svc)
    q = quiet_check()
    log(a.log, {"op": "conc-batch", "svc": a.svc, "n": a.n, "k": a.k, **q})
    rnd = random.Random(a.seed)
    picks = [rnd.randint(1, a.n) for _ in range(a.k)]
    out = [None] * a.k
    barrier = threading.Barrier(a.k)

    def run(j):
        barrier.wait()
        out[j] = restore_once(a.svc, picks[j], f"c-{a.svc}-{j}", PORT0 + 1 + j, exp, rm=False)

    ts = [threading.Thread(target=run, args=(j,)) for j in range(a.k)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    t_first = min(r["t0"] for r in out)
    for j, r in enumerate(out):
        r.update({"op": "conc-restore", "n": a.n, "k": a.k, "slot": j, "start_skew_s": round(r["t0"] - t_first, 4)})
        log(a.log, r)
        print(f"slot {j} i={r['i']} cli={r['cli_s']} answer={r.get('answer_s')} ok={r.get('state_ok')}", file=sys.stderr)
    subprocess.run([YURT, "rm"] + [f"c-{a.svc}-{j}" for j in range(a.k)], capture_output=True)


def du(a):
    def dsum(p):
        r = subprocess.run(["du", "-sk", p], capture_output=True, text=True).stdout.split()
        return int(r[0]) if r else 0

    files = [ck(a.svc, i) for i in range(1, a.n + 1)]
    apparent = sum(os.path.getsize(f) for f in files)
    arts = os.path.join(HOME, "state", "artifacts")
    names = os.listdir(arts)
    log(a.log, {"op": "du", "svc": a.svc, "n": a.n, "files_apparent_bytes": apparent,
                "ckdir_du_kib": dsum(CK), "store_artifacts_du_kib": dsum(arts),
                "store_artifacts_count": len(names), "state_du_kib": dsum(os.path.join(HOME, "state")),
                "sandboxes_du_kib": dsum(os.path.join(HOME, "state", "sandboxes"))})


def main():
    p = argparse.ArgumentParser()
    p.add_argument("cmd")
    p.add_argument("--svc", default="py")
    p.add_argument("--upto", type=int)
    p.add_argument("--n", type=int)
    p.add_argument("--k", type=int, default=10)
    p.add_argument("--reps", type=int, default=10)
    p.add_argument("--seed", type=int, default=1213)
    p.add_argument("--which", default="both", choices=["both", "random", "oldest"])
    p.add_argument("--tag", default=None)
    p.add_argument("--log", required=True)
    a = p.parse_args()
    {"make": make, "register": register, "timed": timed, "conc": conc, "du": du}[a.cmd](a)


if __name__ == "__main__":
    main()
