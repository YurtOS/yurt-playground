import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  handlePlaygroundRequest,
  resolvePlaygroundPath,
} from "../src/serve.ts";
import { directoryRule, ISOLATION_HEADERS } from "../src/site_files.ts";
import { kernelImportMap, resolveKernelRoot } from "../scripts/serve.ts";

const isolation = {
  coop: "same-origin",
  coep: "require-corp",
  corp: "same-origin",
};

Deno.test("relative YURT_KERNEL_ROOT resolves from the repository root", () => {
  assertEquals(
    resolveKernelRoot(
      "../yurtos-kernel",
      "/workspace/yurt-playground",
    ),
    "/workspace/yurtos-kernel",
  );
});

Deno.test("the bundle import map resolves a relative kernel root", () => {
  // CI passes YURT_KERNEL_ROOT=../yurtos-kernel. A relative specifier in
  // public/import-map.json resolves against public/, not the repo root, so it
  // has to be absolute by the time it is written.
  const { imports } = kernelImportMap("../yurtos-kernel");
  for (const key of ["@yurt/kernel-host-interface-js", "@yurt/tar-image"]) {
    const specifier = imports[key];
    assertEquals(
      specifier.startsWith(resolveKernelRoot("../yurtos-kernel")),
      true,
      `${key} is not an absolute kernel path: ${specifier}`,
    );
  }
});

Deno.test("the bundle import map maps every package the kernel's browser host imports", async () => {
  // deno bundle takes public/import-map.json instead of the kernel's deno.json
  // imports, so a package the kernel host starts importing (hash-wasm, #4394)
  // fails the page bundle until it is listed here too. The scan covers the
  // two kernel trees the map points into (@yurt/kernel-host-interface-js,
  // @yurt/worker-bootstrap and @yurt/tar-image), test files excluded.
  const { kernelPath, imports } = kernelImportMap(
    Deno.env.get("YURT_KERNEL_ROOT") ?? "../yurtos-kernel",
  );
  const roots = [
    "packages/kernel-host-interface-js",
    "packages/runner/src/vfs",
  ].map((dir) => join(kernelPath, dir));
  const missing = new Set<string>();
  async function scan(dir: string): Promise<void> {
    for await (const entry of Deno.readDir(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        if (!/^(__tests__|tests?|node_modules)$/.test(entry.name)) {
          await scan(path);
        }
        continue;
      }
      if (!entry.isFile || !entry.name.endsWith(".ts")) continue;
      if (/[._]test\.ts$/.test(entry.name)) continue;
      const text = await Deno.readTextFile(path);
      for (
        const match of text.matchAll(
          /^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gm,
        )
      ) {
        const specifier = match[1];
        if (/^(\.|\/|node:|npm:|jsr:|https?:)/.test(specifier)) continue;
        if (!(specifier in imports)) {
          missing.add(`${specifier} (${path.slice(kernelPath.length + 1)})`);
        }
      }
    }
  }
  for (const root of roots) await scan(root);
  assertEquals(
    [...missing].sort(),
    [],
    "packages missing from kernelImportMap",
  );
});

Deno.test("playground HTTP responses carry COOP/COEP", async () => {
  const res = await handlePlaygroundRequest(new Request("http://playground/"));
  assertEquals(res.headers.get("Cross-Origin-Opener-Policy"), isolation.coop);
  assertEquals(
    res.headers.get("Cross-Origin-Embedder-Policy"),
    isolation.coep,
  );
  assertEquals(
    res.headers.get("Cross-Origin-Resource-Policy"),
    isolation.corp,
  );
  // The workspace page: the terminal, and the one action that boots it.
  const html = await res.text();
  assertEquals(html.includes('id="term"'), true);
  assertEquals(html.includes('data-testid="start-sandbox"'), true);
});

Deno.test("the dev server serves the agent's model list from config/ (#368)", () => {
  assertEquals(
    resolvePlaygroundPath("/config/agent-models.json"),
    join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "config",
      "agent-models.json",
    ),
  );
});

Deno.test("path resolver rejects a .. segment", () => {
  assertEquals(resolvePlaygroundPath("/foo/../index.html"), null);
  assertEquals(resolvePlaygroundPath("/../../pins.json"), null);
});

Deno.test("handler rejects a malformed percent-encoding", async () => {
  const res = await handlePlaygroundRequest(
    new Request("http://playground/%zz"),
  );
  assertEquals(res.status, 404);
  assertEquals(res.headers.get("Cross-Origin-Opener-Policy"), isolation.coop);
  await res.body?.cancel();
});

Deno.test("worker bootstrap is served as a JS module", async () => {
  const publicDir = join(dirname(fileURLToPath(import.meta.url)), "../public");
  const workerPath = join(publicDir, "worker_bootstrap.js");
  // The real bundle, when ensureBundle has written one, is left alone: this
  // used to overwrite it with a stub and delete it afterwards, and the
  // pre-commit run of this suite took a running dev server's leader Worker
  // script away under it (every sandbox boot then failed with
  // kernel_spawn_process rc=-5, the notebook and the terminal alike).
  let created = false;
  try {
    await Deno.stat(workerPath);
  } catch {
    await Deno.writeTextFile(workerPath, "export {};\n");
    created = true;
  }
  try {
    const res = await handlePlaygroundRequest(
      new Request("http://playground/worker_bootstrap.js"),
    );
    assertEquals(res.status, 200);
    assertEquals(
      res.headers.get("content-type"),
      "text/javascript; charset=utf-8",
    );
    await res.body?.cancel();
  } finally {
    if (created) await Deno.remove(workerPath);
  }
});

Deno.test("/favicon.ico is served as an icon, not a 404 (#247)", async () => {
  // JupyterLite's Notebook page names no icon, so the browser asks for the
  // site root's /favicon.ico.
  const res = await handlePlaygroundRequest(
    new Request("http://playground/favicon.ico"),
  );
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "image/x-icon");
  const bytes = new Uint8Array(await res.arrayBuffer());
  // ICONDIR: reserved 0, type 1 (icon), at least one image.
  assertEquals([...bytes.subarray(0, 4)], [0, 0, 1, 0]);
  assertEquals(bytes[4] > 0, true);
});

Deno.test("handler 404s also carry isolation headers", async () => {
  const res = await handlePlaygroundRequest(
    new Request("http://playground/nope"),
  );
  assertEquals(res.status, 404);
  assertEquals(res.headers.get("Cross-Origin-Opener-Policy"), isolation.coop);
  assertEquals(
    res.headers.get("Cross-Origin-Embedder-Policy"),
    isolation.coep,
  );
  await res.body?.cancel();
});

Deno.test("dev server applies Pages' directory rule to the Jupyter apps", async () => {
  // Same rule as the desktop server (#73): `/jupyter/<app>` redirects to its
  // slash form with the query kept, and the slash form serves the index.
  // handlePlaygroundRequest resolves against the repository's public/, where
  // the JupyterLite site exists only after a build, so the rule runs on a
  // directory made here.
  const dir = await Deno.makeTempDir({ prefix: "serve-directory-rule-" });
  try {
    await Deno.mkdir(join(dir, "jupyter"));
    const bare = await directoryRule(
      join(dir, "jupyter"),
      new URL("http://playground/jupyter?path=welcome.ipynb"),
    );
    assert(bare instanceof Response);
    assertEquals(bare.status, 308);
    assertEquals(bare.headers.get("location"), "/jupyter/?path=welcome.ipynb");
    assertEquals(
      bare.headers.get("Cross-Origin-Opener-Policy"),
      isolation.coop,
    );
    assertEquals(
      await directoryRule(
        join(dir, "jupyter"),
        new URL("http://playground/jupyter/?path=welcome.ipynb"),
      ),
      join(dir, "jupyter", "index.html"),
    );
    assertEquals(
      await directoryRule(
        join(dir, "missing"),
        new URL("http://playground/missing"),
      ),
      null,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the dev server serves the bridge extension's zip, with every file in it", async () => {
  const res = await handlePlaygroundRequest(
    new Request("http://playground/yurt-browser-bridge.zip"),
  );
  assertEquals(res.status, 200);
  assertEquals(res.headers.get("content-type"), "application/zip");
  const bytes = new Uint8Array(await res.arrayBuffer());
  // A zip (local file header "PK\x03\x04") naming the extension's files.
  assertEquals([...bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const names = new TextDecoder("latin1").decode(bytes);
  for (
    const file of ["manifest.json", "bridge.js", "approve.html", "approve.js"]
  ) {
    assertEquals(names.includes(file), true, file);
  }
});

Deno.test("every response denies the powerful features a guest could prompt for", () => {
  // Script that runs in the page origin must not be able to raise camera,
  // microphone or location prompts under the playground's name
  // (yurt-sandbox#382). Clipboard and GPU stay: the terminal and agent use them.
  const denied = ISOLATION_HEADERS["Permissions-Policy"].split(", ");
  for (
    const feature of [
      "camera",
      "microphone",
      "geolocation",
      "usb",
      "serial",
      "bluetooth",
      "hid",
      "payment",
      "display-capture",
      "midi",
      "accelerometer",
      "gyroscope",
      "magnetometer",
      "xr-spatial-tracking",
    ]
  ) {
    assertEquals(denied.includes(`${feature}=()`), true, feature);
  }
  // The terminal and the agent need these.
  assertEquals(
    denied.some((d) => /^(clipboard|gpu|fullscreen)/.test(d)),
    false,
  );
});
