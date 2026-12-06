// Node scripts (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// The workloads, as one shell line each, identical on both systems: the
// input files travel inside the line (base64), so nothing is mounted.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "workloads",
);
const b64 = (f) => readFileSync(path.join(dir, f)).toString("base64");
const put = (f, to) => `echo ${b64(f)} | base64 -d > ${to}`;

export const WORKLOADS = {
  // The time to a shell that answers: boot, no work.
  boot: "echo boot ok",
  nbody: `${put("nbody.py", "/tmp/nbody.py")} && python3 /tmp/nbody.py 200000`,
  numpy: `${put("matmul.py", "/tmp/matmul.py")} && python3 /tmp/matmul.py`,
  compile: `${
    put("gen-c.awk", "/tmp/gen.awk")
  } && awk -v N=400 -f /tmp/gen.awk > /tmp/g.c && clang -O2 /tmp/g.c -o /tmp/g && /tmp/g`,
  shell: `${put("shell.sh", "/tmp/w3.sh")} && sh /tmp/w3.sh`,
};

/** What each system installs first (a no-op once it is there). */
export const ENSURE = {
  yurt: {
    compile:
      "command -v clang >/dev/null || { pkg update >/dev/null && pkg install clang >/dev/null; }",
  },
  // Alpine 3.24 (Unkernel's default distro under Node); NumPy is in community.
  unkernel: {
    nbody: "command -v python3 >/dev/null || apk add -q python3",
    numpy:
      "python3 -c 'import numpy' 2>/dev/null || { grep -q community /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories; apk update -q && apk add -q python3 py3-numpy; }",
    compile:
      "{ command -v clang && command -v ld; } >/dev/null || apk add -q clang build-base",
  },
  // Debian 13 (the unkernel.dev page's default distro).
  "unkernel-web": {
    nbody:
      "command -v python3 >/dev/null || sudo apt-get install -y -q python3 >/dev/null",
    numpy:
      "python3 -c 'import numpy' 2>/dev/null || sudo apt-get install -y -q python3-numpy >/dev/null",
    compile:
      "command -v clang >/dev/null || sudo apt-get install -y -q clang >/dev/null",
  },
  // The page installs the Python set itself after boot; wait for it.
  "yurt-web": {
    nbody: "until python3 -c pass 2>/dev/null; do sleep 0.2; done",
    numpy: "until python3 -c 'import numpy' 2>/dev/null; do sleep 0.2; done",
    compile:
      "command -v clang >/dev/null || { sudo pkg update >/dev/null && sudo pkg install clang >/dev/null; }",
  },
};

export function line(system, workload) {
  const ensure = ENSURE[system]?.[workload];
  return ensure ? `${ensure}; ${WORKLOADS[workload]}` : WORKLOADS[workload];
}
