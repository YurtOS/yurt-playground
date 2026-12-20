#!/usr/bin/env python3
# Guest-side: npmtest.py OUTCSV pkg...  one project dir per package
import os, re, subprocess, sys, time, shutil, csv, json
out = sys.argv[1]; pkgs = sys.argv[2:]
TO = 180
def run(cmd, cwd):
    t = time.time()
    try:
        r = subprocess.run(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=TO)
        return r.returncode, r.stdout.decode(errors="replace"), time.time() - t
    except subprocess.TimeoutExpired as e:
        return "timeout", (e.stdout or b"").decode(errors="replace"), time.time() - t
def oneline(o):
    lines = [l.strip() for l in o.splitlines() if l.strip()]
    for pat in [r"npm (error|ERR!) code \S+", r"\w*Error: [^\n]*", r"Error \[[A-Z_]+\][^\n]*", r"npm (error|ERR!) [^\n]+"]:
        for l in lines:
            m = re.search(pat, l)
            if m: return m.group(0)[:220]
    return lines[-1][:220] if lines else ""
new = not os.path.exists(out)
f = open(out, "a", newline=""); w = csv.writer(f)
if new: w.writerow(["package", "native", "status", "install_s", "require_s", "error"])
os.makedirs("/tmp/nlogs", exist_ok=True)
for pkg in pkgs:
    d = "/tmp/np/" + re.sub(r"[@/]", "_", pkg)
    shutil.rmtree(d, ignore_errors=True); os.makedirs(d)
    open(d + "/package.json", "w").write('{"name":"t","version":"1.0.0","private":true}')
    rc, o, ti = run(["npm", "install", "--no-audit", "--no-fund", "--loglevel=error", pkg], d)
    native, status, err, tr, o2 = "", "", "", 0, ""
    if rc == "timeout": status, err = "timeout", "npm install > %ds" % TO
    elif rc != 0: status, err = "install-fail", oneline(o)
    else:
        so = subprocess.run("find node_modules -name '*.node' | head -3", shell=True, cwd=d, stdout=subprocess.PIPE).stdout.decode().split()
        native = "native" if so or pkg in ("esbuild",) else "js"
        rc2, o2, tr = run(["node", "-e", "const m=require(%s); console.log('OK', typeof m)" % json.dumps(pkg)], d)
        if rc2 == "timeout": status, err = "timeout", "require > %ds" % TO
        elif rc2 != 0 or "OK" not in o2: status, err = "require-fail", oneline(o2)
        else: status = "pass"
    open("/tmp/nlogs/%s.log" % re.sub(r"[@/]", "_", pkg), "w").write(o + "\n--- require ---\n" + o2)
    w.writerow([pkg, native, status, "%.1f" % ti, "%.1f" % tr, err]); f.flush()
    print(pkg, native, status, err, flush=True)
    shutil.rmtree(d, ignore_errors=True)
