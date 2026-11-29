import { dirname, join } from "node:path";
import {
  IMAGE_CHUNKS_CACHE_CONTROL,
  IMAGE_CHUNKS_DIR,
  PRODUCER_INDEX_NAME,
  SERVED_INDEX_NAME,
} from "./image_chunk_paths.ts";
import {
  BRIDGE_EXTENSION_ZIP,
  bridgeExtensionZip,
  PLAYWRIGHT_CORE_TGZ,
  playwrightCoreTarball,
} from "./playwright_assets.ts";
import { fileURLToPath } from "node:url";
import {
  contentSecurityPolicy,
  documentPolicy,
  inlineScriptHashes,
} from "./csp.ts";
import {
  imagePartIndex,
  imagePartRange,
  imagePartsManifest,
  PYTHON_SEAL_NAME,
} from "./image_parts.ts";
import { SNAPSHOT_KINDS } from "./snapshot_pin.ts";
import {
  IMAGE_NAME,
  INTEGRITY_FILES,
  integrityManifest,
  SLIM_IMAGE_NAME,
} from "./integrity.ts";
import { LOCAL_MODELS } from "./llm_models.ts";
import { NETWORK_CONFIG_PATH, networkConfigJson } from "./network_config.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(repoRoot, "public");
const artifactsDir = join(repoRoot, "artifacts");

export const ISOLATION_HEADERS = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  // Nested module workers (guest WorkerHost) are COEP subresources.
  "Cross-Origin-Resource-Policy": "same-origin",
  // Non-document responses carry the policy too: a worker script's own CSP
  // is what governs the worker.
  "Content-Security-Policy": contentSecurityPolicy(),
  // Script in the page origin (a guest's notebook output) must not be able to
  // raise device prompts under the playground's name. Clipboard (terminal) and
  // GPU (agent) are left alone: the page uses them. Not exhaustive: it
  // covers the features that raise prompts or read sensors.
  "Permissions-Policy": [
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
  ].map((feature) => `${feature}=()`).join(", "),
};

/** xterm's stylesheet, served from the npm package rather than copied into
 * public/. The static build copies it from here too. */
export const XTERM_CSS_PATH = join(
  repoRoot,
  "node_modules/@xterm/xterm/css/xterm.css",
);

const ARTIFACT_FILES: Record<string, string> = {
  "/pins.json": join(artifactsDir, "pins.json"),
  "/yurt_kernel.wasm": join(artifactsDir, "yurt_kernel.wasm"),
  "/playground.yurtimg": join(artifactsDir, "playground.yurtimg"),
  "/playground-slim.yurtimg": join(artifactsDir, "playground-slim.yurtimg"),
  "/xterm.css": XTERM_CSS_PATH,
  // The agent's model list (src/agent_models_config.ts), as the build ships it.
  "/config/agent-models.json": join(repoRoot, "config/agent-models.json"),
};

const PLAYWRIGHT_ASSETS: Record<
  string,
  { type: string; make: () => Promise<Uint8Array>; fresh?: boolean }
> = {
  [`/${PLAYWRIGHT_CORE_TGZ}`]: {
    type: "application/gzip",
    make: playwrightCoreTarball,
  },
  [`/${BRIDGE_EXTENSION_ZIP}`]: {
    type: "application/zip",
    make: bridgeExtensionZip,
    // Made on every request: an edit under extension/ shows at once.
    fresh: true,
  },
};
const assetCache: Record<string, Promise<Uint8Array>> = {};

export function resolvePlaygroundPath(pathname: string): string | null {
  if (pathname in ARTIFACT_FILES) return ARTIFACT_FILES[pathname];
  const relative = (pathname === "/" ? "index.html" : pathname).replace(
    /^\/+/,
    "",
  );
  if (
    relative.includes("\0") || relative.includes("\\") ||
    relative.split("/").includes("..")
  ) {
    return null;
  }
  const resolved = join(publicDir, relative);
  if (resolved !== publicDir && !resolved.startsWith(`${publicDir}/`)) {
    return null;
  }
  return resolved;
}

export function contentType(path: string): string {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js") || path.endsWith(".ts")) {
    return "text/javascript; charset=utf-8";
  }
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".wasm")) return "application/wasm";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".yurtimg")) return "application/octet-stream";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

function notFound(): Response {
  return new Response("not found", {
    status: 404,
    headers: ISOLATION_HEADERS,
  });
}

/** Cloudflare Pages' directory rule, which both local servers follow so a
 * link works the same everywhere: `/dir` is sent to `/dir/` with the query
 * kept, and `/dir/` serves `dir/index.html`. Notebook 7 opens "New Console
 * for Notebook" at `consoles?path=…`, and the app's assets are relative, so
 * only the slash form can serve it (#73). Returns the redirect, the index
 * file to serve, or null when `resolved` is not a directory. */
export async function directoryRule(
  resolved: string,
  url: URL,
): Promise<Response | string | null> {
  const stat = await Deno.stat(resolved).catch(() => null);
  if (stat === null || !stat.isDirectory) return null;
  if (!url.pathname.endsWith("/")) {
    return new Response(null, {
      status: 308,
      headers: {
        ...ISOLATION_HEADERS,
        location: `${url.pathname}/${url.search}`,
      },
    });
  }
  return join(resolved, "index.html");
}

/** The files the static build publishes in parts (Cloudflare Pages' 25 MiB
 * cap): the image, and the notebook kernel's sealable CPython. */
const PARTED_FILES: Record<string, string> = {
  [IMAGE_NAME]: join(artifactsDir, IMAGE_NAME),
  [SLIM_IMAGE_NAME]: join(artifactsDir, SLIM_IMAGE_NAME),
  [PYTHON_SEAL_NAME]: join(publicDir, PYTHON_SEAL_NAME),
  // Each device's sealed sandbox (src/snapshot_pin.ts SNAPSHOT_KINDS).
  ...Object.fromEntries(
    Object.values(SNAPSHOT_KINDS).map((
      { name },
    ) => [name, join(publicDir, name)]),
  ),
};

/** The parts the static build publishes, sliced from the single file so the
 * page's fetch path is the same here and deployed. */
async function handleImagePart(pathname: string): Promise<Response | null> {
  const relative = pathname.replace(/^\/+/, "");
  const name = Object.keys(PARTED_FILES).find((candidate) =>
    relative === `${candidate}.parts.json` ||
    imagePartIndex(relative, candidate) !== undefined
  );
  if (name === undefined) return null;
  const isManifest = relative === `${name}.parts.json`;
  const index = imagePartIndex(relative, name);
  let file: Deno.FsFile;
  try {
    file = await Deno.open(PARTED_FILES[name]);
  } catch {
    return notFound();
  }
  try {
    const size = (await file.stat()).size;
    if (isManifest) {
      return new Response(
        JSON.stringify(imagePartsManifest(name, size)),
        {
          headers: {
            ...ISOLATION_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
          },
        },
      );
    }
    const range = imagePartRange(index!, size);
    if (range === undefined) return notFound();
    const bytes = new Uint8Array(range[1] - range[0]);
    await file.seek(range[0], Deno.SeekMode.Start);
    let read = 0;
    while (read < bytes.byteLength) {
      const n = await file.read(bytes.subarray(read));
      if (n === null) break;
      read += n;
    }
    return new Response(bytes.subarray(0, read), {
      headers: {
        ...ISOLATION_HEADERS,
        "Content-Type": "application/octet-stream",
      },
    });
  } finally {
    file.close();
  }
}

/** The dev-server counterpart of the static build's integrity.json,
 * computed from the files being served so it is never stale. */
async function handleIntegrity(): Promise<Response> {
  const slim = await Deno.stat(join(artifactsDir, SLIM_IMAGE_NAME)).then(
    () => true,
    () => false,
  );
  const manifest = await integrityManifest(
    (name) => {
      const path = resolvePlaygroundPath(`/${name}`);
      if (path === null) throw new Error(`no such file: ${name}`);
      return Deno.readFile(path);
    },
    null,
    slim ? [...INTEGRITY_FILES, SLIM_IMAGE_NAME] : INTEGRITY_FILES,
  );
  return new Response(JSON.stringify(manifest, null, 2), {
    headers: {
      ...ISOLATION_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

/** LiteRT-LM's wasm builds, straight from the npm package deno.lock pins. */
export const LITERT_WASM_DIR = join(
  repoRoot,
  "node_modules/@litert-lm/core/wasm",
);

/** What `/llm/models.json` lists: every pin. The weights come from Hugging
 * Face, so a site that ships the runtime offers them all. */
export function offeredModelIds(): string[] {
  return LOCAL_MODELS.map((m) => m.id);
}

/** The local agent's runtime (#140): `/llm/models.json`, the emscripten glue,
 * and each `.wasm` gzipped as `.wasm.gz`, the form the static build ships
 * (a build is 21-34 MB; Cloudflare Pages refuses a file over 25 MiB). */
async function handleLlmFile(pathname: string): Promise<Response | null> {
  if (!pathname.startsWith("/llm/")) return null;
  const relative = pathname.slice("/llm/".length);
  if (relative === "models.json") {
    return new Response(JSON.stringify(offeredModelIds()), {
      headers: {
        ...ISOLATION_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }
  const name = /^wasm\/([\w.-]+\.(js|wasm\.gz))$/.exec(relative)?.[1];
  if (name === undefined) return notFound();
  let file: Deno.FsFile;
  try {
    file = await Deno.open(join(LITERT_WASM_DIR, name.replace(/\.gz$/, "")));
  } catch {
    return notFound();
  }
  const gzip = name.endsWith(".gz");
  return new Response(
    gzip
      ? file.readable.pipeThrough(new CompressionStream("gzip"))
      : file.readable,
    {
      headers: {
        ...ISOLATION_HEADERS,
        "Content-Type": gzip ? "application/gzip" : contentType(name),
      },
    },
  );
}

export async function handlePlaygroundRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return notFound();
  }
  const llm = await handleLlmFile(pathname);
  if (llm !== null) return llm;
  // The network relay, if any (src/network_config.ts), as the build ships it.
  if (pathname === `/${NETWORK_CONFIG_PATH}`) {
    return new Response(networkConfigJson(), {
      headers: {
        ...ISOLATION_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }
  if (pathname === "/integrity.json") {
    try {
      return await handleIntegrity();
    } catch {
      return notFound();
    }
  }
  const part = await handleImagePart(pathname);
  if (part !== null) return part;
  const chunk = await handleImageChunk(pathname);
  if (chunk !== null) return chunk;
  // The Playwright demo's assets (src/playwright_assets.ts), made once.
  const asset = PLAYWRIGHT_ASSETS[pathname];
  if (asset !== undefined) {
    try {
      // A failed make is tried again on the next request.
      if (asset.fresh) delete assetCache[pathname];
      const bytes = await (assetCache[pathname] ??= asset.make().catch(
        (error) => {
          delete assetCache[pathname];
          throw error;
        },
      ));
      return new Response(bytes as BodyInit, {
        headers: { ...ISOLATION_HEADERS, "content-type": asset.type },
      });
    } catch {
      return notFound();
    }
  }
  let filePath = resolvePlaygroundPath(pathname);
  if (filePath === null) return notFound();
  const directory = await directoryRule(filePath, url);
  if (directory instanceof Response) return directory;
  if (directory !== null) filePath = directory;
  try {
    const file = await Deno.readFile(filePath);
    // The document's policy keys on the path served (`/jupyter/…` may eval).
    const path = directory !== null
      ? `${url.pathname}index.html`
      : url.pathname === "/"
      ? "/index.html"
      : url.pathname;
    const headers: Record<string, string> = {
      ...ISOLATION_HEADERS,
      "content-type": contentType(path),
    };
    if (path.endsWith(".html")) {
      // A document's policy allows its own inline scripts by hash, computed
      // from the file being served so a rebuilt JupyterLite site needs no
      // restart.
      headers["Content-Security-Policy"] = documentPolicy(
        path,
        await inlineScriptHashes(new TextDecoder().decode(file)),
      );
    }
    return new Response(file, { headers });
  } catch {
    return notFound();
  }
}

/** The chunked slim image (src/image_chunks.ts), from
 * artifacts/image-chunks/ (scripts/produce-image-chunks.ts) with the
 * immutable caching the static build gives it. Only index files and
 * sha256-named chunks: no other path under it is served. */
async function handleImageChunk(pathname: string): Promise<Response | null> {
  const match = new RegExp(
    `^/${IMAGE_CHUNKS_DIR}/([0-9a-f]{64})/(${SERVED_INDEX_NAME}|${PRODUCER_INDEX_NAME}|chunks/[0-9a-f]{64})$`,
  ).exec(pathname);
  if (match === null) {
    return pathname.startsWith(`/${IMAGE_CHUNKS_DIR}/`) ? notFound() : null;
  }
  try {
    const bytes = await Deno.readFile(
      join(
        artifactsDir,
        IMAGE_CHUNKS_DIR,
        match[1],
        match[2] === SERVED_INDEX_NAME ? PRODUCER_INDEX_NAME : match[2],
      ),
    );
    return new Response(bytes, {
      headers: {
        ...ISOLATION_HEADERS,
        "Content-Type": "application/octet-stream",
        // As Pages serves them (src/csp.ts headersFile): the native
        // hosts' `index` without the immutable rule.
        "Cache-Control": match[2] === PRODUCER_INDEX_NAME
          ? "no-cache"
          : IMAGE_CHUNKS_CACHE_CONTROL,
      },
    });
  } catch {
    return notFound();
  }
}

export function startPlaygroundServer(
  port = 4173,
): { url: string; shutdown: () => Promise<void> } {
  const server = Deno.serve(
    { port, hostname: "127.0.0.1", onListen: () => {} },
    handlePlaygroundRequest,
  );
  const addr = server.addr;
  if (!("port" in addr)) {
    throw new Error("playground server did not bind a TCP port");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    shutdown: () => server.shutdown(),
  };
}
