#!/usr/bin/env -S deno run --allow-read --allow-write --allow-env --allow-run
import {
  BRIDGE_EXTENSION_ZIP,
  bridgeExtensionZip,
  PLAYWRIGHT_CORE_TGZ,
  playwrightCoreTarball,
} from "../src/playwright_assets.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBundle } from "./serve.ts";
import {
  LITERT_WASM_DIR,
  offeredModelIds,
  XTERM_CSS_PATH,
} from "../src/serve.ts";
import { ISOLATION_HEADERS } from "../src/site_files.ts";
import { headersFile, inlineScriptHashes } from "../src/csp.ts";
import {
  imagePartRange,
  imagePartsManifest,
  partDigests,
  PYTHON_SEAL_NAME,
} from "../src/image_parts.ts";
import {
  IMAGE_NAME,
  INTEGRITY_FILES,
  integrityManifest,
  SLIM_IMAGE_NAME,
} from "../src/integrity.ts";
import { loadPins, type Pins } from "../src/pins.ts";
import {
  IMAGE_CHUNKS_DIR,
  SERVED_INDEX_NAME,
} from "../src/image_chunk_paths.ts";
import { checkChunkDir } from "./produce-image-chunks.ts";
import { keptImageChunkPins } from "./install-image-chunks.ts";
import { AGENT_MODELS_PATH } from "../src/agent_models_config.ts";
import {
  NETWORK_CONFIG_PATH,
  networkConfigJson,
} from "../src/network_config.ts";
import { checkNotebookFile } from "./lib/notebook_release.ts";
import { checkSnapshotFile, kernelRootIsStore } from "./lib/snapshot_file.ts";
import {
  PREVIEW_SNAPSHOT_KINDS,
  writeGhPagesPreview,
} from "./lib/gh_pages_preview.ts";
import {
  otherHosts,
  serverHtml,
  serverJupyterConfig,
  withoutTrustLink,
} from "./lib/server_page.ts";
import {
  BEACON_PAGES,
  WEB_ANALYTICS_TOKEN,
  withBeacon,
} from "../src/web_analytics.ts";
import {
  pinnedNotebookImage,
  pinnedSnapshot,
  RELEASE_KINDS,
  type ReleaseKind,
  SnapshotMismatch,
} from "../src/sandbox_snapshot.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(repoRoot, "public");
const artifactsDir = join(repoRoot, "artifacts");
const distDir = join(repoRoot, "dist");

const STATIC_FILES = [
  "index.html",
  "terminal.html",
  "unsupported.html",
  // Its presence stops Cloudflare Pages' SPA fallback: an unknown path gets
  // this and a 404 instead of the home page with assets that do not resolve.
  "404.html",
  "boot.bundle.js",
  "coordinator.bundle.js",
  // The continuous-snapshot demo.
  "snapshot.html",
  "snapshot_page.bundle.js",
  "snapshot.bundle.js",
  "demo/primes.wasm",
  // The suspend/resume notebook kernel (jupyterlite/, `yurt-snapshot`).
  "snapshot-bridge.js",
  "notebook_kernel.bundle.js",
  "demo/cell_server.py",
  "worker_bootstrap.js",
  "playground-bridge.js",
  "verify.js",
  // The page asks whether it is the desktop app; on the hosted site the
  // answer is no, said in JSON rather than as a 404 on every boot (#86).
  "desktop.json",
  "favicon.svg",
  // The link preview's picture (og:image), 1200x630.
  "og-image.jpg",
  // For pages that name no icon -- JupyterLite's Notebook page -- the
  // browser asks for /favicon.ico; without it, a console 404 (#247).
  "favicon.ico",
  // The local agent's inference worker (#140); its runtime is /llm/.
  "llm_worker.bundle.js",
  "agent.css",
  // How much shared wasm memory this browser lets a tab reserve: the boot's
  // probe Worker, and its page (noindex) for measuring a device by hand.
  "memory-probe.html",
  "memory-probe.js",
];
/** What only Yurt's own site uses: a server's page has no local agent, and
 * no link preview names it. */
const HOSTED_FILES = ["llm_worker.bundle.js", "og-image.jpg"];
/** The JupyterLite site (jupyterlite/build.sh); served under /jupyter/. */
const JUPYTER_DIR = "jupyter";

function kernelRoot(): string {
  return Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel");
}

async function copyFiles(
  files: string[],
  sourceDir: string,
  targetDir: string,
) {
  for (const file of files) {
    await Deno.copyFile(join(sourceDir, file), join(targetDir, file));
  }
}

/**
 * The chunked slim images the site serves (yurtos-kernel#5615), from
 * `artifacts/image-chunks/<pin>/` (scripts/install-pinned-artifacts.sh
 * installs them from the image release; the build never runs cargo):
 * the pinned `browserImage.chunkIndex`, which must be there and check
 * against its pin, and each of `keptImageChunks` that is, so a tab opened
 * on an earlier train still reads its chunks after this deploy (one
 * missing or bad is a warning and is left out). Each is published as
 * `image-chunks/<pin>/chunks/<sha256>` and its index twice: as
 * `chunk-index`, which the page fetches, and as `index`, the producer's
 * layout a native host reads (yurt-sandbox's `.yurtchunks` source, the
 * runtime's chunked lower). Pages serves an existing `/index` file as it
 * is; only a path ending in `/index` with no such file redirects. Returns
 * the pins published, the current one first.
 */
export async function publishImageChunks(
  artifactsDir: string,
  distDir: string,
  pins: Pins,
  warn: (message: string) => void = console.warn,
): Promise<string[]> {
  const current = pins.browserImage?.chunkIndex;
  const wanted = [
    ...(current === undefined ? [] : [current]),
    ...keptImageChunkPins(pins.keptImageChunks, current, warn).map((k) =>
      k.chunkIndex
    ),
  ];
  const published: string[] = [];
  for (const pin of wanted) {
    const source = join(artifactsDir, IMAGE_CHUNKS_DIR, pin);
    let summary;
    try {
      summary = await checkChunkDir(source, pin);
    } catch (error) {
      if (pin === current) {
        throw new Error(
          `the pinned image chunks ${IMAGE_CHUNKS_DIR}/${pin} are not ` +
            `installed or do not check (scripts/install-pinned-artifacts.sh ` +
            `installs them; scripts/produce-image-chunks.ts produces them ` +
            `for an image no release carries): ${error}`,
        );
      }
      warn(
        `kept image chunks ${pin} left out (tabs on that train must ` +
          `reload): ${error}`,
      );
      continue;
    }
    const served = join(distDir, IMAGE_CHUNKS_DIR, pin);
    await copyTree(source, served);
    await Deno.copyFile(join(served, "index"), join(served, SERVED_INDEX_NAME));
    console.log(
      `${IMAGE_CHUNKS_DIR}/${pin}${pin === current ? "" : " (kept)"}: ` +
        `${summary.files} files, ${summary.bytes} bytes`,
    );
    published.push(pin);
  }
  return published;
}

async function copyTree(source: string, target: string): Promise<void> {
  await Deno.mkdir(target, { recursive: true });
  for await (const entry of Deno.readDir(source)) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory) await copyTree(from, to);
    else await Deno.copyFile(from, to);
  }
}

async function writeImageParts(
  name: string,
  sourceDir = artifactsDir,
): Promise<void> {
  const image = await Deno.readFile(join(sourceDir, name));
  const manifest = imagePartsManifest(name, image.byteLength);
  const dir = join(distDir, name.slice(0, name.lastIndexOf("/") + 1));
  for (const [index, part] of manifest.parts.entries()) {
    const [start, end] = imagePartRange(index, image.byteLength)!;
    await Deno.writeFile(join(dir, part), image.subarray(start, end));
  }
  await Deno.writeTextFile(
    join(distDir, `${name}.parts.json`),
    JSON.stringify(manifest),
  );
}

/** Whether the sandbox snapshot at `path` is the one `pins` pin, built
 * from the pins' own kernel, image and Python set. One that is not is left
 * out of the site with a loud warning rather than failing the build: it is
 * optional, `?snapshot=1` is the only page that reads it, and that page
 * would refuse it anyway -- after downloading it. */
export async function snapshotMatchesPins(
  path: string,
  pins: Pins,
  kind: ReleaseKind = "desktop",
  /** Whether the kernel's root is a YurtFS store: a page restores only a
   * zip with the store then, and only one without otherwise. */
  rootStore?: boolean,
): Promise<boolean> {
  const leftOut = (why: string) => {
    console.warn(
      `!!! ${RELEASE_KINDS[kind].name} is NOT published: ${why}. ` +
        "scripts/install-pinned-artifacts.sh fetches the pinned one; " +
        "scripts/release-snapshot.ts captures a new one.",
    );
    return false;
  };
  rootStore ??= kernelRootIsStore(pins);
  let pin;
  try {
    pin = kind === "notebook"
      ? pinnedNotebookImage(pins)
      : pinnedSnapshot(pins, kind, rootStore);
  } catch (error) {
    if (!(error instanceof SnapshotMismatch)) throw error;
    return leftOut(error.message);
  }
  // The notebook's bytes are the pin's when its parts are (below).
  const check = kind === "notebook"
    ? await checkNotebookFile(path, pin.builtFrom)
    : await checkSnapshotFile(path, pin.builtFrom, {
      sha256: pin.sha256,
      rootStore,
    });
  if (!check.ok) return leftOut(check.problem);
  // The page checks each published part against the pin's own sha256
  // for it: a pin whose parts are not this file's would refuse it.
  const parts = await partDigests(await Deno.readFile(path));
  if (JSON.stringify(parts) !== JSON.stringify(pin.parts)) {
    return leftOut(
      "its parts as the site publishes them are not the pinned parts",
    );
  }
  return true;
}

export type BuildOptions = {
  /** Add the Cloudflare Web Analytics beacon (`--web-analytics`). Only the
   * production Pages deploy asks for it: previews, CI and the desktop app
   * (whose own CSP, src/desktop.ts, would refuse the beacon) build without. */
  webAnalytics?: boolean;
  /** A GitHub Pages preview (`--gh-pages-preview`,
   * .github/workflows/preview-gh-pages.yml): the isolation service worker
   * and a `<meta>` CSP in every page, since Pages sends no `_headers`, and
   * only the snapshots in PREVIEW_SNAPSHOT_KINDS
   * (scripts/lib/gh_pages_preview.ts). Never with analytics. */
  ghPagesPreview?: boolean;
  /** The page a self-hosted server serves (`--server`): it installs from
   * `/packages/` on its own origin, and the server answers
   * `config/packages.json` (src/package_repo.ts) with the trust entry's id.
   * It contacts and links to no other host. */
  server?: boolean;
};

/** The snapshots a build publishes when it has them: every kind,
 * and on a GitHub Pages preview only {@link PREVIEW_SNAPSHOT_KINDS}. */
export function publishedSnapshotKinds(
  options: BuildOptions,
): readonly ReleaseKind[] {
  const kinds = Object.keys(RELEASE_KINDS) as ReleaseKind[];
  return options.ghPagesPreview
    ? PREVIEW_SNAPSHOT_KINDS
    : options.server
    ? kinds.filter((kind) => kind !== "playwright")
    : kinds;
}

/** The beacon token a build uses: the committed one when the build asked
 * for analytics, otherwise none. */
export function beaconToken(
  webAnalytics: boolean,
  token = WEB_ANALYTICS_TOKEN,
): string {
  if (!webAnalytics) return "";
  if (token === "") {
    console.warn(
      "--web-analytics: WEB_ANALYTICS_TOKEN (src/web_analytics.ts) is empty; no beacon",
    );
  }
  return token;
}

export async function buildStaticSite(
  options: BuildOptions = {},
): Promise<void> {
  // The build's relay settings (src/network_config.ts) do nothing here.
  const relaySet = [
    "PLAYGROUND_NETWORK_RELAY",
    "PLAYGROUND_TURNSTILE_SITE_KEY",
    "PLAYGROUND_NETWORK_PORTS",
    "PLAYGROUND_NETWORK_HUMAN_CHECK",
    "PLAYGROUND_NETWORK_PRIVATE_NETS",
  ].filter((name) => Deno.env.get(name));
  if (options.server && (options.webAnalytics || options.ghPagesPreview)) {
    throw new Error("build-static: --server goes with no other flag");
  }
  if (options.server && relaySet.length > 0) {
    throw new Error(
      `a server says itself whether it has a relay: unset ${
        relaySet.join(" ")
      }`,
    );
  }
  await ensureBundle(kernelRoot(), options.server);
  await Deno.remove(distDir, { recursive: true }).catch(() => {});
  await Deno.mkdir(join(distDir, "demo"), { recursive: true });
  await copyFiles(
    options.server
      ? STATIC_FILES.filter((file) => !HOSTED_FILES.includes(file))
      : STATIC_FILES,
    publicDir,
    distDir,
  );
  // terminal.html links ./xterm.css; the dev server maps it to the npm package.
  await Deno.copyFile(XTERM_CSS_PATH, join(distDir, "xterm.css"));
  // The Playwright demo's assets (src/playwright_assets.ts): a site
  // published without them offers a Playwright choice that can only fail,
  // so a build that cannot make them fails.
  if (!options.server) {
    await Deno.writeFile(
      join(distDir, PLAYWRIGHT_CORE_TGZ),
      await playwrightCoreTarball(),
    );
    await Deno.writeFile(
      join(distDir, BRIDGE_EXTENSION_ZIP),
      await bridgeExtensionZip(),
    );
  }
  const jupyter = join(publicDir, JUPYTER_DIR);
  try {
    await Deno.stat(join(jupyter, "index.html"));
  } catch {
    throw new Error(
      `JupyterLite site missing at ${jupyter}; run jupyterlite/build.sh`,
    );
  }
  await copyTree(jupyter, join(distDir, JUPYTER_DIR));
  // The page reads the pins for its hash checks, then the blobs.
  await copyFiles(["pins.json", "yurt_kernel.wasm"], artifactsDir, distDir);
  // The agent's model list ships with the page it belongs to: only a deploy
  // changes it (src/agent_models_config.ts, #368).
  await Deno.mkdir(join(distDir, dirname(AGENT_MODELS_PATH)), {
    recursive: true,
  });
  if (!options.server) {
    await Deno.copyFile(
      join(repoRoot, AGENT_MODELS_PATH),
      join(distDir, AGENT_MODELS_PATH),
    );
  }
  // So does the network relay's setting (src/network_config.ts); the
  // policy in _headers admits the same relay. A server says itself whether
  // it has one: the files name none.
  await Deno.writeTextFile(
    join(distDir, NETWORK_CONFIG_PATH),
    options.server
      ? JSON.stringify({ relay: null, turnstileSiteKey: null }) + "\n"
      : networkConfigJson(),
  );
  // Cloudflare Pages refuses files over 25 MiB; the image ships in parts.
  // The full image stays in the site: with no slim pin, the suspend/resume
  // kernel stages its Python standard library from it (on a slim site it
  // takes it from the python-seal package).
  await writeImageParts(IMAGE_NAME);
  // The slim image the browser boots, when the pins name one.
  const slim = await Deno.stat(join(artifactsDir, SLIM_IMAGE_NAME)).then(
    () => true,
    () => false,
  );
  if (slim) await writeImageParts(SLIM_IMAGE_NAME);
  // The slim image as chunks (src/image_chunks.ts), and earlier trains'.
  const pins0 = await loadPins(join(artifactsDir, "pins.json"));
  if (!slim && pins0.browserImage?.chunkIndex !== undefined) {
    throw new Error(
      `browserImage.chunkIndex is pinned but ${SLIM_IMAGE_NAME} is not here`,
    );
  }
  // Not on a server: a chunk refused because the user's session is over would
  // be a disk error in the sandbox.
  if (options.server) await dropImageChunkPins(join(distDir, "pins.json"));
  else await publishImageChunks(artifactsDir, distDir, pins0);
  // The notebook kernel's CPython, built into public/ (51 MB): the same.
  // Absent, the `yurt-snapshot` kernel says so at boot; the rest of the
  // site does not need it.
  try {
    await Deno.stat(join(publicDir, PYTHON_SEAL_NAME));
    await writeImageParts(PYTHON_SEAL_NAME, publicDir);
  } catch {
    console.warn(
      `${PYTHON_SEAL_NAME} missing; the yurt-snapshot kernel will not boot (scripts/install-pinned-artifacts.sh)`,
    );
  }
  // Each device's sealed sandbox and the ready notebook (src/snapshot_pin.ts
  // RELEASE_KINDS): the pinned ones, which scripts/install-pinned-artifacts.sh fetched.
  // Optional; a page without its own boots the image, and the notebook
  // starts cold.
  const pins = await loadPins(join(artifactsDir, "pins.json"));
  for (const kind of publishedSnapshotKinds(options)) {
    const { name, pinKey } = RELEASE_KINDS[kind];
    const snapshotPath = join(publicDir, name);
    const snapshot = await Deno.stat(snapshotPath).then(
      () => true,
      () => false,
    );
    if (!snapshot && pins[pinKey] !== undefined) {
      console.warn(
        `${name} is pinned but not here, so not published ` +
          "(YURT_INSTALL_SNAPSHOT=1 scripts/install-pinned-artifacts.sh fetches it)",
      );
    }
    if (snapshot && await snapshotMatchesPins(snapshotPath, pins, kind)) {
      await Deno.mkdir(join(distDir, "snapshot"), { recursive: true });
      await writeImageParts(name, publicDir);
    }
  }
  // The "check the bytes" card hashes what it downloaded against this. dist/
  // holds the image only as parts; hash the file they were sliced from.
  await Deno.writeTextFile(
    join(distDir, "integrity.json"),
    JSON.stringify(
      await integrityManifest(
        (name) =>
          Deno.readFile(
            join(
              name === IMAGE_NAME || name === SLIM_IMAGE_NAME
                ? artifactsDir
                : distDir,
              name,
            ),
          ),
        Deno.env.get("GITHUB_SHA") ?? null,
        slim ? [...INTEGRITY_FILES, SLIM_IMAGE_NAME] : INTEGRITY_FILES,
      ),
      null,
      2,
    ) + "\n",
  );
  if (options.server) await writeServerPages(distDir);
  else await writeLlmRuntime();
  await writeSiteDocuments(
    distDir,
    beaconToken(options.webAnalytics ?? false),
    options.server,
  );
  // After the policy is final: the worker carries its hash.
  const worker = join(distDir, JUPYTER_DIR, "service-worker.js");
  await Deno.writeTextFile(
    worker,
    await stampedServiceWorker(
      await Deno.readTextFile(worker),
      await Deno.readTextFile(join(distDir, "_headers")),
    ),
  );
  if (options.ghPagesPreview) await writeGhPagesPreview(distDir);
}

/** The pins without the slim image's chunks: the page reads it whole. */
async function dropImageChunkPins(path: string): Promise<void> {
  const { keptImageChunks: _, ...pins } = JSON.parse(
    await Deno.readTextFile(path),
  );
  delete pins.browserImage?.chunkIndex;
  await Deno.writeTextFile(path, JSON.stringify(pins, null, 2) + "\n");
}

/** The last step of the build: the beacon in the pages that carry it and
 * the `_headers` whose CSP admits it, always together. */
export async function writeSiteDocuments(
  dir: string,
  token: string,
  server = false,
): Promise<void> {
  await injectBeacon(dir, token);
  await Deno.writeTextFile(
    join(dir, "_headers"),
    await siteHeaders(dir, token, server),
  );
}

/** The pages in `dir`, and JupyterLite's settings, as a self-hosted server
 * serves them (scripts/lib/server_page.ts). Fails on a page that still names
 * another host. */
export async function writeServerPages(dir: string): Promise<void> {
  const jupyter = join(dir, JUPYTER_DIR, "jupyter-lite.json");
  await Deno.writeTextFile(
    jupyter,
    serverJupyterConfig(await Deno.readTextFile(jupyter)),
  );
  const scripts = join(dir, JUPYTER_DIR, "build");
  let trustLinks = 0;
  for await (const entry of Deno.readDir(scripts)) {
    if (!entry.name.endsWith(".js")) continue;
    const path = join(scripts, entry.name);
    const [script, links] = withoutTrustLink(await Deno.readTextFile(path));
    if (links > 0) await Deno.writeTextFile(path, script);
    trustLinks += links;
  }
  if (trustLinks !== 1) {
    throw new Error(
      `JupyterLite's Trust Notebook link: found ${trustLinks}, not 1`,
    );
  }
  for (const path of await htmlUnder(dir)) {
    const html = serverHtml(await Deno.readTextFile(path));
    const hosts = otherHosts(html);
    if (hosts.length > 0) {
      throw new Error(`${path} names other hosts: ${hosts.join(" ")}`);
    }
    await Deno.writeTextFile(path, html);
  }
}

const POLICY_STAMP = /\n\/\/ yurt-policy [0-9a-f]{64}\n$/;

/** JupyterLite's service worker with the site's `_headers` hash appended.
 * A service worker keeps the policy it was installed with, and the browser
 * replaces it only when its script's bytes change: JupyterLite's do not
 * between builds, so after #388 visitors kept a worker whose connect-src
 * refused Turnstile (#390). Its bytes now change with the policy, and the
 * worker (skipWaiting, clients.claim) takes over on the next load. */
export async function stampedServiceWorker(
  script: string,
  headers: string,
): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(headers)),
  );
  const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${script.replace(POLICY_STAMP, "")}\n// yurt-policy ${hex}\n`;
}

/** Add the Cloudflare Web Analytics beacon (src/web_analytics.ts) to the
 * built pages that carry it; nothing when `token` is empty. Only the
 * production site counts visitors (see {@link BuildOptions}). */
export async function injectBeacon(
  dir: string,
  token: string,
): Promise<void> {
  if (token === "") return;
  for (const page of BEACON_PAGES) {
    const path = join(dir, page);
    await Deno.writeTextFile(
      path,
      withBeacon(await Deno.readTextFile(path), token),
    );
  }
}

/** The local agent's runtime (#140), as the dev server answers it: the
 * model list, LiteRT-LM's glue, and each .wasm gzipped (the largest is
 * 34 MB raw, 10 MB gzipped, and Pages refuses a file over 25 MiB). The
 * weights are not here; the worker downloads them from Hugging Face. */
async function writeLlmRuntime(): Promise<void> {
  const dir = join(distDir, "llm", "wasm");
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    join(distDir, "llm", "models.json"),
    JSON.stringify(offeredModelIds()),
  );
  for await (const entry of Deno.readDir(LITERT_WASM_DIR)) {
    const from = join(LITERT_WASM_DIR, entry.name);
    if (entry.name.endsWith(".js")) {
      await Deno.copyFile(from, join(dir, entry.name));
    } else if (entry.name.endsWith(".wasm")) {
      const gz = await new Response(
        (await Deno.open(from)).readable.pipeThrough(
          new CompressionStream("gzip"),
        ),
      ).arrayBuffer();
      if (gz.byteLength > 25 * 2 ** 20) {
        throw new Error(`${entry.name}.gz is over Pages' 25 MiB file limit`);
      }
      await Deno.writeFile(join(dir, `${entry.name}.gz`), new Uint8Array(gz));
    }
  }
}

/** Every HTML file under `dir` (recursively). */
async function htmlUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) found.push(...await htmlUnder(path));
    else if (entry.name.endsWith(".html")) found.push(path);
  }
  return found;
}

/** Hash the inline scripts of every HTML file under `dir` (recursively). */
async function scriptHashesUnder(dir: string): Promise<string[]> {
  const hashes = new Set<string>();
  for (const path of await htmlUnder(dir)) {
    for (
      const hash of await inlineScriptHashes(await Deno.readTextFile(path))
    ) {
      hashes.add(hash);
    }
  }
  return [...hashes].sort();
}

/** The `_headers` file: isolation plus the CSP, with the inline scripts the
 * built pages actually carry allowed by hash. */
export async function siteHeaders(
  dir = distDir,
  token = "",
  server = false,
): Promise<string> {
  const { "Content-Security-Policy": _csp, ...isolation } = ISOLATION_HEADERS;
  const site = new Set<string>();
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && entry.name.endsWith(".html")) {
      for (
        const hash of await inlineScriptHashes(
          await Deno.readTextFile(join(dir, entry.name)),
        )
      ) {
        site.add(hash);
      }
    }
  }
  return headersFile(
    {
      ...isolation,
      // Only here: the dev server and the desktop app serve plain http.
      "Strict-Transport-Security": "max-age=31536000",
    },
    [...site].sort(),
    await scriptHashesUnder(join(dir, JUPYTER_DIR)),
    token !== "",
    server,
  );
}

if (import.meta.main) {
  const flags = ["--web-analytics", "--gh-pages-preview", "--server"];
  const unknown = Deno.args.filter((arg) => !flags.includes(arg));
  if (unknown.length > 0) {
    throw new Error(`build-static: unknown arguments ${unknown.join(" ")}`);
  }
  const webAnalytics = Deno.args.includes("--web-analytics");
  const ghPagesPreview = Deno.args.includes("--gh-pages-preview");
  if (webAnalytics && ghPagesPreview) {
    throw new Error("build-static: a preview never counts visitors");
  }
  const server = Deno.args.includes("--server");
  await buildStaticSite({ webAnalytics, ghPagesPreview, server });
}
