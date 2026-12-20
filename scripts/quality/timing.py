import subprocess, time
T = [("500x /bin/true (sh loop)", 'i=0; while [ $i -lt 500 ]; do /bin/true; i=$((i+1)); done'),
     ("500x sh -c exit (fork+exec)", 'i=0; while [ $i -lt 500 ]; do sh -c "exit 0"; i=$((i+1)); done'),
     ("500x $(true) subshell", 'i=0; while [ $i -lt 500 ]; do x=$(true); i=$((i+1)); done'),
     ("100MB urandom write /tmp", 'dd if=/dev/urandom of=/tmp/big bs=1M count=100 2>/dev/null'),
     ("100MB read", 'cat /tmp/big > /dev/null'),
     ("100MB sha256", 'sha256sum /tmp/big > /dev/null'),
     ("100MB zero write overlay $HOME", 'dd if=/dev/zero of=$HOME/big bs=1M count=100 2>/dev/null; rc=$?; rm -f $HOME/big /tmp/big; exit $rc'),
     ("python3 -c pass x10", 'for i in 1 2 3 4 5 6 7 8 9 10; do python3 -c pass; done'),
     ("node -e 0 x10", 'for i in 1 2 3 4 5 6 7 8 9 10; do node -e 0; done')]
for n, c in T:
    t = time.time(); r = subprocess.run(["sh", "-c", c], capture_output=True, timeout=600)
    print("%-32s rc=%d %.2fs %s" % (n, r.returncode, time.time() - t, r.stderr.decode()[-120:].strip()))
