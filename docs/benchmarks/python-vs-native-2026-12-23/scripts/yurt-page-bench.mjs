// Node script (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Runs bench.py in the Yurt playground page in Playwright's Chromium, the way
// a person would: type the files in at the shell prompt, run python3, read the
// JSON lines back from the terminal. Prints them.
// With PYTHON_SET in the environment, installs those packages first.
// Usage: node yurt-page-bench.mjs PAGE_URL BENCHMARKS_DIR WORKLOAD...
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const pythonSet = process.env.PYTHON_SET ?? "";
const [url, benchDir, ...names] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const dirs = names.filter((n) => !n.startsWith("matmul")).map((n) => `bm_${n}`);
const payload = execFileSync("tar", [
  "-cJf",
  "-",
  "-C",
  here,
  "bench.py",
  "python-set.sh",
  ...(dirs.length ? ["-C", path.resolve(benchDir), ...dirs] : []),
], { maxBuffer: 1 << 26 }).toString("base64");

const browser = await chromium.launch({ headless: true });
let ok = false;
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  console.log(JSON.stringify({ browser: browser.version() }));
  // The train this page load is on, from the pins.json the page itself reads.
  const pins = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/pins.json"),
    { timeout: 180000 },
  ).then(async (r) => {
    const train = r.ok() && (await r.json()).train;
    if (!train) throw new Error(`no train in ${r.url()} (${r.status()})`);
    console.log(JSON.stringify({ train }));
  });
  const t0 = performance.now();
  await Promise.all([pins, page.goto(url, { waitUntil: "commit" })]);
  const rows = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".xterm-rows > div")].map((r) =>
        (r.textContent ?? "").replace(/\u00a0/g, " ").trimEnd()
      )
    );
  const until = async (test, limitMs, what) => {
    for (const end = Date.now() + limitMs; Date.now() < end;) {
      const now = await rows();
      if (test(now)) return now;
      await page.waitForTimeout(250);
    }
    throw new Error(
      `no ${what}; the terminal shows:\n${(await rows()).join("\n")}`,
    );
  };
  const type = async (line) => {
    await page.locator(".xterm-helper-textarea").first().focus();
    await page.keyboard.insertText(line);
    await page.keyboard.press("Enter");
  };
  await until((r) => r.some((l) => /^\$\s*$/.test(l)), 180000, "prompt");
  console.log(JSON.stringify({ boot_ms: performance.now() - t0 }));
  await type(
    "stty -echo; PS1=; mkdir -p /tmp/b; cd /tmp/b; until python3 -c 'import numpy' 2>/dev/null; do sleep 0.2; done; clear; echo set-up:done",
  );
  await until((r) => r.includes("set-up:done"), 180000, "Python");
  await type("base64 -d > b.txz <<'B64'");
  for (let i = 0; i < payload.length; i += 1000) {
    await type(payload.slice(i, i + 1000));
  }
  await type("B64");
  await type(
    `python3 -c 'import tarfile; tarfile.open("b.txz").extractall(".", filter="data")'; clear; echo files:$(ls | wc -l)`,
  );
  await until((r) => r.includes(`files:${dirs.length + 3}`), 60000, "files");
  if (pythonSet) {
    await type(
      `clear; sh python-set.sh ${pythonSet} > set.log 2>&1; echo set:$?; tail -5 set.log`,
    );
    const now = await until(
      (r) => r.some((l) => /^set:\d+$/.test(l)),
      600000,
      "Python set",
    );
    if (!now.includes("set:0")) throw new Error(now.join("\n"));
  }
  // One workload per command: its JSON comes back in short base64 rows.
  for (const name of names) {
    await type(
      `clear; python3 bench.py . ${name} > out 2> err; echo rc:$?; base64 -w 100 out; echo end:${name}`,
    );
    const now = await until((r) => r.includes(`end:${name}`), 600000, name);
    const from = now.findIndex((l) => /^rc:\d+$/.test(l));
    if (now[from] !== "rc:0") throw new Error(`${name}: ${now.join("\n")}`);
    const text = Buffer.from(
      now.slice(from + 1, now.indexOf(`end:${name}`)).join(""),
      "base64",
    ).toString();
    for (const line of text.trim().split("\n")) {
      console.log(JSON.stringify(JSON.parse(line)));
    }
  }
  ok = true;
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
