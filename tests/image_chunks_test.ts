// The chunked slim image's site side (yurtos-kernel#5615): the pin, the
// build's production and check of the chunks, the immutable headers, and
// the local server's paths. tests/chunked_slim_e2e.ts boots it.
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "node:path";
import { parsePins, PinResolutionError } from "../src/pins.ts";
import {
  checkChunkDir,
  produceImageChunks,
  type RunProducer,
} from "../scripts/produce-image-chunks.ts";
import {
  IMAGE_CHUNKS_CACHE_CONTROL,
  IMAGE_CHUNKS_DIR,
  imageChunkPaths,
} from "../src/image_chunk_paths.ts";
import { headersFile } from "../src/csp.ts";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
    ),
  ].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const CHUNK = new TextEncoder().encode("a chunk's bytes");

/** An index shaped as the producer's: an 80-byte header naming `names`
 * as its chunk rows. Only the framing this site checks is real. */
function indexNaming(names: Uint8Array[]): Uint8Array {
  const index = new Uint8Array(80 + names.length * 48);
  index.set(new TextEncoder().encode("YURTCHNK"));
  new DataView(index.buffer).setUint32(56, names.length, true);
  names.forEach((name, i) => index.set(name, 80 + i * 48 + 16));
  return index;
}

const CHUNK_DIGEST = new Uint8Array(
  await crypto.subtle.digest("SHA-256", CHUNK as Uint8Array<ArrayBuffer>),
);
const INDEX = indexNaming([CHUNK_DIGEST]);

/** A producer that writes INDEX and CHUNK, and prints `printed` as the
 * index's digest (the real one unless told otherwise). */
function fakeProducer(
  calls: string[],
  printed?: string,
  chunkName?: string,
): RunProducer {
  return async (image, out) => {
    calls.push(image);
    await Deno.mkdir(join(out, "chunks"), { recursive: true });
    await Deno.writeFile(join(out, "index"), INDEX);
    await Deno.writeFile(join(out, "chunks", await sha256Hex(CHUNK)), CHUNK);
    // A stray file beside the real chunk, under a name not its sha256.
    if (chunkName !== undefined) {
      await Deno.writeFile(join(out, "chunks", chunkName), CHUNK);
    }
    return `index_sha256 ${printed ?? await sha256Hex(INDEX)}\nchunks 1\n`;
  };
}

function pinsWith(browserImage: Record<string, unknown>) {
  const pin = { repo: "r", rev: "v", build: "b", path: "p", sha256: "a" };
  return {
    kernelWasm: pin,
    image: pin,
    browserImage: { ...pin, ...browserImage },
  };
}

Deno.test("browserImage.chunkIndex is a lowercase hex sha256", () => {
  const pin = "ab".repeat(32);
  assertEquals(
    parsePins(pinsWith({ chunkIndex: pin })).browserImage?.chunkIndex,
    pin,
  );
  assertEquals(parsePins(pinsWith({})).browserImage?.chunkIndex, undefined);
  for (const bad of ["AB".repeat(32), "ab", 7, null]) {
    assertThrows(
      () => parsePins(pinsWith({ chunkIndex: bad })),
      PinResolutionError,
    );
  }
});

Deno.test("chunk paths are under the pin, and refuse anything else", () => {
  const pin = "cd".repeat(32);
  assertEquals(imageChunkPaths(pin), {
    index: `${IMAGE_CHUNKS_DIR}/${pin}/chunk-index`,
    chunks: `${IMAGE_CHUNKS_DIR}/${pin}/chunks/`,
  });
  assertThrows(() => imageChunkPaths("../x"));
});

Deno.test("the build produces the chunks, keeps them, and refuses another index", async () => {
  const root = await Deno.makeTempDir();
  try {
    const pin = await sha256Hex(INDEX);
    const calls: string[] = [];
    const summary = await produceImageChunks({
      image: "slim.yurtimg",
      pin,
      outRoot: root,
      run: fakeProducer(calls),
    });
    assertEquals(summary.files, 2);
    assertEquals(summary.bytes, INDEX.byteLength + CHUNK.byteLength);
    assertEquals(
      await Deno.readFile(join(root, pin, "index")),
      INDEX,
    );
    // A second build keeps what checks: the producer is not run again.
    await produceImageChunks({
      image: "slim.yurtimg",
      pin,
      outRoot: root,
      run: fakeProducer(calls),
    });
    assertEquals(calls.length, 1);
    // An image whose index is not the pin fails the build, and leaves
    // nothing under that pin.
    const other = "ef".repeat(32);
    const err = await assertRejects(() =>
      produceImageChunks({
        image: "slim.yurtimg",
        pin: other,
        outRoot: root,
        run: fakeProducer(calls),
      })
    );
    assert(String(err).includes("not the pinned browserImage.chunkIndex"));
    await assertRejects(() => Deno.stat(join(root, other)));
    // No temporary directory is left either.
    const left = (await Array.fromAsync(Deno.readDir(root))).map((e) => e.name);
    assertEquals(left, [pin]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a chunk not named by its sha256 fails the check", async () => {
  const root = await Deno.makeTempDir();
  try {
    const pin = await sha256Hex(INDEX);
    await assertRejects(
      () =>
        produceImageChunks({
          image: "slim.yurtimg",
          pin,
          outRoot: root,
          run: fakeProducer([], undefined, "00".repeat(32)),
        }),
      Error,
      "not named by its sha256",
    );
    // A kept directory that no longer checks is produced again.
    await produceImageChunks({
      image: "slim.yurtimg",
      pin,
      outRoot: root,
      run: fakeProducer([]),
    });
    await Deno.writeFile(join(root, pin, "index"), new Uint8Array([1]));
    await assertRejects(() => checkChunkDir(join(root, pin), pin));
    const calls: string[] = [];
    await produceImageChunks({
      image: "slim.yurtimg",
      pin,
      outRoot: root,
      run: fakeProducer(calls),
    });
    assertEquals(calls.length, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a chunk the index names but the directory lacks fails the check", async () => {
  const root = await Deno.makeTempDir();
  try {
    const missing = new Uint8Array(32).fill(7);
    const index = indexNaming([CHUNK_DIGEST, missing]);
    const pin = await sha256Hex(index);
    const dir = join(root, pin);
    await Deno.mkdir(join(dir, "chunks"), { recursive: true });
    await Deno.writeFile(join(dir, "index"), index);
    await Deno.writeFile(join(dir, "chunks", await sha256Hex(CHUNK)), CHUNK);
    await assertRejects(
      () => checkChunkDir(dir, pin),
      Error,
      "named by the index but missing",
    );
    // An index shorter than its rows is refused, not read short.
    const short = index.subarray(0, 100);
    const shortPin = await sha256Hex(short);
    await Deno.writeFile(join(dir, "index"), short);
    await assertRejects(
      () => checkChunkDir(dir, shortPin),
      Error,
      "too short",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Pages serves the chunks immutable", () => {
  const headers = headersFile({}, [], []);
  const lines = headers.split("\n");
  for (const rule of ["chunk-index", "chunks/*"]) {
    const at = lines.indexOf(`/${IMAGE_CHUNKS_DIR}/:pin/${rule}`);
    assert(at >= 0, headers);
    assertEquals(
      lines[at + 1],
      `  Cache-Control: ${IMAGE_CHUNKS_CACHE_CONTROL}`,
    );
  }
  assert(IMAGE_CHUNKS_CACHE_CONTROL.includes("immutable"));
});

Deno.test("the local server serves the index and chunks, immutable, and nothing else", async () => {
  const { handlePlaygroundRequest } = await import("../src/serve.ts");
  const pin = await sha256Hex(INDEX);
  const chunk = await sha256Hex(CHUNK);
  const dir = join(
    new URL("../artifacts", import.meta.url).pathname,
    IMAGE_CHUNKS_DIR,
    pin,
  );
  const fresh = await Deno.stat(dir).then(() => false, () => true);
  await Deno.mkdir(join(dir, "chunks"), { recursive: true });
  try {
    await Deno.writeFile(join(dir, "index"), INDEX);
    await Deno.writeFile(join(dir, "chunks", chunk), CHUNK);
    const get = (path: string) =>
      handlePlaygroundRequest(new Request(`http://127.0.0.1${path}`));
    for (
      const [path, bytes, cache] of [
        [`/${imageChunkPaths(pin).index}`, INDEX, IMAGE_CHUNKS_CACHE_CONTROL],
        // The producer's name, which native hosts read: not immutable, as
        // Pages serves it (src/csp.ts headersFile).
        [`/${IMAGE_CHUNKS_DIR}/${pin}/index`, INDEX, "no-cache"],
        [
          `/${imageChunkPaths(pin).chunks}${chunk}`,
          CHUNK,
          IMAGE_CHUNKS_CACHE_CONTROL,
        ],
      ] as const
    ) {
      const response = await get(path);
      assertEquals(response.status, 200, path);
      assertEquals(response.headers.get("cache-control"), cache, path);
      assertEquals(new Uint8Array(await response.arrayBuffer()), bytes);
    }
    for (
      const path of [
        `/${IMAGE_CHUNKS_DIR}/${pin}/index.html`,
        `/${IMAGE_CHUNKS_DIR}/${pin}/other`,
        `/${IMAGE_CHUNKS_DIR}/${pin}/chunks/not-a-digest`,
        `/${IMAGE_CHUNKS_DIR}/short/chunk-index`,
        `/${IMAGE_CHUNKS_DIR}/${"12".repeat(32)}/chunk-index`,
      ]
    ) {
      const response = await get(path);
      await response.body?.cancel();
      assertEquals(response.status, 404, path);
    }
  } finally {
    if (fresh) await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("only an in-tab ?snapshot=0 boot with a port and a pin takes the chunks", async () => {
  const { chunkedBootPin } = await import("../src/image_chunks.ts");
  const pin = "ab".repeat(32);
  const port = {};
  assertEquals(chunkedBootPin({ chunkPort: port }, false, pin), pin);
  // Restores and captures keep their snapshots' images; the desktop app's
  // native sandbox reads no image here; no port, no pin: staged.
  assertEquals(
    chunkedBootPin({ chunkPort: port, snapshot: "restore" }, false, pin),
    undefined,
  );
  assertEquals(
    chunkedBootPin({ chunkPort: port, snapshot: "capture" }, false, pin),
    undefined,
  );
  assertEquals(chunkedBootPin({ chunkPort: port }, true, pin), undefined);
  assertEquals(chunkedBootPin({}, false, pin), undefined);
  assertEquals(chunkedBootPin({ chunkPort: port }, false, "x"), undefined);
});

Deno.test("a kernel pin without the chunked lower stages the image as before", async () => {
  const { chunkedLowerApi } = await import("../src/image_chunks.ts");
  assertEquals(chunkedLowerApi({}), undefined);
  assertEquals(
    chunkedLowerApi({
      ChunkedImageLower: { open: () => ({}) },
      atomicsChunkFetcher: () => () => -5,
      serveChunkFetches: () => () => {},
      imageLowerMount: () => ({}),
      IMAGE_LOWER_KIND_CHUNK_INDEX: 1,
    }) !== undefined,
    true,
  );
});
