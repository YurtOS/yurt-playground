// Node scripts (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Peak resident memory of a set of processes, sampled with ps every 100 ms.
import { execFileSync } from "node:child_process";
export function sampler(pids) {
  let peak = 0;
  const tick = () => {
    const list = pids().filter(Boolean);
    if (!list.length) return;
    try {
      const out = execFileSync("ps", ["-o", "rss=", "-p", list.join(",")], {
        encoding: "utf8",
      });
      const kb = out.split("\n").filter(Boolean).reduce(
        (s, v) => s + Number(v.trim()),
        0,
      );
      peak = Math.max(peak, kb);
    } catch {}
  };
  const t = setInterval(tick, 100);
  return {
    stop() {
      tick();
      clearInterval(t);
      return peak / 1024;
    },
  };
}
