#!/bin/sh
# Guest-side userland suite. Output: CSV lines "id,status,secs,error" to $1
OUT=${1:-/tmp/shell.csv}
W=/tmp/sh-suite; rm -rf $W; mkdir -p $W; cd $W || exit 1
echo "id,status,secs,error" > $OUT
n=0
t() { # t NAME 'command' -- passes when exit 0
  name=$1; shift
  s=$(date +%s)
  out=$( ( eval "$1" ) 2>&1 ); rc=$?
  e=$(( $(date +%s) - s ))
  if [ $rc = 0 ]; then echo "$name,pass,$e," >> $OUT; echo "PASS $name ${e}s"
  else err=$(printf '%s' "$out" | tr '\n,' ' ;' | cut -c1-200); echo "$name,fail,$e,rc=$rc $err" >> $OUT; echo "FAIL $name rc=$rc: $err"; fi
}
t echo        'test "$(echo hi)" = hi'
t printf      'test "$(printf "%03d" 7)" = 007'
t ls          'ls / >/dev/null'
t mkdir_p     'mkdir -p a/b/c && test -d a/b/c'
t touch_stat  'touch f1 && stat f1 >/dev/null'
t cp_mv_rm    'echo x > f2 && cp f2 f3 && mv f3 f4 && rm f2 f4 && test ! -e f4'
t ln_s        'echo y > tgt && ln -s tgt lnk && test "$(cat lnk)" = y && test "$(readlink lnk)" = tgt'
t chmod_x     'printf "#!/bin/sh\necho ran\n" > s.sh && chmod +x s.sh && test "$(./s.sh)" = ran'
t cat_head_tail 'seq 1 100 > n && test "$(head -1 n)" = 1 && test "$(tail -1 n)" = 100'
t wc          'test "$(seq 1 100 | wc -l | tr -d " ")" = 100'
t sort_uniq   'test "$(printf "b\na\nb\n" | sort | uniq | tr "\n" ,)" = "a,b,"'
t cut_tr      'test "$(echo a:b:c | cut -d: -f2 | tr a-z A-Z)" = B'
t pipe3       'test "$(seq 1 1000 | grep 7 | wc -l | tr -d " ")" = 271'
t redirect    'echo out > r1 2>r2 && echo err 1>&2 2>>r2; echo more >> r1; test "$(wc -l < r1 | tr -d " ")" = 2'
t heredoc     'x=$(cat <<EOF
line
EOF
); test "$x" = line'
t subshell_var 'v=$( (a=5; echo $((a*2))) ); test "$v" = 10'
t find        'find a -type d -name c | grep -q a/b/c'
t grep_E      'printf "foo1\nbar\nfoo22\n" | grep -cE "foo[0-9]+" | grep -qx 2'
t sed         'test "$(echo hello | sed s/l/L/g)" = heLLo'
t awk         'test "$(seq 1 10 | awk "{s+=\$1} END {print s}")" = 55'
t xargs       'test "$(seq 1 3 | xargs echo)" = "1 2 3"'
t tar_gz      'mkdir -p td && echo z > td/z && tar czf td.tgz td && rm -rf td && tar xzf td.tgz && test "$(cat td/z)" = z'
t gzip        'seq 1 10000 > g && gzip -9 g && gunzip g.gz && test "$(wc -l < g | tr -d " ")" = 10000'
t date        'date +%Y | grep -qE "^20[0-9]{2}$"'
t env_export  'export FOO=bar && sh -c "test \$FOO = bar"'
t diff        'echo a > d1 && echo b > d2 && ! diff d1 d2 >/dev/null && diff d1 d1'
t md5_sha     'test "$(printf abc | sha256sum | cut -c1-8)" = ba7816bf'
t base64      'test "$(printf hi | base64 | base64 -d)" = hi'
t uname       'uname -m && uname -r'
t whoami_id   'id -u && whoami'
t hostname    'hostname'
t df_du       'df / >/dev/null && du -s . >/dev/null'
t ps          'ps | grep -q ps'
t proc_self   'test -r /proc/self/status && grep -q ^Pid: /proc/self/status'
t proc_cpuinfo 'grep -qi processor /proc/cpuinfo'
t proc_meminfo 'grep -q MemTotal /proc/meminfo'
t proc_mounts 'grep -q " / " /proc/mounts'
t proc_uptime 'cat /proc/uptime | grep -qE "^[0-9]"'
t ulimit_n    'test "$(sh -c "ulimit -n 64; ulimit -n")" = 64'
t ulimit_s    'ulimit -s >/dev/null'
t bg_wait     'sleep 1 & p=$!; wait $p'
t kill_sleep  'sleep 30 & p=$!; kill $p; wait $p; test $? -ge 128'
t kill_TERM_trap 'sh -c "trap \"echo got; exit 0\" TERM; sleep 30 & wait" > tr.out & p=$!; sleep 1; kill -TERM $p; wait $p; grep -q got tr.out'
t kill_9      'sleep 30 & p=$!; kill -9 $p; wait $p; test $? = 137'
t jobs_amp    'for i in 1 2 3 4; do (sleep 1; echo $i >> j.out) & done; wait; test "$(wc -l < j.out | tr -d " ")" = 4'
t flock       'command -v flock && (flock -x 9; echo locked) 9>lk && (flock -n 9 && echo ok) 9>lk'
t flock_contend 'command -v flock >/dev/null || exit 1; ( flock -x 9; sleep 3 ) 9>lk2 & sleep 1; ! flock -n lk2 true; r=$?; wait; test $r = 0'
t mkfifo      'mkfifo ff && (echo via > ff &) && test "$(cat ff)" = via'
t dev_null_zero 'head -c 1000 /dev/zero | wc -c | grep -q 1000 && head -c 16 /dev/urandom | wc -c | grep -q 16'
t timeout_cmd 'timeout 1 sleep 5; test $? = 124'
t python3_c   'test "$(python3 -c "print(6*7)")" = 42'
t python3_sub 'python3 -c "import subprocess; print(subprocess.check_output([\"echo\",\"x\"]).decode().strip())" | grep -qx x'
t node_e      'test "$(node -e "console.log(6*7)")" = 42'
t curl_https  'curl -sS --max-time 30 -o /dev/null -w "%{http_code}" https://example.com | grep -qx 200'
t curl_https_api 'curl -sS --max-time 30 https://pypi.org/simple/six/ | grep -q six'
t wget        'wget -q -T 30 -O /dev/null https://example.com'
t dns         'nslookup example.com >/dev/null 2>&1 || getent hosts example.com || python3 -c "import socket; socket.gethostbyname(\"example.com\")"'
t pkg_install_git 'sudo pkg update >/tmp/pkg-git.log 2>&1 && sudo pkg install git >>/tmp/pkg-git.log 2>&1 && command -v git'
t git_flow    'git init -q repo && cd repo && git config user.email a@b && git config user.name t && echo 1 > a && git add a && git commit -qm one && echo 2 >> a && git commit -qam two && test "$(git log --oneline | wc -l | tr -d " ")" = 2 && git diff HEAD~1 --stat | grep -q a'
t git_branch  'cd repo && git checkout -qb feat && git checkout -q - && git branch | grep -q feat'
# 100 MB write/read/sha256
s=$(date +%s.%N 2>/dev/null || date +%s)
t file_100mb  'dd if=/dev/urandom of=big bs=1M count=100 2>/dev/null && test "$(wc -c < big | tr -d " ")" = 104857600 && sha256sum big > big.sha && cat big > /dev/null && sha256sum -c big.sha >/dev/null && rm big'
t fork_500    'i=0; while [ $i -lt 500 ]; do /bin/true; i=$((i+1)); done'
t fork_500_sub 'i=0; while [ $i -lt 500 ]; do x=$(true); i=$((i+1)); done'
echo DONE
