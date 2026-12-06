// Node scripts (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Reads session JSON lines and prints one Markdown row per system/workload:
// cold TTFO, warm TTFO (median of the warm sessions, min-max), steady
// median of the timed runs (min-max), peak memory (max over sessions).
import { readFileSync } from "node:fs";
const rows = readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean)
  .map((l) => JSON.parse(l));
const med = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const f = (x) => x >= 10 ? x.toFixed(1) : x.toFixed(2);
const span = (a) =>
  a.length
    ? `${f(med(a))} s (${f(Math.min(...a))}-${f(Math.max(...a))})`
    : "n/a";
let note = "";
const groups = new Map();
for (const r of rows) {
  if (r.note) {
    note = r.note;
    continue;
  }
  const cold = / cold /.test(note) || / cold$/.test(note);
  const k = `${r.system} ${r.workload}`;
  if (!groups.has(k)) {
    groups.set(k, {
      cold: [],
      warm: [],
      times: [],
      peak: [],
      coldPeak: [],
      out: r.out,
      extra: [],
    });
  }
  const g = groups.get(k);
  (cold ? g.cold : g.warm).push(r.ttfo);
  g.times.push(...(r.times ?? []));
  (cold ? g.coldPeak : g.peak).push(r.peakMiB ?? r.peakRendererMiB);
  if (r.transferredBytes !== undefined) {
    g.extra.push(
      `${cold ? "cold" : "warm"} ${
        (r.transferredBytes / 1e6).toFixed(1)
      } MB+ws ${(r.wsBytes / 1e6).toFixed(1)} MB`,
    );
  }
  g.out = r.last ?? r.out;
}
console.log(
  "| system | workload | TTFO cold | TTFO warm | steady (median of 5) | peak MiB warm (cold) | output |",
);
for (const [k, g] of groups) {
  const [sys, w] = k.split(" ");
  console.log(
    `| ${sys} | ${w} | ${g.cold.map(f).join(", ") || "n/a"} s | ${
      span(g.warm)
    } | ${span(g.times)} | ${Math.max(...g.peak).toFixed(0)} (${
      Math.max(...g.coldPeak).toFixed(0)
    }) | ${g.out} ${g.extra.join("; ")} |`,
  );
}
