import { partDigests } from "../src/image_parts.ts";
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  INTEGRITY_FILES,
  sha256Hex,
  SLIM_IMAGE_NAME,
} from "../src/integrity.ts";
import { cspSources, inlineScriptHashes } from "../src/csp.ts";
import { StoreLogWriter } from "../src/store_log.ts";
import { PREVIEW_FILES } from "../scripts/lib/gh_pages_preview.ts";

Deno.test("static build emits isolated playground deployment", async () => {
  const script = await Deno.readTextFile(
    new URL("../scripts/build-static.ts", import.meta.url),
  );
  for (
    const value of [
      '"dist"',
      '"public"',
      '"artifacts"',
      '"_headers"',
      '"yurt_kernel.wasm"',
      "IMAGE_NAME",
      '"worker_bootstrap.js"',
      "ISOLATION_HEADERS",
      "headersFile",
    ]
  ) {
    assertStringIncludes(script, value);
  }
});

Deno.test("a self-hosted server's build ships nothing that needs another host", async () => {
  const repoRoot = new URL("..", import.meta.url);
  const has = (path: string) =>
    Deno.stat(new URL(path, repoRoot)).then(() => true, () => false);
  if (!await has("artifacts/playground.yurtimg")) {
    if (Deno.env.get("PLAYGROUND_REQUIRE_ARTIFACTS") === "1") {
      throw new Error("pinned artifacts are required but missing");
    }
    console.log("SKIP: pinned artifacts not present");
    return;
  }
  // Before the hosted build below, which leaves dist/ as other scripts expect.
  const { buildStaticSite, stampedServiceWorker } = await import(
    "../scripts/build-static.ts"
  );
  await buildStaticSite({ server: true });
  const dist = (path: string) => Deno.readTextFile(new URL(path, distUrl));
  const distUrl = new URL("dist/", repoRoot);
  assertEquals(/https?:/.test(await dist("_headers")), false);
  assertEquals(JSON.parse(await dist("config/network.json")).relay, null);
  // The worker of an earlier build gives way: its bytes carry the policy.
  assertEquals(
    await dist("jupyter/service-worker.js"),
    await stampedServiceWorker(
      await Deno.readTextFile(
        new URL("public/jupyter/service-worker.js", repoRoot),
      ),
      await dist("_headers"),
    ),
  );
  assertStringIncludes(
    await dist("jupyter/jupyter-lite.json"),
    "@jupyterlab/help-extension:resources",
  );
  assertStringIncludes(
    await dist("index.html"),
    "<strong>This server</strong>",
  );
  for (
    const file of [
      "llm",
      "llm_worker.bundle.js",
      "og-image.jpg",
      "config/agent-models.json",
      "playwright-core.tgz",
      "yurt-browser-bridge.zip",
    ]
  ) {
    assertEquals(await has(`dist/${file}`), false, file);
  }
  // A chunk refused once a session is over is a disk error in the sandbox.
  assertEquals(await has("dist/image-chunks"), false);
  const pins = JSON.parse(await dist("pins.json"));
  assertEquals(typeof pins.browserImage.sha256, "string");
  assertEquals(
    [pins.browserImage.chunkIndex, pins.keptImageChunks],
    [undefined, undefined],
  );
  for (
    const file of [
      "integrity.json",
      "boot.bundle.js",
      "pins.json",
      "snapshot-bridge.js",
    ]
  ) {
    assertEquals(await has(`dist/${file}`), true, file);
  }
});

Deno.test("static build writes every file the pages need", async () => {
  // The script used to copy public/xterm.css, which never existed: the dev
  // server maps /xterm.css to the npm package. Exercise the build itself so a
  // missing input fails here, not in the deploy job.
  const repoRoot = new URL("..", import.meta.url);
  const artifacts = ["yurt_kernel.wasm", "playground.yurtimg"].map((name) =>
    new URL(`artifacts/${name}`, repoRoot)
  );
  const haveArtifacts = artifacts.every((url) => {
    try {
      return Deno.statSync(url).isFile;
    } catch {
      return false;
    }
  });
  if (!haveArtifacts) {
    if (Deno.env.get("PLAYGROUND_REQUIRE_ARTIFACTS") === "1") {
      throw new Error("pinned artifacts are required but missing");
    }
    console.log("SKIP: pinned artifacts not present");
    return;
  }
  const { buildStaticSite } = await import("../scripts/build-static.ts");
  await buildStaticSite();
  for (
    const file of [
      "index.html",
      "terminal.html",
      "unsupported.html",
      "boot.bundle.js",
      "coordinator.bundle.js",
      "worker_bootstrap.js",
      "xterm.css",
      "pins.json",
      "yurt_kernel.wasm",
      "playground.yurtimg.parts.json",
      "_headers",
      "verify.js",
      "integrity.json",
      "agent.css",
      "favicon.ico",
      "llm_worker.bundle.js",
      "llm/models.json",
      "llm/wasm/litertlm_wasm_internal.js",
      "llm/wasm/litertlm_wasm_internal.wasm.gz",
      "llm/wasm/litertlm_wasm_compat_asyncify_internal.wasm.gz",
      // The Playwright demo's (src/playwright_assets.ts).
      "playwright-core.tgz",
      "yurt-browser-bridge.zip",
      // The agent's model list, which the page reads from its own site.
      "config/agent-models.json",
    ]
  ) {
    const stat = await Deno.stat(new URL(`dist/${file}`, repoRoot));
    if (stat.size === 0) throw new Error(`dist/${file} is empty`);
  }
  // The list as committed: a deploy ships the tree it was built from (#368).
  assertEquals(
    await Deno.readTextFile(new URL("dist/config/agent-models.json", repoRoot)),
    await Deno.readTextFile(new URL("config/agent-models.json", repoRoot)),
  );
  // The extension's zip holds what Load unpacked needs.
  const listing = new TextDecoder().decode(
    (await new Deno.Command("unzip", {
      args: ["-Z1", new URL("dist/yurt-browser-bridge.zip", repoRoot).pathname],
      stdout: "piped",
    }).output()).stdout,
  ).trim().split("\n").map((name) => name.replace(/^\.\//, "")).sort();
  assertEquals(listing, [
    "approve.html",
    "approve.js",
    "bridge.js",
    "manifest.json",
  ]);
  // Notebook 7's commands open tree/, consoles/ and edit/ in new tabs; each is
  // an app the JupyterLite build must emit, or Pages answers with the home
  // page at the wrong path and a Start button that does nothing (#73).
  for (
    const file of [
      "index.html",
      "notebooks/index.html",
      "lab/index.html",
      "tree/index.html",
      "consoles/index.html",
      "edit/index.html",
    ]
  ) {
    const stat = await Deno.stat(new URL(`dist/jupyter/${file}`, repoRoot));
    if (stat.size === 0) throw new Error(`dist/jupyter/${file} is empty`);
  }
  // A production build carries nothing of the GitHub Pages preview's
  // (scripts/lib/gh_pages_preview.ts): no isolation worker, the pages and
  // JupyterLite's worker as they are in public/.
  for (const file of PREVIEW_FILES) {
    assertEquals(
      await Deno.stat(new URL(`dist/${file}`, repoRoot)).then(
        () => true,
        () => false,
      ),
      false,
      file,
    );
  }
  for (
    const file of [
      "index.html",
      "terminal.html",
      "unsupported.html",
      "snapshot.html",
      "jupyter/jupyter-lite.json",
      "jupyter/lab/index.html",
    ]
  ) {
    assertEquals(
      await Deno.readFile(new URL(`dist/${file}`, repoRoot)),
      await Deno.readFile(new URL(`public/${file}`, repoRoot)),
      file,
    );
  }
  // A 404.html stops Pages' SPA fallback, so a path the site does not have
  // says so instead of serving a broken copy of the home page (#73).
  const notFound = await Deno.readTextFile(new URL("dist/404.html", repoRoot));
  assertStringIncludes(notFound, 'href="/"');
  assertEquals(await inlineScriptHashes(notFound), []);
  // integrity.json hashes the files as they sit in dist/; the image is the
  // exception, published in parts, and the parts check below proves those add
  // back up to the artifact this hash is taken over.
  const integrity = JSON.parse(
    await Deno.readTextFile(new URL("dist/integrity.json", repoRoot)),
  );
  // The slim image is listed when the site ships one.
  const slim = await Deno.stat(
    new URL(`artifacts/${SLIM_IMAGE_NAME}`, repoRoot),
  ).then(() => true, () => false);
  assertEquals(
    Object.keys(integrity.files),
    slim ? [...INTEGRITY_FILES, SLIM_IMAGE_NAME] : [...INTEGRITY_FILES],
  );
  for (const name of INTEGRITY_FILES) {
    const dir = name.endsWith(".yurtimg") ? "artifacts" : "dist";
    assertEquals(
      integrity.files[name],
      await sha256Hex(await Deno.readFile(new URL(`${dir}/${name}`, repoRoot))),
      name,
    );
  }
  // The deployed headers carry the isolation trio and both CSP rules, with
  // every built page's inline scripts allowed by hash (the JupyterLite
  // bootstraps change hash with each build, so they are derived, not typed).
  const headers = await Deno.readTextFile(new URL("dist/_headers", repoRoot));
  // JupyterLite's service worker carries this build's policy hash, so a
  // browser that installed it under an older policy replaces it (#390).
  const worker = await Deno.readTextFile(
    new URL("dist/jupyter/service-worker.js", repoRoot),
  );
  const { stampedServiceWorker } = await import("../scripts/build-static.ts");
  assertEquals(
    worker,
    await stampedServiceWorker(
      await Deno.readTextFile(
        new URL("public/jupyter/service-worker.js", repoRoot),
      ),
      headers,
    ),
  );
  for (
    const value of [
      "Cross-Origin-Opener-Policy: same-origin",
      "Cross-Origin-Embedder-Policy: require-corp",
      "Cross-Origin-Resource-Policy: same-origin",
      "Permissions-Policy: camera=(), microphone=(), geolocation=()",
      "/jupyter/*\n  ! Content-Security-Policy\n  Content-Security-Policy: ",
    ]
  ) {
    assertStringIncludes(headers, value);
  }
  const [siteRule, jupyterRule] = headers.split("/jupyter/*");
  const siteConnect = cspSources(
    siteRule.split("Content-Security-Policy: ")[1],
    "connect-src",
  );
  for (
    const source of [
      "'self'",
      "https://huggingface.co",
      "https://*.hf.co",
      "https://packages.yurtos.com/",
      "https://raw.githubusercontent.com/YurtOS/yurt-playground/",
      "https://api.github.com/repos/YurtOS/yurt-playground/git/matching-refs/snapshots/",
    ]
  ) {
    assertEquals(siteConnect.includes(source), true, source);
  }
  // A build that did not ask for analytics (`--web-analytics`, production
  // only) has no beacon and no beacon origins: the desktop app and the
  // previews ship this build.
  assertEquals(headers.includes("cloudflareinsights"), false);
  for (const page of ["index.html", "snapshot.html", "unsupported.html"]) {
    const html = await Deno.readTextFile(new URL(`dist/${page}`, repoRoot));
    assertEquals(html.includes("cloudflareinsights"), false, page);
  }
  assertEquals(siteRule.includes("'unsafe-eval'"), false);
  assertEquals(jupyterRule.includes("'unsafe-eval'"), true);
  // The model download is the home page's; JupyterLite stays on the origin.
  assertEquals(jupyterRule.includes("huggingface"), false);
  // The home page ships no inline script, so its rule carries no hash.
  assertEquals(
    await inlineScriptHashes(
      await Deno.readTextFile(new URL("dist/index.html", repoRoot)),
    ),
    [],
  );
  assertEquals(siteRule.includes("'sha256-"), false);
  for (
    const file of [
      "dist/jupyter/notebooks/index.html",
      "dist/jupyter/lab/index.html",
    ]
  ) {
    const hashes = await inlineScriptHashes(
      await Deno.readTextFile(new URL(file, repoRoot)),
    );
    assertEquals(hashes.length > 0, true, `${file} has no inline script`);
    for (const hash of hashes) assertStringIncludes(jupyterRule, hash);
  }
  // Cloudflare Pages refuses any file over 25 MiB (deploy run 34841044263
  // died on the 86.9 MB image), so the image ships in parts that add back
  // up to the pinned blob byte for byte.
  const manifest = JSON.parse(
    await Deno.readTextFile(
      new URL("dist/playground.yurtimg.parts.json", repoRoot),
    ),
  ) as { size: number; parts: string[] };
  const image = await Deno.readFile(
    new URL("artifacts/playground.yurtimg", repoRoot),
  );
  assertEquals(manifest.size, image.byteLength);
  let offset = 0;
  for (const part of manifest.parts) {
    const bytes = await Deno.readFile(new URL(`dist/${part}`, repoRoot));
    assertEquals(
      bytes.byteLength <= 25 * 1024 * 1024,
      true,
      `${part} exceeds the Pages cap`,
    );
    assertEquals(bytes, image.subarray(offset, offset + bytes.byteLength));
    offset += bytes.byteLength;
  }
  assertEquals(offset, image.byteLength);
  for await (const entry of Deno.readDir(new URL("dist", repoRoot))) {
    const stat = await Deno.stat(new URL(`dist/${entry.name}`, repoRoot));
    assertEquals(
      stat.size <= 25 * 1024 * 1024,
      true,
      `dist/${entry.name} exceeds the Pages cap`,
    );
  }
});

Deno.test("the static build publishes a sandbox snapshot only when it is the pinned one, built from the pins", async () => {
  const { snapshotMatchesPins } = await import("../scripts/build-static.ts");
  const { BOOT_SETUP, encodeSandboxSnapshot } = await import(
    "../src/sandbox_snapshot.ts"
  );
  const hex = (c: string) => c.repeat(64);
  const pin = (sha256: string) => ({
    repo: "r",
    rev: "v",
    build: "b",
    path: "p",
    sha256,
  });
  const built = {
    kernelSha256: hex("a"),
    kernelRev: "v",
    sealVersion: 10,
    bootSetup: BOOT_SETUP,
    imageSha256: hex("b"),
    pythonSealSha256: hex("c"),
    pythonSet: "b/python@3.14.7-yurt_0:0123456789abcdef",
  };
  const seal = {
    version: 10 as const,
    kernelToken: 1n,
    kernelMemory: new Uint8Array(64),
    processes: [],
    hostWaits: [],
    sharedBackings: [],
    tcpReceive: [],
    hostMounts: [],
    startupMounts: null,
    hostFiles: [],
    hostDirectories: [],
    hostHandleCounters: { file: 0n, selector: 0n },
    monotonicNs: 0n,
    realtimeOffsetNs: 0n,
    kernelBuildDigest: Uint8Array.from(
      built.kernelSha256.match(/../g)!,
      (h) => parseInt(h, 16),
    ),
    captureWallNs: 1n,
    realtimePinNs: null,
    executor: { contexts: [], freeScratch: [] },
  };
  const encode = async (builtFrom: typeof built) =>
    new Uint8Array(
      await (await encodeSandboxSnapshot(seal, builtFrom)).arrayBuffer(),
    );
  const file = await encode(built);
  const pins = {
    kernelWasm: pin(built.kernelSha256),
    image: pin("full"),
    browserImage: pin(built.imageSha256),
    pythonSeal: { sha256: built.pythonSealSha256 },
    snapshot: {
      releaseRepo: "YurtOS/yurt-playground",
      format: 4,
      release: "snapshot-t",
      sha256: await sha256Hex(file),
      size: file.byteLength,
      parts: await partDigests(file),
      builtFrom: built,
      memoryBytes: 64,
    },
  };
  const dir = await Deno.makeTempDir();
  const warned: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warned.push(args);
  try {
    const path = `${dir}/sandbox.seal.zip`;
    await Deno.writeFile(path, file);
    assertEquals(await snapshotMatchesPins(path, pins, "desktop", false), true);
    assertEquals(warned.length, 0);
    // Unasked, the pins' own record decides: today's kernel.
    assertEquals(await snapshotMatchesPins(path, pins), true);
    assertEquals(warned.length, 0);
    // A zip of the memory alone is not published for a store-root kernel.
    assertEquals(await snapshotMatchesPins(path, pins, "desktop", true), false);
    assertStringIncludes(
      String(warned.at(-1)),
      "holds the kernel memory alone",
    );
    warned.length = 0;
    // Not the pinned file (a local capture, an older download).
    const other = await encode({ ...built, imageSha256: hex("d") });
    await Deno.writeFile(path, other);
    assertEquals(
      await snapshotMatchesPins(path, pins, "desktop", false),
      false,
    );
    assertStringIncludes(String(warned.at(-1)), "not the pinned");
    // The pinned file, but the pin's parts are not its parts.
    await Deno.writeFile(path, file);
    warned.length = 0;
    assertEquals(
      await snapshotMatchesPins(
        path,
        {
          ...pins,
          snapshot: {
            ...pins.snapshot,
            parts: {
              ...pins.snapshot.parts,
              sha256: pins.snapshot.parts.sha256.map(() => hex("0")),
            },
          },
        },
        "desktop",
        false,
      ),
      false,
    );
    assertStringIncludes(String(warned.at(-1)), "not the pinned parts");
    // The pin itself is of another train's image.
    assertEquals(
      await snapshotMatchesPins(
        path,
        {
          ...pins,
          browserImage: pin(hex("e")),
        },
        "desktop",
        false,
      ),
      false,
    );
    assertStringIncludes(String(warned.at(-1)), `imageSha256 ${hex("b")}`);
    // No snapshot pinned at all.
    const { snapshot: _snapshot, ...unpinned } = pins;
    assertEquals(
      await snapshotMatchesPins(path, unpinned, "desktop", false),
      false,
    );
    warned.length = 0;
    // Unasked, a store-root record in the pins is the rule too: the
    // memory-only zip is left out.
    const storeRoot = {
      ...pins,
      kernelWasm: { ...pins.kernelWasm, rootStore: true as const },
    };
    assertEquals(await snapshotMatchesPins(path, storeRoot), false);
    assertStringIncludes(
      String(warned.at(-1)),
      "holds the kernel memory alone",
    );
    warned.length = 0;
    // A file that carries a store its pin does not name is caught by the
    // file's own check, on a kernel without one.
    const log = new StoreLogWriter();
    log.write("journal-a", 0, new Uint8Array(8).fill(1));
    log.setLength("journal-a", 8);
    log.write("meta", 0, new Uint8Array(76).fill(2));
    log.setLength("meta", 76);
    const withStore = new Uint8Array(
      await (await encodeSandboxSnapshot({
        ...seal,
        rootStore: {
          identity: {
            lineage: "11".repeat(16),
            sequence: "1",
            hash: "22".repeat(32),
          },
          lower: { bytes: 1024, sha256: hex("f") },
          ...log.finish(),
          log: log.chunks,
        },
      }, built)).arrayBuffer(),
    );
    await Deno.writeFile(path, withStore);
    assertEquals(
      await snapshotMatchesPins(path, {
        ...pins,
        snapshot: {
          ...pins.snapshot,
          sha256: await sha256Hex(withStore),
          size: withStore.byteLength,
        },
      }),
      false,
    );
    assertStringIncludes(String(warned.at(-1)), "carries a YurtFS root store");
  } finally {
    console.warn = warn;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("JupyterLite's service worker changes with the site's policy, and only with it", async () => {
  const { stampedServiceWorker } = await import("../scripts/build-static.ts");
  const script = '"use strict";self.addEventListener("fetch",onFetch);';
  const before = await stampedServiceWorker(script, "connect-src 'self'");
  const after = await stampedServiceWorker(
    script,
    "connect-src 'self' https://challenges.cloudflare.com",
  );
  // A new policy is new bytes: the browser installs the new worker.
  assertEquals(before === after, false);
  assertStringIncludes(before, script);
  // Stamping a stamped worker again replaces its stamp, never piles up.
  assertEquals(
    await stampedServiceWorker(before, "connect-src 'self'"),
    before,
  );
  assertEquals(
    await stampedServiceWorker(
      before,
      "connect-src 'self' https://challenges.cloudflare.com",
    ),
    after,
  );
});
