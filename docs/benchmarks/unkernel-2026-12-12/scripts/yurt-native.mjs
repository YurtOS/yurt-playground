// Node scripts (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Yurt with the released `yurt` CLI and a private daemon (YURT_HOME): start
// a sandbox, run one workload once (the warm-up, timed to its output), then
// N more times with `yurt exec`. Prints one JSON line.
// Env: YURT_BIN (the CLI), YURT_HOME (short path), PULL=1 to pull first.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { line } from "./workloads.mjs";
import { sampler } from "./rss.mjs";

const t0 = performance.now();
const [workload, image, runs = "5"] = process.argv.slice(2);
// `playground` (pulled from its release), or a .yurtimg path stored as `slim`.
// 2026-12-12: YURT_TAG names a .yurtimg path's tag (the GCE run pulls the
// playground image from disk).
const tag = process.env.YURT_TAG ??
  (image.endsWith(".yurtimg") ? "slim" : image);
const yurt = process.env.YURT_BIN;
const home = process.env.YURT_HOME;
const at = () => (performance.now() - t0) / 1000;
const run = (args, timeoutMs = 3600000) =>
  new Promise((resolve, reject) => {
    const p = spawn(yurt, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const kill = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (d) => out += d);
    p.stderr.on("data", (d) => err += d);
    p.on("close", (code) => {
      clearTimeout(kill);
      code === 0 ? resolve(out) : reject(
        new Error(
          `yurt ${args.slice(0, 3).join(" ")}: exit ${code}: ${out}${err}`,
        ),
      );
    });
  });
let pulled = null;
if (process.env.PULL === "1") {
  await run(tag === image ? ["pull", image] : ["pull", "-t", tag, image]);
  pulled = at();
}
const name = `b${process.pid}`;
// The sandbox's worker: the runtime process the daemon starts for it.
const daemonPid = () => {
  try {
    return readFileSync(`${home}/run/yurt-sandboxd.pid`, "utf8").trim();
  } catch {
    return null;
  }
};
const workers = () => {
  const d = daemonPid();
  if (!d) return [];
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  });
  return out.split("\n").map((l) => l.trim().split(/\s+/)).filter(([, pp, c]) =>
    pp === d && /yurt-runtime-wasmtime/.test(c ?? "")
  ).map(([p]) => p);
};
const rss = sampler(workers);
await run(["run", "-d", "--name", name, tag]);
const started = at();
const cmd = line("yurt", workload);
const runOnce = async () => {
  const s = performance.now();
  const out = await run(["exec", "-u", "root", name, "sh", "-c", cmd]);
  return {
    s: (performance.now() - s) / 1000,
    out: out.trim().split("\n").pop(),
  };
};
try {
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
  console.log(
    JSON.stringify({
      system: "yurt",
      workload,
      image: tag,
      ttfo,
      pulled,
      started,
      firstRun: first.s,
      times,
      peakMiB,
      out,
    }),
  );
} finally {
  await run(["rm", name]).catch((e) => console.error(String(e)));
}
process.exit(0);
