// Node scripts (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Unkernel under Node: boot Alpine with a data disk and the host's network,
// run one workload once (the warm-up, timed to its first output), then N
// more times. Prints one JSON line. Uses the published `unkernel` package.
import {
  bundledBoot,
  createImageFromKwsparse,
  createKernel,
  directBackend,
  fetchDistro,
  openDisk,
} from "unkernel/node";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { line } from "./workloads.mjs";
import { sampler } from "./rss.mjs";

const t0 = performance.now();
const [workload, dataPath, runs = "5"] = process.argv.slice(2);
const rss = sampler(() => [process.pid]);
const at = () => (performance.now() - t0) / 1000;
const distro = await fetchDistro("alpine");
const tDistro = at();
if (!existsSync(dataPath)) {
  const wasm = createRequire(import.meta.url).resolve("unkernel/unkernel.wasm");
  const module = await WebAssembly.compile(readFileSync(wasm));
  await createImageFromKwsparse(dataPath, bundledBoot(module).datadisk);
}
const vm = await createKernel({
  distro,
  net: directBackend(),
  disks: [await openDisk(dataPath)],
});
const cmd = line("unkernel", workload);
const runOnce = async () => {
  const s = performance.now();
  const r = await vm.exec("sh", ["-c", cmd], {
    user: "root",
    timeout: 3600000,
  });
  if (r.exitCode !== 0) {
    throw new Error(`exit ${r.exitCode}: ${r.stdout}${r.stderr}`);
  }
  return {
    s: (performance.now() - s) / 1000,
    out: r.stdout.trim().split("\n").pop(),
  };
};
const first = await runOnce();
const ttfo = at();
const times = [];
let out = first.out;
for (let i = 0; i < Number(runs); i++) {
  const r = await runOnce();
  times.push(r.s);
  out = r.out;
}
const peakMiB = rss.stop();
await vm.exec("sync", [], { user: "root" });
console.log(
  JSON.stringify({
    system: "unkernel",
    workload,
    ttfo,
    distroReady: tDistro,
    firstRun: first.s,
    times,
    peakMiB,
    out,
    stats: vm.stats().jit,
    // 2026-12-12: the CPUs the guest ran on (the SDK's default is kept).
    cpus: vm.stats().cpus,
    node: process.versions.node,
  }),
);
process.exit(0);
