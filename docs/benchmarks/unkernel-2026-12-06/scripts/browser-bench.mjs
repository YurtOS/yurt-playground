// Node scripts (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// One browser session per call: open the page in a profile (new = cold,
// reused = warm), type the workload's files and command at the prompt as
// soon as there is one, and time until its output shows. With RUNS > 0 it
// then runs the command once more (warm-up) and RUNS times, each timed
// from Enter to its end marker. Prints one JSON line.
// Usage: node browser-bench.mjs yurt|unkernel WORKLOAD PROFILE_DIR RUNS
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  browserTreeMiB,
  launch,
  screenText,
  SYSTEMS,
  typeLine,
  waitReady,
} from "./browser-lib.mjs";
import { ENSURE, WORKLOADS } from "./workloads.mjs";

const [name, workload, profile, runsArg = "0"] = process.argv.slice(2);
const sys = SYSTEMS[name];
const wdir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "workloads",
);
// The native line carries its file as `echo B64 | base64 -d > F && `;
// here the file is typed as a here-document instead (shells cap line length).
const PUT = /^echo ([A-Za-z0-9+/=]+) \| base64 -d > (\S+) && /;
const native = WORKLOADS[workload];
const m = native.match(PUT);
const files = m ? [{ b64: m[1], to: m[2] }] : [];
const run = m ? native.slice(m[0].length) : native;
const ensure = ENSURE[`${name}-web`]?.[workload];
const command = ensure ? `${ensure}; ${run}` : run;
const RESULT = {
  boot: /^boot ok/,
  nbody: /^nbody -0\./,
  numpy: /^matmul \d/,
  compile: /^compiled \d/,
  shell: /^shell \d/,
}[workload];

const tag = `${profile}`;
const ctx = await launch(profile, tag);
let bytes = 0, wsBytes = 0, requests = 0;
ctx.on("requestfinished", async (r) => {
  try {
    const s = await r.sizes();
    bytes += s.responseBodySize + s.responseHeadersSize;
    requests++;
  } catch {}
});
const page = ctx.pages()[0] ?? await ctx.newPage();
page.on(
  "websocket",
  (ws) =>
    ws.on(
      "framereceived",
      (f) =>
        wsBytes += typeof f.payload === "string"
          ? f.payload.length
          : f.payload.byteLength,
    ),
);
let peak = { renderer: 0, all: 0 };
const sample = setInterval(() => {
  const m = browserTreeMiB(tag);
  peak = {
    renderer: Math.max(peak.renderer, m.renderer),
    all: Math.max(peak.all, m.all),
  };
}, 200);
const t0 = performance.now();
const at = () => (performance.now() - t0) / 1000;
await page.goto(sys.url, { waitUntil: "commit" });
await waitReady(page, sys);
const prompt = at();
const typeKeys = async (text) => {
  await page.locator(sys.input).first().focus();
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
};
for (const f of files) {
  await typeKeys(`base64 -d > ${f.to} <<'B64'`);
  for (let i = 0; i < f.b64.length; i += 76) {
    await typeKeys(f.b64.slice(i, i + 76));
  }
  await typeKeys("B64");
}
const LIMIT = Number(process.env.SESSION_LIMIT_MS ?? 1800000);
await typeLine(
  page,
  sys,
  command,
  new RegExp(`^\\s*${RESULT.source.slice(1)}`),
  LIMIT,
).catch(async (e) => {
  // What the terminal showed when the output never came.
  console.error(
    (await screenText(page, sys)).split("\n").filter((l) => l.trim()).slice(-40)
      .join("\n"),
  );
  throw e;
});
const ttfo = at();
const out = (await screenText(page, sys)).split("\n").map((l) => l.trim())
  .filter((l) => RESULT.test(l)).pop();
const times = [];
const runs = Number(runsArg);
for (let k = 0; k <= runs && runs > 0; k++) {
  const s = performance.now();
  await typeLine(
    page,
    sys,
    `${run}; echo R${k}-$((1000+${k}))`,
    new RegExp(`R${k}-${1000 + k}`),
    3600000,
  );
  if (k > 0) times.push((performance.now() - s) / 1000);
}
clearInterval(sample);
const last = (await screenText(page, sys)).split("\n").map((l) => l.trim())
  .filter((l) => RESULT.test(l)).pop();
console.log(JSON.stringify({
  system: name,
  setting: "browser",
  workload,
  url: sys.url,
  prompt,
  ttfo,
  times,
  out,
  last,
  peakRendererMiB: peak.renderer,
  peakBrowserMiB: peak.all,
  transferredBytes: bytes,
  wsBytes,
  requests,
}));
await ctx.close();
process.exit(0);
