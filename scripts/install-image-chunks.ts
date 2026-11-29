#!/usr/bin/env -S deno run --allow-read --allow-write
/**
 * Install a chunked slim image from its image release
 * (yurtos-kernel#5615): `playground-slim.chunks.tar`, which yurt-ports'
 * release workflow cuts with the kernel's `yurt-image-chunks` producer,
 * unpacked into `artifacts/image-chunks/<pin>/` and checked there
 * (scripts/produce-image-chunks.ts checkChunkDir: the index is the pin,
 * every chunk is named by its sha256, every chunk the index names is
 * present). scripts/install-pinned-artifacts.sh runs it for the pinned
 * `browserImage.chunkIndex` and for each of `keptImageChunks`, so the
 * deploy and CI never run cargo.
 *
 *   deno run --allow-read --allow-write scripts/install-image-chunks.ts \
 *     TAR PIN OUT_ROOT
 *
 * The archive is release data, not trusted: only plain files named `index`
 * or `chunks/<sha256>` are taken from it, each written under a name this
 * script builds, and the result must check against the pin before it is
 * moved into place.
 */
import { join } from "node:path";
import { isChunkIndexPin } from "../src/image_chunk_paths.ts";
import {
  checkChunkDir,
  type ChunkDirSummary,
  placeChunkDir,
} from "./produce-image-chunks.ts";

/** The image release's asset holding the slim image's index and chunks. */
export const CHUNKS_TAR_ASSET = "playground-slim.chunks.tar";

/** The largest archive read: the slim image's is about 22 MB. */
export const MAX_CHUNKS_TAR_BYTES = 1 << 30;

const BLOCK = 512;
const MEMBER = /^(index|chunks\/[0-9a-f]{64})$/;

function field(header: Uint8Array, at: number, length: number): string {
  const bytes = header.subarray(at, at + length);
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/**
 * The members of a ustar archive of `index` and `chunks/<sha256>`, by
 * name. Throws on anything else: another name or type, a duplicate, a size
 * past the archive's end, a missing `index`, or no end-of-archive block.
 */
export function readChunkTar(tar: Uint8Array): Map<string, Uint8Array> {
  const members = new Map<string, Uint8Array>();
  let at = 0;
  for (;;) {
    if (at + BLOCK > tar.byteLength) {
      throw new Error(
        "the chunk archive ends without its end-of-archive block",
      );
    }
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    if (field(header, 257, 6) !== "ustar") {
      throw new Error(`the chunk archive's member at ${at} is not ustar`);
    }
    const prefix = field(header, 345, 155);
    const name = prefix === ""
      ? field(header, 0, 100)
      : `${prefix}/${field(header, 0, 100)}`;
    const type = header[156];
    if (!MEMBER.test(name)) {
      throw new Error(`the chunk archive holds ${JSON.stringify(name)}`);
    }
    if (type !== 0x30 && type !== 0) {
      throw new Error(`the chunk archive's ${name} is not a plain file`);
    }
    if (members.has(name)) {
      throw new Error(`the chunk archive holds ${name} twice`);
    }
    const sizeText = field(header, 124, 12).trim();
    if (!/^[0-7]+$/.test(sizeText)) {
      throw new Error(`the chunk archive's ${name} has no size`);
    }
    const size = parseInt(sizeText, 8);
    const start = at + BLOCK;
    if (start + size > tar.byteLength) {
      throw new Error(`the chunk archive's ${name} runs past its end`);
    }
    members.set(name, tar.subarray(start, start + size));
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!members.has("index")) {
    throw new Error("the chunk archive holds no index");
  }
  return members;
}

/** `outRoot/<pin>/` from the archive at `tar`: kept when it is already
 * there and checks, else unpacked, checked against `pin` and moved into
 * place. */
export async function installChunkTar(options: {
  tar: string;
  pin: string;
  outRoot: string;
}): Promise<ChunkDirSummary> {
  if (!isChunkIndexPin(options.pin)) {
    throw new Error(`not a chunk index pin: ${options.pin}`);
  }
  return await placeChunkDir({
    pin: options.pin,
    outRoot: options.outRoot,
    write: async (out) => {
      const { size } = await Deno.stat(options.tar);
      if (size > MAX_CHUNKS_TAR_BYTES) {
        throw new Error(`${options.tar} is ${size} bytes, over the bound`);
      }
      const members = readChunkTar(await Deno.readFile(options.tar));
      await Deno.mkdir(join(out, "chunks"), { recursive: true });
      for (const [name, bytes] of members) {
        await Deno.writeFile(join(out, ...name.split("/")), bytes, {
          createNew: true,
        });
      }
    },
  });
}

/** One earlier train's chunked slim image the site keeps serving. */
export type KeptImageChunks = {
  chunkIndex: string;
  releaseRepo: string;
  release: string;
};

/**
 * pins.json `keptImageChunks` (src/pins.ts): the well-formed entries, in
 * order, without `current` (the pinned index, served anyway) or a repeat.
 * A malformed entry is left out and reported through `warn`, never a
 * failed build: only tabs opened before an earlier deploy read these.
 */
export function keptImageChunkPins(
  raw: unknown,
  current: string | undefined,
  warn: (message: string) => void = console.warn,
): KeptImageChunks[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    warn("pins.json keptImageChunks is not a list: none kept");
    return [];
  }
  const kept: KeptImageChunks[] = [];
  for (const entry of raw) {
    const { chunkIndex, releaseRepo, release } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    if (
      !isChunkIndexPin(chunkIndex) || typeof releaseRepo !== "string" ||
      !/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(releaseRepo) ||
      typeof release !== "string" ||
      release === ""
    ) {
      warn(`pins.json keptImageChunks: left out ${JSON.stringify(entry)}`);
      continue;
    }
    if (
      chunkIndex === current || kept.some((k) => k.chunkIndex === chunkIndex)
    ) {
      continue;
    }
    kept.push({ chunkIndex, releaseRepo, release });
  }
  return kept;
}

if (import.meta.main) {
  // `--check PIN OUT_ROOT`: whether OUT_ROOT/PIN is already installed and
  // checks (exit 0), so the installer downloads nothing for it.
  if (Deno.args[0] === "--check" && Deno.args.length === 3) {
    const [, pin, outRoot] = Deno.args;
    const ok = isChunkIndexPin(pin) &&
      await checkChunkDir(join(outRoot, pin), pin).then(
        () => true,
        () => false,
      );
    Deno.exit(ok ? 0 : 1);
  }
  const [tar, pin, outRoot] = Deno.args;
  if (outRoot === undefined || Deno.args.length !== 3) {
    console.error(
      "usage: install-image-chunks.ts TAR PIN OUT_ROOT | --check PIN OUT_ROOT",
    );
    Deno.exit(2);
  }
  const summary = await installChunkTar({ tar, pin, outRoot });
  console.error(
    `image-chunks/${pin}: ${summary.files} files, ${summary.bytes} bytes`,
  );
}
