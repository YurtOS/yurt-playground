#!/usr/bin/env -S deno run --allow-read --allow-write --allow-env --allow-run
/**
 * Cut the pinned slim image into the chunked image the site serves
 * (yurtos-kernel#5615, src/image_chunks.ts): `yurt-image-chunks produce`,
 * from the kernel checkout the site is built against, into
 * `artifacts/image-chunks/<index sha256>/`. A local tool: the deploy and CI
 * install the image release's chunks instead
 * (scripts/install-pinned-artifacts.sh, scripts/install-image-chunks.ts),
 * and the static build only checks what is there. When the directory is
 * already there and checks, nothing is produced.
 *
 * The producer is deterministic (no times, paths or tool versions in the
 * index; one zstd level), so the index's sha256 follows from the slim
 * image's: `browserImage.chunkIndex` pins it, and an index of any other
 * sha256 fails the build. The chunks are also checked against what
 * Cloudflare Pages takes (25 MiB a file, 20,000 files a site on the Free
 * plan): the slim image is 99 chunks of at most about 0.4 MB.
 *
 *   deno run -A scripts/produce-image-chunks.ts
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPins } from "../src/pins.ts";
import { SLIM_IMAGE_NAME } from "../src/integrity.ts";
import { IMAGE_CHUNKS_DIR, isChunkIndexPin } from "../src/image_chunk_paths.ts";
import { kernelRoot } from "./serve.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Cloudflare Pages' largest file. */
export const PAGES_MAX_FILE_BYTES = 25 * 1024 * 1024;
/** The most chunk files one image may add to the site: well inside Pages'
 * 20,000 files (Free plan), beside everything else the site holds. */
export const MAX_CHUNK_FILES = 2000;

/** How the producer is run: `produce <image> <out>`, returning its stdout. */
export type RunProducer = (image: string, out: string) => Promise<string>;

/** `cargo run` of the producer in `kernel`, the checkout the site's JS host
 * comes from (`yurt-image-chunks`, yurtos-kernel#5638 and later). */
export function cargoProducer(kernel: string): RunProducer {
  return async (image, out) => {
    try {
      await Deno.stat(join(kernel, "abi/rust/yurt-image-chunks/Cargo.toml"));
    } catch {
      throw new Error(
        `${kernel} has no abi/rust/yurt-image-chunks: a chunk index pin needs ` +
          "a kernel pin at or after yurtos-kernel#5638",
      );
    }
    const result = await new Deno.Command("cargo", {
      args: [
        "run",
        "--locked",
        "--release",
        "--quiet",
        "-p",
        "yurt-image-chunks",
        "--features",
        "producer",
        "--bin",
        "yurt-image-chunks",
        "--",
        "produce",
        image,
        out,
      ],
      cwd: kernel,
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!result.success) {
      throw new Error(
        `yurt-image-chunks produce failed:\n${
          new TextDecoder().decode(result.stderr)
        }`,
      );
    }
    return new TextDecoder().decode(result.stdout);
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
    ),
  ].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What one image's chunk directory holds. */
export type ChunkDirSummary = { files: number; bytes: number; largest: number };

/**
 * Check a chunk directory: its index is the pin, every chunk is named by its
 * sha256, and every file fits Pages. Throws on the first problem.
 */
export async function checkChunkDir(
  dir: string,
  pin: string,
): Promise<ChunkDirSummary> {
  const index = await Deno.readFile(join(dir, "index"));
  const actual = await sha256Hex(index);
  if (actual !== pin) {
    throw new Error(
      `chunk index sha256 ${actual} is not the pinned browserImage.chunkIndex ${pin}`,
    );
  }
  // Every chunk the index names must be here: a site missing one would
  // answer it with a 404 mid-session.
  const named = new Set<string>();
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  if (index.byteLength < 80) throw new Error("the index has no header");
  const count = view.getUint32(56, true);
  if (80 + count * 48 > index.byteLength) {
    throw new Error(`the index is too short for its ${count} chunk rows`);
  }
  for (let i = 0; i < count; i++) {
    const at = 80 + i * 48 + 16;
    named.add(
      [...index.subarray(at, at + 32)].map((b) =>
        b.toString(16).padStart(2, "0")
      ).join(""),
    );
  }
  for (const name of named) {
    try {
      await Deno.stat(join(dir, "chunks", name));
    } catch {
      throw new Error(`chunks/${name} is named by the index but missing`);
    }
  }
  let files = 1;
  let bytes = index.byteLength;
  let largest = index.byteLength;
  for await (const entry of Deno.readDir(join(dir, "chunks"))) {
    const chunk = await Deno.readFile(join(dir, "chunks", entry.name));
    if (!entry.isFile || await sha256Hex(chunk) !== entry.name) {
      throw new Error(`chunks/${entry.name} is not named by its sha256`);
    }
    files++;
    bytes += chunk.byteLength;
    largest = Math.max(largest, chunk.byteLength);
  }
  if (largest > PAGES_MAX_FILE_BYTES) {
    throw new Error(`a chunk file of ${largest} bytes is over Pages' 25 MiB`);
  }
  if (files > MAX_CHUNK_FILES) {
    throw new Error(`${files} chunk files is over ${MAX_CHUNK_FILES}`);
  }
  return { files, bytes, largest };
}

/**
 * `outRoot/<pin>/`: kept when it is already there and checks, else written
 * afresh by `write` into a temporary directory, checked, and moved into
 * place. Nothing is left behind on a failure. Shared by the producer
 * (below) and the release's archive (scripts/install-image-chunks.ts).
 */
export async function placeChunkDir(options: {
  pin: string;
  outRoot: string;
  write: (out: string) => Promise<void>;
}): Promise<ChunkDirSummary> {
  if (!isChunkIndexPin(options.pin)) {
    throw new Error(`not a chunk index pin: ${options.pin}`);
  }
  const target = join(options.outRoot, options.pin);
  try {
    return await checkChunkDir(target, options.pin);
  } catch {
    await Deno.remove(target, { recursive: true }).catch(() => {});
  }
  await Deno.mkdir(options.outRoot, { recursive: true });
  const tmp = await Deno.makeTempDir({ dir: options.outRoot, prefix: ".tmp-" });
  try {
    const out = join(tmp, "out");
    await options.write(out);
    const summary = await checkChunkDir(out, options.pin);
    await Deno.rename(out, target);
    return summary;
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
}

/**
 * `artifacts/image-chunks/<pin>/` for the slim image `image`, produced
 * locally with `run` ({@link placeChunkDir}). The deploy and CI fetch the
 * release's chunks instead (scripts/install-pinned-artifacts.sh); this is
 * for an image no release carries yet.
 */
export function produceImageChunks(options: {
  image: string;
  pin: string;
  outRoot: string;
  run: RunProducer;
}): Promise<ChunkDirSummary> {
  return placeChunkDir({
    pin: options.pin,
    outRoot: options.outRoot,
    write: async (out) => {
      const printed = await options.run(options.image, out);
      const produced = /^index_sha256 ([0-9a-f]{64})$/m.exec(printed)?.[1];
      if (produced !== options.pin) {
        throw new Error(
          `the producer made index ${
            produced ?? "(none printed)"
          } from ${options.image}, ` +
            `not the pinned browserImage.chunkIndex ${options.pin}`,
        );
      }
    },
  });
}

/** The pinned slim image's chunks, when the pins name an index; `undefined`
 * when they name none. */
export async function producePinnedImageChunks(
  artifactsDir = join(repoRoot, "artifacts"),
  run: RunProducer = cargoProducer(kernelRoot()),
): Promise<{ pin: string; summary: ChunkDirSummary } | undefined> {
  const pins = await loadPins(join(artifactsDir, "pins.json"));
  const pin = pins.browserImage?.chunkIndex;
  if (pin === undefined) return undefined;
  const summary = await produceImageChunks({
    image: join(artifactsDir, SLIM_IMAGE_NAME),
    pin,
    outRoot: join(artifactsDir, IMAGE_CHUNKS_DIR),
    run,
  });
  return { pin, summary };
}

if (import.meta.main) {
  const produced = await producePinnedImageChunks();
  if (produced === undefined) {
    console.log("pins.json names no browserImage.chunkIndex: nothing to do");
  } else {
    const { pin, summary } = produced;
    console.log(
      `image-chunks/${pin}: ${summary.files} files, ${summary.bytes} bytes, ` +
        `largest ${summary.largest}`,
    );
  }
}
