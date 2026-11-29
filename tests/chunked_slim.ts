/**
 * `?snapshot=0` over the slim image's chunks (yurtos-kernel#5615,
 * src/image_chunks.ts), end to end in headless Chromium: the page boots
 * `/` as an overlay of the pinned chunk index, a shell comes up, `ls /`
 * lists the image's root, and the network log holds the index and the few
 * chunks the shell touched, each once, and never the slim image itself.
 * Prints the bytes the first shell cost, against the whole image.
 *
 * Needs a site whose artifacts/pins.json names `browserImage.chunkIndex`,
 * the slim image, a kernel with the chunked lower (yurtos-kernel#5669 and
 * the JS host's writer), and the chunks (scripts/produce-image-chunks.ts);
 * it skips when the pins name no chunk index. tests/slim_e2e.ts (the `slim`
 * acceptance scene) runs it; alone:
 *
 *   deno run -A tests/chunked_slim.ts
 */
import type { Browser, Page } from "playwright";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../scripts/browser.ts";
import { ensureBundle } from "../scripts/serve.ts";
import { producePinnedImageChunks } from "../scripts/produce-image-chunks.ts";
import { startPlaygroundServer } from "../src/serve.ts";
import { loadPins } from "../src/pins.ts";
import { PACKAGE_REPO_URL } from "../src/packages.ts";
import { IMAGE_CHUNKS_DIR, imageChunkPaths } from "../src/image_chunk_paths.ts";
import { SLIM_IMAGE_NAME } from "../src/integrity.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The shell's prompt, before anything is typed: keys sent earlier are
 * lost. */
async function waitForPrompt(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("#term .xterm-rows > div")]
        .some((row) => row.textContent?.trim().startsWith("$")),
    undefined,
    { timeout: 120_000 },
  );
}

/** Type `line` into the terminal and wait for a marker after it; what the
 * screen then shows. */
async function typeInTerminal(page: Page, line: string): Promise<string> {
  const marker = `__CHUNKS_${crypto.randomUUID().slice(0, 8)}__`;
  await page.locator("#term").click();
  await page.keyboard.type(`clear; ${line}; echo ${marker}\n`);
  await page.waitForFunction(
    (marker) =>
      [...document.querySelectorAll("#term .xterm-rows > div")]
        .some((row) => row.textContent?.trim() === marker),
    marker,
    { timeout: 60_000 },
  );
  return await page.locator("#term .xterm-rows").innerText();
}

type Fetched = { path: string; bytes: number };

/**
 * `?snapshot=0` on the site at `url`, whose pins name the chunk index
 * `pin`: the shell comes up over the chunks, fetching few of them. Throws
 * on any departure; prints the bytes.
 */
export async function chunkedSlimBootsLazily(
  browser: Browser,
  url: string,
  pin: string,
): Promise<void> {
  const context = await browser.newContext();
  try {
    // No Python set: the shell is what is measured, and the repository is
    // not this test's.
    await context.route(`${PACKAGE_REPO_URL}**`, (route) => route.abort());
    const page = await context.newPage();
    const fetched: Fetched[] = [];
    page.on("console", (message) => {
      const text = message.text();
      if (text.startsWith("[image]")) console.log(text);
    });
    context.on("requestfinished", async (request) => {
      const at = new URL(request.url());
      if (at.origin !== url) return;
      const sizes = await request.sizes().catch(() => undefined);
      fetched.push({ path: at.pathname, bytes: sizes?.responseBodySize ?? 0 });
    });
    const started = performance.now();
    await page.goto(`${url}/?start&snapshot=0`, {
      waitUntil: "domcontentloaded",
    });
    await waitForPrompt(page);
    const shellMs = Math.round(performance.now() - started);
    const screen = await typeInTerminal(page, "ls /");
    for (const name of ["bin", "etc", "usr"]) {
      if (!new RegExp(`\\b${name}\\b`).test(screen)) {
        throw new Error(`ls / shows no ${name}:\n${screen}`);
      }
    }

    const base = `/${IMAGE_CHUNKS_DIR}/${pin}/`;
    const index = fetched.filter((f) =>
      f.path === `/${imageChunkPaths(pin).index}`
    );
    const chunks = fetched.filter((f) => f.path.startsWith(`${base}chunks/`));
    const image = fetched.filter((f) => f.path.includes(SLIM_IMAGE_NAME));
    const kernel = fetched.filter((f) => f.path === "/yurt_kernel.wasm");
    if (image.length !== 0) {
      throw new Error(
        `the page fetched the slim image: ${image.map((f) => f.path)}`,
      );
    }
    if (index.length !== 1) {
      throw new Error(`the index was fetched ${index.length} times`);
    }
    const names = chunks.map((f) => f.path);
    if (new Set(names).size !== names.length) {
      throw new Error(`a chunk was fetched twice: ${names.join(" ")}`);
    }
    // The shell's files (busybox, the session broker, /etc) lie in a
    // handful of the 99 chunks; the whole image would be all of them.
    const total = (await Array.fromAsync(
      Deno.readDir(
        join(repoRoot, "artifacts", IMAGE_CHUNKS_DIR, pin, "chunks"),
      ),
    )).length;
    if (chunks.length === 0 || chunks.length > 10) {
      throw new Error(
        `the first shell fetched ${chunks.length} of ${total} chunks`,
      );
    }
    const sum = (list: Fetched[]) => list.reduce((n, f) => n + f.bytes, 0);
    const imageBytes = sum(index) + sum(chunks);
    const kernelBytes = sum(kernel);
    const slimBytes = (await Deno.stat(
      join(repoRoot, "artifacts", SLIM_IMAGE_NAME),
    )).size;
    const mb = (n: number) => (n / 1e6).toFixed(2);
    console.log(
      `chunked slim e2e: shell in ${shellMs} ms; image ${mb(imageBytes)} MB ` +
        `(index ${sum(index)} B + ${chunks.length}/${total} chunks ` +
        `${mb(sum(chunks))} MB) + kernel ${mb(kernelBytes)} MB = ` +
        `${mb(imageBytes + kernelBytes)} MB, against the whole slim image ` +
        `${mb(slimBytes)} MB + kernel = ${mb(slimBytes + kernelBytes)} MB; ` +
        `every same-origin byte ${mb(sum(fetched))} MB`,
    );
  } finally {
    await context.close();
  }
}

/**
 * The chunks only save a download: with the index unreachable, `?snapshot=0`
 * stages the whole slim image and the shell still comes up.
 */
export async function aMissingIndexStagesTheImage(
  browser: Browser,
  url: string,
  pin: string,
): Promise<void> {
  const context = await browser.newContext();
  try {
    await context.route(`${PACKAGE_REPO_URL}**`, (route) => route.abort());
    await context.route(
      `${url}/${imageChunkPaths(pin).index}`,
      (route) => {
        indexAsked++;
        return route.fulfill({ status: 404 });
      },
    );
    let indexAsked = 0;
    const warned: string[] = [];
    const staged: string[] = [];
    context.on("requestfinished", (request) => {
      if (request.url().includes(SLIM_IMAGE_NAME)) staged.push(request.url());
    });
    const page = await context.newPage();
    page.on("console", (message) => {
      if (message.text().startsWith("[image] not booted")) {
        warned.push(message.text());
      }
    });
    await page.goto(`${url}/?start&snapshot=0`, {
      waitUntil: "domcontentloaded",
    });
    await waitForPrompt(page);
    // It tried the chunks first, and said why it staged.
    if (indexAsked === 0 || warned.length === 0) {
      throw new Error(
        `no chunked boot was tried (index asked ${indexAsked}, warnings ${warned.length})`,
      );
    }
    const screen = await typeInTerminal(page, "ls /");
    if (!/\bbin\b/.test(screen)) throw new Error(`ls / failed:\n${screen}`);
    if (staged.length === 0) {
      throw new Error("the fallback boot fetched no slim image");
    }
    console.log("chunked slim: an unreachable index stages the image");
  } finally {
    await context.close();
  }
}

if (import.meta.main) {
  const pins = await loadPins(join(repoRoot, "artifacts/pins.json"));
  const pin = pins.browserImage?.chunkIndex;
  if (pin === undefined) {
    console.log("chunked slim: pins name no browserImage.chunkIndex; skip");
    Deno.exit(0);
  }
  await producePinnedImageChunks(join(repoRoot, "artifacts"));
  await ensureBundle(
    Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel"),
  );
  const server = startPlaygroundServer(0);
  const browser = await launchBrowser();
  try {
    await chunkedSlimBootsLazily(browser, server.url, pin);
    await aMissingIndexStagesTheImage(browser, server.url, pin);
  } finally {
    await browser.close();
    await server.shutdown();
  }
}
