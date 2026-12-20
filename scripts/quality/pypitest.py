#!/usr/bin/env python3
# Guest-side: pypitest.py OUTCSV pkg1 pkg2 ...  (one --target dir per package, removed after)
import os, re, subprocess, sys, time, shutil, glob, csv

out = sys.argv[1]
pkgs = sys.argv[2:]
TO = 120

def norm(n):
    return re.sub(r"[-_.]+", "_", n).lower()

ROOT = [r"Cargo, the Rust package manager, is not installed", r"can't find Rust compiler", r"error: command '[^']+' failed[^\n]*", r"error: [^\n]*", r"(\w+Error: [^\n]*)", r"No matching distribution found for [^\n]*", r"Could not find a version[^\n]*", r"fatal error: [^\n]*", r"unable to execute [^\n]*"]
def oneline(text):
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    for pat in ROOT:
        for l in lines:
            m = re.search(pat, l)
            if m and "failed-wheel-build" not in l and "subprocess-exited-with-error" not in l and "metadata-generation-failed" not in l:
                return m.group(0)[:220]
    for l in reversed(lines):
        if re.search(r"(Error|ERROR|error:|Exception|Traceback|failed)", l) and not l.startswith("note:") and "failed-wheel-build" not in l:
            return l[:220]
    return (lines[-1][:220] if lines else "")

def top_modules(target, pkg):
    want = norm(pkg)
    for d in glob.glob(os.path.join(target, "*.dist-info")):
        base = os.path.basename(d)[:-len(".dist-info")]
        name = base.rsplit("-", 1)[0]
        if norm(name) != want:
            continue
        mods, native = [], False
        rec = os.path.join(d, "RECORD")
        files = []
        if os.path.exists(rec):
            files = [l.split(",")[0] for l in open(rec, errors="replace") if l.strip()]
        native = any(".so" in os.path.basename(f) for f in files)
        tl = os.path.join(d, "top_level.txt")
        if os.path.exists(tl):
            mods = [m.strip() for m in open(tl) if m.strip()]
        if not mods:
            seen = []
            for f in files:
                p = f.split("/")[0]
                if p.endswith((".dist-info", ".data")) or p.startswith("..") or p in ("bin",) or p.endswith(".pth"):
                    continue
                m = p[:-3] if p.endswith(".py") else p.split(".")[0] if p.endswith(".so") else p
                if m not in seen:
                    seen.append(m)
            mods = seen
        mods = [m.replace("/", ".") for m in mods]
        pub = [m for m in mods if not m.startswith("_")]
        return (pub or mods)[:4], native
    return None, False

def run(cmd, env=None):
    t = time.time()
    try:
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=TO, env=env)
        return r.returncode, r.stdout.decode(errors="replace"), time.time() - t
    except subprocess.TimeoutExpired as e:
        return "timeout", (e.stdout or b"").decode(errors="replace"), time.time() - t

new = not os.path.exists(out)
f = open(out, "a", newline="")
w = csv.writer(f)
if new:
    w.writerow(["package", "kind", "status", "install_s", "import_s", "modules", "error"])
for pkg in pkgs:
    target = "/tmp/pp/" + norm(pkg)
    shutil.rmtree(target, ignore_errors=True)
    rc, o, ti = run([sys.executable, "-m", "pip", "install", "--no-input", "-q", "--target", target, pkg])
    kind, status, err, mods, tim, o2 = "?", "", "", [], 0, ""
    if rc == "timeout":
        status, err = "timeout", "pip install > %ds" % TO
    elif rc != 0:
        status, err = "install-fail", oneline(o)
        if re.search(r"Failed (building|to build)|subprocess-exited-with-error|metadata-generation-failed|compiler|gcc|cc1|Cargo|rustc", o):
            kind = "native"
    else:
        mods, native = top_modules(target, pkg)
        kind = "native" if native else "pure"
        if not mods:
            status, err = "import-fail", "no dist-info/top-level module found"
        else:
            env = dict(os.environ, PYTHONPATH=target)
            code = "import importlib\nfor m in %r: importlib.import_module(m)\nprint('OK')" % (mods,)
            rc2, o2, tim = run([sys.executable, "-c", code], env)
            if rc2 == "timeout":
                status, err = "timeout", "import > %ds" % TO
            elif rc2 != 0 or "OK" not in o2:
                status, err = "import-fail", oneline(o2)
            else:
                status = "pass"
    os.makedirs("/tmp/plogs", exist_ok=True)
    open("/tmp/plogs/%s.log" % norm(pkg), "w").write(o + "\n--- import ---\n" + (o2 if status != "pass" and mods else ""))
    w.writerow([pkg, kind, status, "%.1f" % ti, "%.1f" % tim, " ".join(mods or []), err])
    f.flush()
    print(pkg, kind, status, err, flush=True)
    shutil.rmtree(target, ignore_errors=True)
