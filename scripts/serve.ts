#!/usr/bin/env -S deno run --allow-read --allow-net --allow-run --allow-env --allow-write
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { denoEnv } from "../src/network_config.ts";
import {
  DEFAULT_PACKAGE_REPO_URL,
  packageRepoUrl,
} from "../src/package_repo.ts";
import {
  handlePlaygroundRequest,
  startPlaygroundServer,
} from "../src/serve.ts";
import { ISOLATION_HEADERS } from "../src/site_files.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export function resolveKernelRoot(
  root: string,
  base = repoRoot,
): string {
  return resolve(base, root);
}

export function kernelRoot(): string {
  return resolveKernelRoot(
    Deno.env.get("YURT_KERNEL_ROOT") ?? "../yurtos-kernel",
  );
}

/**
 * The import map is written to public/, so a relative kernel root would resolve
 * against public/ rather than the repo root. Resolve it here, once, for every
 * caller — the e2e entry points pass the raw YURT_KERNEL_ROOT, and CI sets it
 * to ../yurtos-kernel.
 */
export function kernelImportMap(
  kernelRootInput: string,
): { kernelPath: string; imports: Record<string, string> } {
  const kernelPath = resolveKernelRoot(kernelRootInput);
  return {
    kernelPath,
    imports: {
      "@yurt/kernel-host-interface-js":
        `${kernelPath}/packages/kernel-host-interface-js/mod.ts`,
      "@yurt/tar-image":
        `${kernelPath}/packages/runner/src/vfs/tar-image-root-provider.ts`,
      "@yurt/worker-bootstrap":
        `${kernelPath}/packages/kernel-host-interface-js/kernel-host-interface/worker_bootstrap.ts`,
      "@xterm/xterm": "npm:@xterm/xterm@5.5.0",
      "@xterm/addon-fit": "npm:@xterm/addon-fit@0.10.0",
      fzstd: "npm:fzstd@0.1.1",
      "@litert-lm/core": "npm:@litert-lm/core@0.17.1",
      // The kernel host's module-load reports hash with BLAKE3
      // (kernel-host-interface/module_load_report.ts, yurtos-kernel #4394);
      // the same pin as the kernel's and this repo's deno.json.
      "hash-wasm": "npm:hash-wasm@4.12.0",
    },
  };
}

/**
 * Write via a temp file and rename, so a concurrent reader never sees a
 * half-written bundle: the e2e scripts and the dev server each call
 * ensureBundle and may overlap. Every writer produces the same bytes; the
 * rename only decides which identical copy wins.
 */
async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  await Deno.writeTextFile(tmp, text);
  await Deno.rename(tmp, path);
}

/**
 * The import-map entries that compile `PLAYGROUND_PACKAGE_REPO_URL` into the
 * bundles: src/package_repo_url.ts replaced by a module holding the
 * configured URL, since the browser has no environment to read it from
 * (src/package_repo.ts). None when it is unset: the bundles are as before.
 * For a server's build (`ownOrigin`) the module instead names `packages/`
 * next to the bundles, and says the image's entry is chosen by id.
 * The module is named by its content and kept, next to the import map
 * (gitignored), so overlapping {@link ensureBundle} calls write and read
 * the same bytes.
 */
export async function packageRepoImports(
  env: (name: string) => string | undefined = denoEnv,
  ownOrigin = false,
): Promise<Record<string, string>> {
  const url = packageRepoUrl(env);
  const configured = url !== DEFAULT_PACKAGE_REPO_URL;
  if (ownOrigin && configured) {
    throw new Error(
      "a server's build has its packages on its own origin: unset PLAYGROUND_PACKAGE_REPO_URL",
    );
  }
  if (!ownOrigin && !configured) return {};
  const text = `export const PACKAGE_REPO_URL: string = ${
    ownOrigin
      ? 'new URL("./packages/", import.meta.url).href'
      : JSON.stringify(url)
  };\nexport const SERVER_PAGE: boolean = ${ownOrigin};\n`;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  const hex = [...digest.slice(0, 8)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const module = join(repoRoot, `public/package_repo_url.${hex}.ts`);
  await writeAtomic(module, text);
  return {
    [pathToFileURL(join(repoRoot, "src/package_repo_url.ts")).href]:
      pathToFileURL(module).href,
  };
}

/** This checkout's page on a free local port, with `pins` as its
 * `/pins.json` instead of artifacts/pins.json. `workerPrelude` is script that
 * its kernel worker runs before its own. */
export function servePageWithPins(
  pins: Record<string, unknown>,
  { workerPrelude }: { workerPrelude?: string } = {},
): Deno.HttpServer<Deno.NetAddr> {
  return Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/pins.json") {
        return Response.json(pins, { headers: ISOLATION_HEADERS });
      }
      const response = await handlePlaygroundRequest(request);
      if (
        workerPrelude === undefined || pathname !== "/coordinator.bundle.js"
      ) {
        return response;
      }
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response(`${workerPrelude}${await response.text()}`, {
        status: response.status,
        headers,
      });
    },
  );
}

export async function ensureBundle(
  kernel = kernelRoot(),
  ownOriginPackages = false,
): Promise<void> {
  await bundleAll(kernel, await packageRepoImports(denoEnv, ownOriginPackages));
}

async function bundleAll(
  kernel: string,
  repoImports: Record<string, string>,
): Promise<void> {
  const { kernelPath, imports } = kernelImportMap(kernel);
  const importMap = { imports: { ...imports, ...repoImports } };
  const importMapPath = join(repoRoot, "public/import-map.json");
  await writeAtomic(importMapPath, JSON.stringify(importMap, null, 2));
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/page.ts"),
    out: join(repoRoot, "public/boot.bundle.js"),
    importMap: importMapPath,
  });
  const coordinatorOut = join(repoRoot, "public/coordinator.bundle.js");
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/coordinator_worker.ts"),
    out: coordinatorOut,
    importMap: importMapPath,
  });
  // Classic coordinator: import.meta is a syntax error. WorkerHost only
  // uses it to resolve ./worker_bootstrap.js; location.href is the same.
  await writeAtomic(
    coordinatorOut,
    (await Deno.readTextFile(coordinatorOut)).replaceAll(
      "import.meta.url",
      "self.location.href",
    ),
  );
  // The guest Worker: the kernel's bootstrap behind the port the page hands
  // it (src/page_worker_bridge.ts).
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/guest_worker_entry.ts"),
    out: join(repoRoot, "public/worker_bootstrap.js"),
    importMap: importMapPath,
  });
  // The continuous-snapshot demo (public/snapshot.html): its own page and
  // its own classic coordinator, with the same import.meta rewrite.
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/snapshot_page.ts"),
    out: join(repoRoot, "public/snapshot_page.bundle.js"),
    importMap: importMapPath,
  });
  const snapshotOut = join(repoRoot, "public/snapshot.bundle.js");
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/snapshot_worker.ts"),
    out: snapshotOut,
    importMap: importMapPath,
  });
  await writeAtomic(
    snapshotOut,
    (await Deno.readTextFile(snapshotOut)).replaceAll(
      "import.meta.url",
      "self.location.href",
    ),
  );
  // The JupyterLite Yurt kernel imports this at runtime (see jupyterlite/).
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/lite_bridge.ts"),
    out: join(repoRoot, "public/playground-bridge.js"),
    importMap: importMapPath,
  });
  // The suspend/resume notebook kernel: its bridge (imported by the same
  // extension for the `yurt-snapshot` spec) and its classic coordinator.
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/snapshot_bridge.ts"),
    out: join(repoRoot, "public/snapshot-bridge.js"),
    importMap: importMapPath,
  });
  const notebookKernelOut = join(repoRoot, "public/notebook_kernel.bundle.js");
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/notebook_kernel_worker.ts"),
    out: notebookKernelOut,
    importMap: importMapPath,
  });
  await writeAtomic(
    notebookKernelOut,
    (await Deno.readTextFile(notebookKernelOut)).replaceAll(
      "import.meta.url",
      "self.location.href",
    ),
  );
  // The local agent's inference worker (#140): classic, because LiteRT-LM
  // loads its emscripten glue with importScripts.
  await bundle(kernelPath, {
    entry: join(repoRoot, "src/llm_worker.ts"),
    out: join(repoRoot, "public/llm_worker.bundle.js"),
    importMap: importMapPath,
  });
}

async function bundle(
  kernel: string,
  opts: { entry: string; out: string; importMap?: string },
): Promise<void> {
  const args = ["bundle", "--config", join(kernel, "deno.json")];
  if (opts.importMap) args.push("--import-map", opts.importMap);
  // Bundle to a temp file and rename it into place; see writeAtomic.
  const tmp = `${opts.out}.${crypto.randomUUID()}.tmp`;
  args.push(opts.entry, "-o", tmp);
  const cmd = new Deno.Command(Deno.execPath(), {
    args,
    cwd: repoRoot,
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stderr } = await cmd.output();
  if (code !== 0) {
    await Deno.remove(tmp).catch(() => undefined);
    throw new Error(
      `deno bundle ${opts.entry} failed:\n${new TextDecoder().decode(stderr)}`,
    );
  }
  await Deno.rename(tmp, opts.out);
}

if (import.meta.main) {
  await ensureBundle();
  const { url } = await startPlaygroundServer(4173);
  console.log(`playground ${url}`);
}
