#!/usr/bin/env python3
"""Native Linux startup benchmarks for the yurt CLI. Prints one JSON object."""
import json, os, shutil, subprocess, sys, time, statistics

N = int(os.environ.get("N", "10"))
HOME = os.path.expanduser("~")
STATE = HOME + "/.yurt/state"
IMG = "playground"


def sh(*a, check=True, **k):
    return subprocess.run(a, check=check, capture_output=True, text=True, **k)


def timed(*a, check=True):
    t = time.perf_counter()
    r = subprocess.run(a, capture_output=True, text=True)
    d = (time.perf_counter() - t) * 1000
    if check and r.returncode != 0:
        raise SystemExit("failed %r rc=%d: %s" % (a, r.returncode, r.stderr))
    return d, r


def stats(xs):
    xs = sorted(xs)
    # nearest-rank p90
    import math
    p90 = xs[max(0, math.ceil(0.9 * len(xs)) - 1)]
    return {"n": len(xs), "median": statistics.median(xs), "p90": p90,
            "min": xs[0], "max": xs[-1]}


def stop_daemon():
    subprocess.run(["yurt", "daemon", "stop"], capture_output=True)
    time.sleep(1)
    subprocess.run(["pkill", "-f", "yurt-sandboxd"], capture_output=True)
    subprocess.run(["pkill", "-f", "yurt-runtime-wasmtime"], capture_output=True)
    time.sleep(0.5)


def clean_all():
    r = sh("yurt", "ps", check=False)
    for line in r.stdout.splitlines()[1:]:
        sh("yurt", "rm", line.split()[0], check=False)


def wipe_caches():
    stop_daemon()
    for d in ("artifacts", "modules", "sandboxes", "compile-cache-warmed", "warm-up.lock", "warm.log"):
        p = STATE + "/" + d
        if os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)
        elif os.path.exists(p):
            os.remove(p)


def pss_rss(pids):
    rss = pss = 0
    for p in pids:
        try:
            for l in open("/proc/%s/smaps_rollup" % p):
                if l.startswith("Rss:"):
                    rss += int(l.split()[1])
                elif l.startswith("Pss:"):
                    pss += int(l.split()[1])
        except OSError:
            pass
    return rss, pss


def pids_of(name):
    r = subprocess.run(["pgrep", "-f", name], capture_output=True, text=True)
    return [p for p in r.stdout.split() if int(p) != os.getpid()]


out = {}
which = sys.argv[1:] or ["cold", "create", "python", "fork", "snap", "mem"]

if "cold" in which:
    # A: no daemon, no caches (first ever run). B: no daemon, caches warm. C: daemon + caches warm.
    A = []
    for i in range(N):
        wipe_caches()
        d, _ = timed("yurt", "run", IMG, "/bin/true")
        A.append(d)
    out["true_first_run_no_cache"] = stats(A)
    B = []
    for i in range(N):
        stop_daemon()
        d, _ = timed("yurt", "run", IMG, "/bin/true")
        B.append(d)
    out["true_daemon_cold_cache_warm"] = stats(B)
    timed("yurt", "run", IMG, "/bin/true")
    C = []
    for i in range(N * 3):
        d, _ = timed("yurt", "run", IMG, "/bin/true")
        C.append(d)
    out["true_warm"] = stats(C)

if "create" in which:
    timed("yurt", "run", IMG, "/bin/true")
    cr, ex, tot = [], [], []
    for i in range(N):
        t0 = time.perf_counter()
        d1, _ = timed("yurt", "run", "-d", "--name", "bn%d" % i, IMG)
        d2, _ = timed("yurt", "exec", "bn%d" % i, "/bin/true")
        tot.append((time.perf_counter() - t0) * 1000)
        cr.append(d1)
        ex.append(d2)
        sh("yurt", "rm", "bn%d" % i, check=False)
    out["create_detached"] = stats(cr)
    out["first_exec"] = stats(ex)
    out["create_to_first_exec"] = stats(tot)
    sh("yurt", "run", "-d", "--name", "bw", IMG)
    sh("yurt", "exec", "bw", "/bin/true")
    w = [timed("yurt", "exec", "bw", "/bin/true")[0] for _ in range(N * 3)]
    out["exec_in_running"] = stats(w)
    sh("yurt", "rm", "bw", check=False)

if "restore" in which:
    ck, rs, rx, tot, sz = [], [], [], [], []
    for i in range(N):
        sh("yurt", "run", "-d", "--name", "ck%d" % i, IMG)
        sh("yurt", "exec", "ck%d" % i, "/bin/true")
        f = "/tmp/ck%d.tar" % i
        d0, _ = timed("yurt", "checkpoint", "ck%d" % i, f)
        sz.append(os.path.getsize(f) / 1e6)
        sh("yurt", "rm", "ck%d" % i, check=False)
        t0 = time.perf_counter()
        d1, _ = timed("yurt", "restore", "--name", "rs%d" % i, f)
        d2, _ = timed("yurt", "exec", "rs%d" % i, "/bin/true")
        tot.append((time.perf_counter() - t0) * 1000)
        ck.append(d0); rs.append(d1); rx.append(d2)
        sh("yurt", "rm", "rs%d" % i, check=False)
        os.remove(f)
    out["checkpoint"] = stats(ck)
    out["restore"] = stats(rs)
    out["exec_after_restore"] = stats(rx)
    out["restore_then_exec"] = stats(tot)
    out["checkpoint_size_mb"] = stats(sz)

if "python" in which:
    timed("yurt", "run", IMG, "python3", "-c", "pass")
    P = [timed("yurt", "run", IMG, "python3", "-c", "pass")[0] for _ in range(N * 2)]
    out["python_pass_warm"] = stats(P)
    F = []
    for i in range(N):
        wipe_caches()
        F.append(timed("yurt", "run", IMG, "python3", "-c", "pass")[0])
    out["python_pass_first_no_cache"] = stats(F)
    timed("yurt", "run", IMG, "python3", "-c", "pass")

if "fork" in which:
    code = ("import os,time\n"
            "n=2000\n"
            "t=time.perf_counter()\n"
            "for _ in range(n):\n"
            "  p=os.fork()\n"
            "  if p==0: os._exit(0)\n"
            "  os.waitpid(p,0)\n"
            "print((time.perf_counter()-t)/n*1e6)\n")
    timed("yurt", "run", IMG, "python3", "-c", "pass")
    G = []
    for i in range(N):
        d, r = timed("yurt", "run", IMG, "python3", "-c", code)
        G.append(float(r.stdout.strip().splitlines()[-1]))
    out["fork_exit_wait_us_per_cycle_guest"] = stats(G)
    H = []
    for i in range(N):
        r = sh("python3", "-c", code)
        H.append(float(r.stdout.strip().splitlines()[-1]))
    out["fork_exit_wait_us_per_cycle_native_ref"] = stats(H)

if "mem" in which:
    for count in (1, 10):
        R, P_, D = [], [], []
        for t in range(N):
            clean_all()
            time.sleep(2)
            sh("yurt", "run", IMG, "/bin/true")
            time.sleep(1)
            dr, dp = pss_rss(pids_of("yurt-sandboxd"))
            for i in range(count):
                sh("yurt", "run", "-d", "--name", "m%d" % i, IMG)
            time.sleep(5)
            rt = pids_of("yurt-runtime-wasmtime")
            rr, rp = pss_rss(rt)
            sr, sp = pss_rss(pids_of("yurt-sandboxd"))
            assert len(rt) == count, (len(rt), count)
            R.append(rr / 1024.0 / count)
            P_.append(rp / 1024.0 / count)
            D.append((sr - dr) / 1024.0)
            clean_all()
        out["mem_%d_sandbox_rss_mib_each" % count] = stats(R)
        out["mem_%d_sandbox_pss_mib_each" % count] = stats(P_)
        out["mem_%d_sandboxd_rss_growth_mib" % count] = stats(D)

if "snap" in which:
    # The Viber PoC "clean snapshot": prepare a sandbox, `yurt commit` it to an image, start from that image.
    timed("yurt", "run", IMG, "python3", "-c", "pass")
    B = []
    for i in range(N):
        sh("yurt", "run", "-d", "--name", "sp", IMG)
        sh("yurt", "exec", "sp", "python3", "-c", "open('/tmp/state.txt','w').write('x'*1000000)")
        d, _ = timed("yurt", "commit", "sp", "snap%d" % i)
        B.append(d)
        sh("yurt", "rm", "sp", check=False)
    out["snapshot_build_commit"] = stats(B)
    timed("yurt", "run", "snap0", "/bin/true")
    timed("yurt", "run", "snap0", "python3", "-c", "pass")
    out["snapshot_start_true"] = stats([timed("yurt", "run", "snap%d" % (i % N), "/bin/true")[0] for i in range(N * 2)])
    out["snapshot_start_python"] = stats([timed("yurt", "run", "snap%d" % (i % N), "python3", "-c", "pass")[0] for i in range(N * 2)])
    cr, tot = [], []
    for i in range(N):
        t0 = time.perf_counter()
        d1, _ = timed("yurt", "run", "-d", "--name", "sq", "snap%d" % i)
        d2, _ = timed("yurt", "exec", "sq", "/bin/true")
        tot.append((time.perf_counter() - t0) * 1000)
        sh("yurt", "rm", "sq", check=False)
    out["snapshot_create_to_first_exec"] = stats(tot)
    for i in range(N):
        sh("yurt", "rmi", "snap%d" % i, check=False)

print(json.dumps(out, indent=1))
