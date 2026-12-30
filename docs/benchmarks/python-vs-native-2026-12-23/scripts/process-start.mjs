// Node script (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Times a shell loop that starts small programs, in the Yurt playground page
// in Playwright's Chromium. Prints JSON lines: ms per command for each of
// LOOPS loops of N commands, after one loop thrown away. `empty` is the cost of
// the loop itself, with nothing started. `python` runs PYTHON_N per loop.
// Usage: node process-start.mjs PAGE_URL [LOOPS] [N] [PYTHON_N]
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const [url, loops = "7", n = "40", pythonN = "5"] = process.argv.slice(2);
const commands = {
  empty: ":",
  true: "/bin/true",
  pipe: "/bin/true | /bin/cat",
  python: "python3 -c pass",
};
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  const pins = page.waitForResponse(
    (r) => new URL(r.url()).pathname.endsWith("/pins.json"),
    { timeout: 180000 },
  ).then((r) => r.json());
  await page.goto(url, { waitUntil: "commit" });
  const { train, kernelWasm } = await pins;
  if (!train || !kernelWasm?.rev) throw new Error("no train in pins.json");
  await page.waitForFunction(
    () => globalThis.yurt?.ready.then(() => true),
    null,
    {
      timeout: 180000,
    },
  );
  // What the page starts on its own (Python, Jupyter) must not compete.
  await page.waitForTimeout(20000);
  console.log(JSON.stringify({
    browser: browser.version(),
    train,
    kernel: kernelWasm.rev,
  }));
  for (const [name, cmd] of Object.entries(commands)) {
    const ms = await page.evaluate(async ([cmd, loops, n]) => {
      const line =
        `i=0; while [ $i -lt ${n} ]; do ${cmd} || exit 9; i=$((i+1)); done; echo ran:$i`;
      const times = [];
      for (let k = 0; k <= loops; k++) {
        const t0 = performance.now();
        const r = await globalThis.yurt.exec(line);
        times.push((performance.now() - t0) / n);
        if (r.code !== 0 || r.stdout !== `ran:${n}\n` || r.stderr) {
          throw new Error(JSON.stringify(r));
        }
      }
      return times.slice(1);
    }, [cmd, Number(loops), Number(name === "python" ? pythonN : n)]);
    console.log(JSON.stringify({ command: name, ms }));
  }
} finally {
  await browser.close();
}
