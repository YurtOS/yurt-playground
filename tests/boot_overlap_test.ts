// A page that restores a snapshot downloads it beside the kernel, not
// after it: the snapshot's download is most of a phone's boot, and it does
// not need the kernel until the restore. A kernel that fails is still the
// boot's failure, and stops the snapshot's download; a snapshot that fails
// still boots the image.
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";
import { bootPlayground, type PlaygroundEnv } from "../src/boot.ts";
import { partDigests } from "../src/image_parts.ts";
import { sha256Hex } from "../src/integrity.ts";
import type { Catalog } from "../src/packages.ts";
import { parsePins } from "../src/pins.ts";
import { liveAnswers } from "../src/python_install.ts";
import {
  encodeSandboxSnapshot,
  FORMAT,
  SNAPSHOT_PARTS_IN_FLIGHT,
  snapshotIdentity,
} from "../src/sandbox_snapshot.ts";

/** A sealed sandbox of the kernel build `digest` (hex), with `memoryBytes`
 * of kernel memory and no process. */
function image(memoryBytes: number, digest: string): SandboxSealImage {
  const kernelMemory = new Uint8Array(memoryBytes);
  for (let i = 0; i < memoryBytes; i += 4093) kernelMemory[i] = i % 251;
  return {
    version: 10,
    kernelToken: 1n,
    kernelMemory,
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
      digest.match(/../g)!,
      (byte) => parseInt(byte, 16),
    ),
    captureWallNs: 1n,
    realtimePinNs: 1n,
    executor: { contexts: [], freeScratch: [] },
  };
}

const NAME = "snapshot/sandbox.seal.zip";
const PART_BYTES = 3;
// A snapshot of this site's own pins (not the committed entry: a train may
// drop that one), served in 3-byte parts. Its seal names the pinned kernel,
// so the decoder reaches the live index's wait.
const raw = JSON.parse(
  await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
);
const built = {
  ...snapshotIdentity(parsePins({ ...raw, snapshot: undefined })),
  pythonSet: "cd/python@3.14.7-yurt_0:0123456789abcdef",
};
const MEMORY_BYTES = 1 << 10;
const file = new Uint8Array(
  await (await encodeSandboxSnapshot(
    image(MEMORY_BYTES, built.kernelSha256),
    built,
  ))
    .arrayBuffer(),
);
const PARTS = Math.ceil(file.byteLength / PART_BYTES);
const PINS = JSON.stringify({
  ...raw,
  snapshot: {
    releaseRepo: "YurtOS/yurt-playground",
    format: FORMAT,
    release: "snapshot-test",
    sha256: await sha256Hex(file),
    size: file.byteLength,
    parts: await partDigests(file, PART_BYTES),
    builtFrom: built,
    memoryBytes: MEMORY_BYTES,
  },
});

/** The page's fetch: pins.json and the snapshot's parts, each part after
 * `partDelayMs`, noting each request in `events`; `partsJson` answers the
 * parts list. */
function serve(
  events: string[],
  partDelayMs = 0,
  partsJson = () =>
    new Response(JSON.stringify({
      size: file.byteLength,
      partBytes: PART_BYTES,
      parts: Array.from({ length: PARTS }, (_, i) => `sandbox.seal.zip.${i}`),
    })),
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("pins.json") && !url.includes(NAME)) {
      return new Response(PINS);
    }
    if (url.endsWith(`${NAME}.parts.json`)) {
      events.push("parts.json");
      return partsJson();
    }
    const at = Number(url.split(".").pop());
    events.push("part");
    await new Promise((done) => setTimeout(done, partDelayMs));
    return new Response(
      file.slice(at * PART_BYTES, (at + 1) * PART_BYTES),
    );
  }) as typeof fetch;
}

/** A page that restores the snapshot, with `fetchBytes` for the kernel;
 * `imageBooted` counts the image boots. */
function page(
  fetchBytes: PlaygroundEnv["fetchBytes"],
  snapshotRequired: boolean,
  counts = { imageBooted: 0 },
): PlaygroundEnv {
  return {
    isolated: true,
    fetchBytes: (path) =>
      path.endsWith("yurt_kernel.wasm")
        ? fetchBytes(path)
        : Promise.reject(new Error(`no ${path} in this test`)),
    show: () => {},
    term: {} as never,
    snapshotPath: `http://pg/${NAME}`,
    snapshotRequired,
    // The image boot's first step: noted, then refused, so it goes on to
    // stage the image on the kernel.
    imageLower: () => {
      counts.imageBooted++;
      return Promise.reject(new Error("no image chunks in this test"));
    },
  };
}

/** Runs `body` with `fetch` as the page's, and console.warn muted. */
async function withSite<T>(
  fetchImpl: typeof fetch,
  body: () => Promise<T>,
): Promise<T> {
  const realFetch = globalThis.fetch;
  const warn = console.warn;
  globalThis.fetch = fetchImpl;
  console.warn = () => {};
  try {
    return await body();
  } finally {
    globalThis.fetch = realFetch;
    console.warn = warn;
  }
}

/** A kernel download that settles with `settle` once `when` is noted in
 * `events`, or after 2 s (a boot that waits for the kernel before the
 * snapshot would otherwise never start the snapshot). */
function kernelAfter(
  events: string[],
  when: string,
  settle: (
    resolve: (bytes: Uint8Array) => void,
    reject: (e: Error) => void,
  ) => void,
) {
  let timer = 0;
  let poll = 0;
  const done = () => {
    clearTimeout(timer);
    clearInterval(poll);
  };
  const kernel = new Promise<Uint8Array>((resolve, reject) => {
    const go = () => {
      done();
      events.push("kernel");
      settle(resolve, reject);
    };
    timer = setTimeout(go, 2000);
    poll = setInterval(() => {
      if (events.includes(when)) go();
    }, 1);
  });
  return { fetchBytes: () => kernel, done };
}

Deno.test("the snapshot's download starts before the kernel's bytes are in", async () => {
  const events: string[] = [];
  // Not a kernel: the restore fails on it, after the download.
  const kernel = kernelAfter(
    events,
    "parts.json",
    (resolve) => resolve(new Uint8Array()),
  );
  try {
    await withSite(serve(events), async () => {
      await assertRejects(() => bootPlayground(page(kernel.fetchBytes, true)));
    });
  } finally {
    kernel.done();
  }
  assert(events.includes("parts.json"), "the snapshot was not fetched");
  assert(
    events.indexOf("parts.json") < events.indexOf("kernel"),
    `the snapshot waited for the kernel: ${events.slice(0, 3)}`,
  );
});

// The kernel fails once the parts list is asked for (before the download
// is piped into the decoder) or once a part is (while it is). The live
// index never answers: a kernel that failed does not wait for it.
for (const when of ["parts.json", "part"]) {
  for (const snapshotRequired of [true, false]) {
    Deno.test(`a kernel that fails is the boot's failure and stops the snapshot's download (at ${when}, snapshotRequired ${snapshotRequired})`, async () => {
      const events: string[] = [];
      const counts = { imageBooted: 0 };
      const kernel = kernelAfter(
        events,
        when,
        (_, reject) =>
          reject(new Error("fetch ./yurt_kernel.wasm failed: 503")),
      );
      try {
        await withSite(serve(events, 5), async () => {
          await assertRejects(
            () =>
              bootPlayground({
                ...page(kernel.fetchBytes, snapshotRequired, counts),
                livePythonSet: () => new Promise(() => {}),
              }),
            Error,
            "fetch ./yurt_kernel.wasm failed: 503",
          );
          const parts = events.filter((event) => event === "part").length;
          await new Promise((done) => setTimeout(done, 100));
          assertEquals(
            events.filter((event) => event === "part").length,
            parts,
            "a part was asked for after the boot failed",
          );
          assert(
            events.includes(when),
            "the snapshot was downloading beside the kernel",
          );
          // Asked for after the kernel failed: at most the next window.
          const after = events.slice(events.indexOf("kernel"))
            .filter((event) => event === "part").length;
          assert(
            after <= SNAPSHOT_PARTS_IN_FLIGHT + 1,
            `${after} parts were asked for after the kernel failed`,
          );
        });
      } finally {
        kernel.done();
      }
      assertEquals(counts.imageBooted, 0, "no image boot without a kernel");
    });
  }
}

Deno.test("a kernel that fails while the decoder waits for the live index is the boot's failure at once", async () => {
  const events: string[] = [];
  // Every part is in long before the kernel fails, so the decoder has
  // read the manifest and waits for the set's answer, which never comes.
  let timer = 0;
  const kernel = new Promise<Uint8Array>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("fetch ./yurt_kernel.wasm failed: 503")),
      300,
    );
  });
  try {
    await withSite(serve(events), async () => {
      await assertRejects(
        () =>
          bootPlayground({
            ...page(() => kernel, true),
            livePythonSet: () => new Promise(() => {}),
          }),
        Error,
        "fetch ./yurt_kernel.wasm failed: 503",
      );
    });
  } finally {
    clearTimeout(timer);
  }
  assert(events.includes("part"), "the snapshot was not downloading");
});

Deno.test("a kernel that fails keeps the saved session it would have resumed", async () => {
  let dropped = 0;
  await assertRejects(
    () =>
      bootPlayground({
        ...page(
          () => Promise.reject(new Error("fetch ./yurt_kernel.wasm failed")),
          false,
        ),
        snapshotPath: undefined,
        savedSession: () =>
          Promise.resolve({ kernelSha256: "ab".repeat(32) } as never),
        dropSavedSession: () => {
          dropped++;
          return Promise.resolve();
        },
      }),
    Error,
    "fetch ./yurt_kernel.wasm failed",
  );
  assertEquals(dropped, 0, "the saved session was dropped");
});

Deno.test("a snapshot that fails boots the image once the kernel is in", async () => {
  const events: string[] = [];
  const counts = { imageBooted: 0 };
  let bootedBeforeKernel = -1;
  // An empty wasm module, not an empty file: a kernel that does not compile
  // fails the boot while the host still hashes it (yurtos-kernel#7241).
  const wasm = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  // The snapshot fails before the kernel is in.
  const kernel = kernelAfter(
    events,
    "parts.json",
    (resolve) => setTimeout(() => resolve(wasm), 50),
  );
  try {
    await withSite(
      serve(events, 0, () => new Response(null, { status: 404 })),
      async () => {
        // No exports: the image boot fails on it, after it started.
        await assertRejects(() =>
          bootPlayground({
            ...page(kernel.fetchBytes, false, counts),
            kernelSha256: () => bootedBeforeKernel = counts.imageBooted,
          })
        );
      },
    );
  } finally {
    kernel.done();
  }
  assertEquals(counts.imageBooted, 1, "the image booted instead");
  assertEquals(bootedBeforeKernel, 0, "the image waits for the kernel");
  assert(events.includes("parts.json"));
  assert(!events.includes("part"));
});

Deno.test("a snapshot whose sealed releases the live index still offers is restored after a newer build is published (#474)", async () => {
  // The index lists the snapshot's python build (yurt_0, its archive) and a
  // newer one published since.
  const python = (build: string, sha256: string) => ({
    version: "3.14.7",
    build,
    url: `artifacts/python/3.14.7/python-3.14.7-${build}.yurtpkg`,
    sha256,
    size: 1,
  });
  const index = {
    metadata: new Map([["python", {
      file: {
        name: "python",
        versions: [
          python("yurt_0", "0123456789abcdef".repeat(4)),
          python("yurt_1", "fe".repeat(32)),
        ],
      },
    }]]),
  } as unknown as Catalog;
  const asked: (string | null)[] = [];
  const events: string[] = [];
  // Not a kernel: a restore that gets past the set's check fails on it.
  const kernel = kernelAfter(
    events,
    "parts.json",
    (resolve) => resolve(new Uint8Array()),
  );
  let error: unknown;
  try {
    await withSite(serve(events), async () => {
      error = await assertRejects(() =>
        bootPlayground({
          ...page(kernel.fetchBytes, true),
          livePythonSet: (sealed) => {
            asked.push(sealed);
            return liveAnswers(
              { set: ["python"], image: "cd" },
              () => Promise.resolve(index),
            ).pythonSet(sealed);
          },
        })
      );
    });
  } finally {
    kernel.done();
  }
  assertEquals(asked, [built.pythonSet]);
  const message = error instanceof Error ? error.message : String(error);
  assert(!message.includes("the live index offers"), message);
});
