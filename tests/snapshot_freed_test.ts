// Its own module: restoreSnapshot reads the page's pins once per module.
import { assertEquals, assertRejects } from "@std/assert";
import {
  KernelHostInterface,
  type SandboxSealImage,
} from "@yurt/kernel-host-interface-js";
import { restorePlaygroundKernel, restoreSnapshot } from "../src/boot.ts";
import { partDigests } from "../src/image_parts.ts";
import { sha256Hex } from "../src/integrity.ts";
import { parsePins } from "../src/pins.ts";
import type { ProposedRootStoreApi } from "../src/root_store.ts";
import {
  encodeSandboxSnapshot,
  snapshotIdentity,
} from "../src/sandbox_snapshot.ts";

const MEMORY_BYTES = 1024;

function image(kernelSha256 = "ab".repeat(32)): SandboxSealImage {
  return {
    version: 10,
    kernelToken: 1n,
    kernelMemory: new Uint8Array(MEMORY_BYTES).fill(5),
    processes: [],
    hostWaits: [],
    sharedBackings: [],
    tcpReceive: [],
    hostMounts: [],
    startupMounts: null,
    hostFiles: [],
    hostDirectories: [],
    hostHandleCounters: { file: 0n, selector: 0n },
    monotonicNs: 1n,
    realtimeOffsetNs: 0n,
    kernelBuildDigest: Uint8Array.from(
      kernelSha256.match(/../g)!,
      (h) => parseInt(h, 16),
    ),
    captureWallNs: 1n,
    realtimePinNs: null,
  };
}

const live = { host: {} as KernelHostInterface, processes: [] };

/** Run `body` with the kernel host's restore replaced by `restore`. */
async function withRestore(
  restore: (image: SandboxSealImage) => Promise<typeof live>,
  body: () => Promise<void>,
): Promise<void> {
  const real = KernelHostInterface.restore;
  KernelHostInterface.restore = (_kernel, image) => restore(image);
  try {
    await body();
  } finally {
    KernelHostInterface.restore = real;
  }
}

Deno.test("a restore reads the whole memory, then frees the page's copy", async () => {
  const sealed = image();
  const buffer = sealed.kernelMemory.buffer as ArrayBuffer;
  await withRestore(async (given) => {
    // Still whole after the host's own waits.
    await new Promise((resolve) => setTimeout(resolve));
    assertEquals(given.kernelMemory, new Uint8Array(MEMORY_BYTES).fill(5));
    return live;
  }, async () => {
    await restorePlaygroundKernel(new Uint8Array(), sealed);
  });
  assertEquals([buffer.detached, buffer.byteLength], [true, 0]);
});

Deno.test("a restore into a root store frees the page's copy too", async () => {
  const sealed = image();
  const api = {
    restore: (_kernel: Uint8Array, given: SandboxSealImage) => {
      assertEquals(given.kernelMemory.byteLength, MEMORY_BYTES);
      return Promise.resolve(live);
    },
  } as unknown as ProposedRootStoreApi;
  await restorePlaygroundKernel(new Uint8Array(), sealed, {
    api,
    target: {} as never,
    expect: {} as never,
  });
  assertEquals(sealed.kernelMemory.byteLength, 0);
});

Deno.test("a failed restore holds no memory beside the boot that follows it", async () => {
  const sealed = image();
  await withRestore(() => Promise.reject(new Error("refused")), async () => {
    await assertRejects(
      () => restorePlaygroundKernel(new Uint8Array(), sealed),
      Error,
      "refused",
    );
  });
  assertEquals(sealed.kernelMemory.byteLength, 0);
});

Deno.test("a later restore (start over, a second tab, a retry) reads the snapshot's cached parts again", async () => {
  const raw = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const built = {
    ...snapshotIdentity(parsePins({ ...raw, snapshot: undefined })),
    pythonSet: null,
  };
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot(image(built.kernelSha256), built))
      .arrayBuffer(),
  );
  const pinsText = JSON.stringify({
    ...raw,
    snapshot: {
      releaseRepo: "r",
      release: "t",
      format: 4,
      sha256: await sha256Hex(file),
      size: file.byteLength,
      parts: await partDigests(file, file.byteLength),
      builtFrom: built,
      memoryBytes: MEMORY_BYTES,
    },
  });
  const kept = new Map<string, Uint8Array<ArrayBuffer>>();
  const snapshotCache = {
    open: () =>
      Promise.resolve({
        match: (key: string) =>
          Promise.resolve(
            kept.has(key) ? new Response(kept.get(key)) : undefined,
          ),
        put: async (key: string, response: Response) => {
          kept.set(key, new Uint8Array(await response.arrayBuffer()));
        },
        delete: (key: string) => Promise.resolve(kept.delete(key)),
        keys: () => Promise.resolve([]),
      }),
    delete: () => Promise.resolve(false),
  } as unknown as CacheStorage;
  let downloads = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("pins.json")) {
      return Promise.resolve(new Response(pinsText));
    }
    if (url.endsWith(".parts.json")) {
      return Promise.resolve(Response.json({
        size: file.byteLength,
        partBytes: file.byteLength,
        parts: ["sandbox.seal.zip.0"],
      }));
    }
    downloads++;
    return Promise.resolve(new Response(file));
  }) as typeof fetch;
  const seen: SandboxSealImage[] = [];
  let fail = false;
  const restore = () =>
    restoreSnapshot(
      {
        isolated: true,
        fetchBytes: () => Promise.reject(new Error("not in this test")),
        show: () => {},
        term: {} as never,
        snapshotCache,
      },
      new Uint8Array(),
      "http://pg/snapshot/sandbox.seal.zip",
      undefined,
    );
  try {
    await withRestore((given) => {
      assertEquals(given.kernelMemory, new Uint8Array(MEMORY_BYTES).fill(5));
      seen.push(given);
      return fail ? Promise.reject(new Error("refused")) : Promise.resolve(
        live,
      );
    }, async () => {
      await restore();
      await restore();
      fail = true;
      await assertRejects(restore, Error, "refused");
      fail = false;
      await restore();
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(seen.map((given) => given.kernelMemory.byteLength), [
    0,
    0,
    0,
    0,
  ]);
  assertEquals(downloads, 1);
});

Deno.test("the snapshot demo takes the image's size before the restore frees it", async () => {
  const worker = await Deno.readTextFile(
    new URL("../src/snapshot_worker.ts", import.meta.url),
  );
  const size = worker.indexOf("sealBytes(stored.image)");
  const restore = worker.indexOf("restorePlaygroundKernel(kernel,");
  assertEquals(size !== -1 && size < restore, true);
});
