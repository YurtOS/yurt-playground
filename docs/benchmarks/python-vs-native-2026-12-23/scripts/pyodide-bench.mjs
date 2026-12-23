// Node script (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Runs bench.py in Pyodide, in a worker of a page in Playwright's Chromium,
// and prints its JSON lines. The page is served from PYODIDE_DIR (the
// unpacked `pyodide` npm package, plus its NumPy wheel).
// Usage: node pyodide-bench.mjs PYODIDE_DIR BENCHMARKS_DIR WORKLOAD...
import { createServer } from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const [pyodideDir, benchDir, ...names] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const files = { "bench.py": readFileSync(path.join(here, "bench.py"), "utf8") };
for (const d of readdirSync(benchDir)) {
  const dir = path.join(benchDir, d);
  if (!d.startsWith("bm_") || !statSync(dir).isDirectory()) continue;
  if (!names.includes(d.slice(3))) continue;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".py"))) {
    files[`${d}/${f}`] = readFileSync(path.join(dir, f), "utf8");
  }
}
const worker = `
import { loadPyodide } from "/pyodide.mjs";
const { files, names } = await (await fetch("/job.json")).json();
const t0 = performance.now();
const py = await loadPyodide({
  indexURL: "/",
  stdout: (line) => postMessage({ line }),
  stderr: (line) => postMessage({ err: line }),
});
postMessage({ line: JSON.stringify({ boot_ms: performance.now() - t0 }) });
try {
  if (names.some((n) => n.startsWith("matmul"))) await py.loadPackage("numpy");
  for (const [name, text] of Object.entries(files)) {
    const to = "/b/" + name;
    py.FS.mkdirTree(to.slice(0, to.lastIndexOf("/")));
    py.FS.writeFile(to, text);
  }
  py.globals.set("argv", py.toPy(["bench.py", "/b", ...names]));
  py.runPython("import sys; sys.argv = list(argv); exec(compile(open('/b/bench.py').read(), 'bench.py', 'exec'), {'__name__': '__main__'})");
  postMessage({ done: true });
} catch (e) {
  postMessage({ err: String(e), failed: true });
}`;
const TYPES = {
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".html": "text/html",
};
const server = createServer((req, res) => {
  const own = {
    "/": ["text/html", "<!doctype html><title>Pyodide benchmark</title>"],
    "/worker.mjs": ["text/javascript", worker],
    "/job.json": ["application/json", JSON.stringify({ files, names })],
  }[req.url];
  // Isolated, as the Yurt page is, so both get the same timer resolution.
  const head = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  };
  try {
    const body = own?.[1] ??
      readFileSync(path.join(pyodideDir, path.basename(req.url)));
    const type = own?.[0] ?? TYPES[path.extname(req.url)] ??
      "application/octet-stream";
    res.writeHead(200, { ...head, "Content-Type": type }).end(body);
  } catch {
    res.writeHead(404, head).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ headless: true });
let ok = false;
try {
  const page = await browser.newPage();
  console.log(JSON.stringify({ browser: browser.version() }));
  await page.exposeFunction("report", (m) => {
    if (m.line) console.log(m.line);
    if (m.err) console.error(m.err);
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  ok = await page.evaluate(() =>
    new Promise((resolve) => {
      const w = new Worker("/worker.mjs", { type: "module" });
      w.onmessage = async ({ data }) => {
        await report(data);
        if (data.done || data.failed) resolve(!!data.done);
      };
      w.onerror = (e) => {
        report({ err: e.message ?? "worker failed" });
        resolve(false);
      };
    })
  );
} finally {
  await browser.close();
  server.close();
}
process.exit(ok ? 0 : 1);
