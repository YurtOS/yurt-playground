import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";
import { IMAGE_PART_BYTES, partDigests } from "../src/image_parts.ts";
import { restoreSnapshot, snapshotOrBoot } from "../src/boot.ts";
import { sha256Hex } from "../src/integrity.ts";
import { writeZip, ZipStreamReader } from "../src/snapshot_zip.ts";
import { parsePins } from "../src/pins.ts";
import {
  BOOT_SETUP,
  type BuiltFrom,
  checkPythonSet,
  checkSandboxSnapshot,
  decodeSandboxSnapshot,
  encodeSandboxSnapshot,
  fetchVerifiedSnapshot,
  FORMAT,
  pinnedPartDigests,
  pinnedSnapshot,
  SEAL_VERSION,
  snapshotHeaderFacts,
  snapshotIdentity,
  SnapshotMismatch,
  type SnapshotPin,
} from "../src/sandbox_snapshot.ts";

function image(memoryBytes: number): SandboxSealImage {
  const kernelMemory = new Uint8Array(memoryBytes);
  for (let i = 0; i < memoryBytes; i += 4093) kernelMemory[i] = i % 251;
  return {
    version: 10,
    kernelToken: 0xfedcba9876543210n,
    kernelMemory,
    processes: [],
    hostWaits: [{
      parkKey: 1n << 40n,
      ticket: 7n,
      sourceKind: 2,
      param: 0n,
      pid: 1,
      tid: 1,
      remainingNs: 123n,
    }],
    sharedBackings: [{ id: 1n << 40n, bytes: new Uint8Array([1, 0, 255]) }],
    tcpReceive: [{ handle: 4, state: 1 }],
    hostMounts: [{
      mountId: 1n << 40n,
      rights: 3,
      features: 1,
      rootIdentity: 1n << 100n,
    }],
    startupMounts: new Uint8Array([2, 0, 255]),
    hostFiles: [{ handle: 5n, identity: 1n << 70n, flags: 0 }],
    hostDirectories: [{ selector: 6n, identity: 1n << 71n, owners: 2 }],
    hostHandleCounters: { file: 5n, selector: 6n },
    monotonicNs: 9_000_000_000n,
    realtimeOffsetNs: -5n,
    kernelBuildDigest: new Uint8Array(32).fill(0xab),
    captureWallNs: 1_765_000_000_000_000_000n,
    realtimePinNs: 1_765_000_000_123_456_789n,
    executor: {
      contexts: [{ handle: 3n, descriptor: {} as never }],
      freeScratch: [{ start: 64, length: 128 }],
    },
  };
}

const BUILT: BuiltFrom = {
  kernelSha256: "ab".repeat(32),
  kernelRev: "3d32068f59dcbbffd1aa7a9482e6b5e6f75472b1",
  sealVersion: 10,
  bootSetup: BOOT_SETUP,
  imageSha256: "cd".repeat(32),
  pythonSealSha256: "ef".repeat(32),
  pythonSet: "cd/python@3.14.7-yurt_0:0123456789abcdef",
};

/** A version 10 seal's own manifest fields, as the encoder writes them:
 * for raw manifests that test the snapshot's other fields. */
const SEAL_JSON = {
  version: SEAL_VERSION,
  kernelToken: { $bigint: "1" },
  hostWaits: [],
  sharedBackings: [],
  tcpReceive: [],
  hostMounts: [],
  startupMounts: null,
  hostFiles: [],
  hostDirectories: [],
  hostHandleCounters: { file: { $bigint: "0" }, selector: { $bigint: "0" } },
  monotonicNs: { $bigint: "1" },
  realtimeOffsetNs: { $bigint: "0" },
  kernelBuildDigest: { $bytes: "ab".repeat(32) },
  captureWallNs: { $bigint: "1" },
  realtimePinNs: null,
};

/** A snapshot zip made of `manifest` as written, with `memory` after it:
 * for manifests the encoder does not write. */
function rawSnapshot(
  manifest: Record<string, unknown>,
  memory = new Uint8Array(0),
): Promise<Blob> {
  return writeZip([
    {
      name: "snapshot.json",
      bytes: new TextEncoder().encode(JSON.stringify(manifest)),
      deflate: false,
    },
    { name: "kernel-memory", bytes: memory, deflate: true },
  ]);
}

Deno.test("a sandbox snapshot round-trips its seal image under the build it was made from", async () => {
  const sealed = image(3 * 1024 * 1024 + 5);
  const file = await encodeSandboxSnapshot(sealed, BUILT);
  assertEquals(await decodeSandboxSnapshot(file.stream(), BUILT), sealed);
});

Deno.test("a seal with more shared memory than a snapshot takes is refused before it is encoded or signed", async () => {
  const sealed = image(4096);
  sealed.sharedBackings = [
    { id: 1n, bytes: new Uint8Array(300 << 10) },
    { id: 2n, bytes: new Uint8Array(300 << 10) },
  ];
  let signed = false;
  await assertRejects(
    () =>
      encodeSandboxSnapshot(sealed, BUILT, undefined, () => {
        signed = true;
        return Promise.resolve("");
      }),
    Error,
    "the sandbox holds 600 KiB of shared memory, over the 512 KiB",
  );
  assertEquals(signed, false);
});

Deno.test("a seal whose manifest is too large to read back is refused when written", async () => {
  const sealed = image(4096);
  sealed.sharedBackings = [{ id: 1n, bytes: new Uint8Array(512 << 10) }];
  await assertRejects(
    () => encodeSandboxSnapshot(sealed, BUILT),
    Error,
    "over the 1048576 a page reads",
  );
});

Deno.test("the manifest carries the seal's kernelBuildDigest as hex bytes, and reads it back as bytes", async () => {
  const sealed = image(4096);
  const file = await encodeSandboxSnapshot(sealed, BUILT);
  const { name, bytes } = await firstEntry(file);
  assertEquals(name, "snapshot.json");
  const manifest = JSON.parse(new TextDecoder().decode(bytes));
  assertEquals(manifest.version, SEAL_VERSION);
  assertEquals(
    manifest.kernelBuildDigest,
    {
      $bytes: Array.from(
        sealed.kernelBuildDigest,
        (b) => b.toString(16).padStart(2, "0"),
      ).join(""),
    },
  );
  const back = await decodeSandboxSnapshot(file.stream(), BUILT);
  assert(back.kernelBuildDigest instanceof Uint8Array);
  assertEquals(back.kernelBuildDigest, sealed.kernelBuildDigest);
  assertEquals(back.captureWallNs, sealed.captureWallNs);
  assertEquals(back.realtimePinNs, sealed.realtimePinNs);
});

/** The zip's first entry, whole. */
async function firstEntry(
  file: Blob,
): Promise<{ name: string; bytes: Uint8Array }> {
  const reader = file.stream().getReader();
  try {
    const zip = new ZipStreamReader(reader);
    const entry = (await zip.next())!;
    return { name: entry.name, bytes: await zip.readWhole(entry, 1 << 20) };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** A manifest the encoder writes for `image(0)`, as plain JSON values. */
function manifestJson(): Record<string, unknown> {
  return {
    ...SEAL_JSON,
    format: FORMAT,
    builtFrom: BUILT,
    memoryBytes: 0,
  };
}

Deno.test("a seal image of any other version is refused by name, not converted", async () => {
  for (const version of [2, 3, SEAL_VERSION + 1]) {
    const error = await assertRejects(
      async () =>
        await decodeSandboxSnapshot(
          (await rawSnapshot({ ...manifestJson(), version })).stream(),
          BUILT,
        ),
      SnapshotMismatch,
    );
    assertEquals(
      error.message,
      `sandbox snapshot holds a seal image of version ${version}; this page reads version ${SEAL_VERSION} only`,
    );
  }
});

Deno.test("a manifest without a 32-byte kernelBuildDigest, or with bytes that are not hex, is refused", async () => {
  for (
    const digest of [undefined, { $bytes: "ab".repeat(31) }, "ab".repeat(32)]
  ) {
    const manifest = manifestJson();
    if (digest === undefined) delete manifest.kernelBuildDigest;
    else manifest.kernelBuildDigest = digest;
    await assertRejects(
      async () =>
        await decodeSandboxSnapshot(
          (await rawSnapshot(manifest)).stream(),
          BUILT,
        ),
      SnapshotMismatch,
      "names no kernelBuildDigest of 32 bytes",
    );
  }
  for (const text of ["AB".repeat(32), "abc", "zz".repeat(32)]) {
    await assertRejects(
      async () =>
        await decodeSandboxSnapshot(
          (await rawSnapshot({
            ...manifestJson(),
            kernelBuildDigest: { $bytes: text },
          })).stream(),
          BUILT,
        ),
      Error,
      "holds bytes that are not hex",
    );
  }
});

Deno.test("a version 10 seal of the wrong shape is refused before its memory is read", async () => {
  const bad: [string, unknown, string][] = [
    ["kernelToken", 1, "names no kernelToken"],
    ["monotonicNs", undefined, "names no monotonicNs"],
    ["captureWallNs", "1", "names no captureWallNs"],
    [
      "captureWallNs",
      { $bigint: "0" },
      "captureWallNs that is not after the epoch",
    ],
    ["realtimeOffsetNs", null, "names no realtimeOffsetNs"],
    ["realtimePinNs", 7, "realtimePinNs that is neither a bigint nor null"],
    ["hostWaits", {}, "names no hostWaits list"],
    ["sharedBackings", undefined, "names no sharedBackings list"],
    [
      "sharedBackings",
      [{ id: 1, bytes: { $bytes: "00" } }],
      "names no sharedBackings list",
    ],
    [
      "sharedBackings",
      [{ id: { $bigint: "1" } }],
      "names no sharedBackings list",
    ],
    ["tcpReceive", undefined, "names no tcpReceive list"],
    ["hostMounts", {}, "names no hostMounts list"],
    ["hostFiles", undefined, "names no hostFiles list"],
    ["hostDirectories", null, "names no hostDirectories list"],
    [
      "startupMounts",
      undefined,
      "names startupMounts that are neither bytes nor null",
    ],
    ["hostHandleCounters", undefined, "names no hostHandleCounters"],
    [
      "hostHandleCounters",
      { file: { $bigint: "0" }, selector: 0 },
      "names no hostHandleCounters",
    ],
    // The clock ranges the kernel host's validateSealClocks refuses.
    ["captureWallNs", { $bigint: U64_OVER }, "captureWallNs above u64"],
    ["monotonicNs", { $bigint: "-1" }, "monotonicNs outside u64"],
    ["monotonicNs", { $bigint: U64_OVER }, "monotonicNs outside u64"],
    ["realtimePinNs", { $bigint: "-3" }, "realtimePinNs outside u64"],
    ["realtimePinNs", { $bigint: U64_OVER }, "realtimePinNs outside u64"],
    [
      "realtimeOffsetNs",
      { $bigint: `-${U64_OVER}` },
      "realtimeOffsetNs beyond u64",
    ],
    ["realtimeOffsetNs", { $bigint: U64_OVER }, "realtimeOffsetNs beyond u64"],
  ];
  for (const [key, value, why] of bad) {
    const manifest = manifestJson();
    if (value === undefined) delete manifest[key];
    else manifest[key] = value;
    await assertRejects(
      async () =>
        await decodeSandboxSnapshot(
          (await rawSnapshot({ ...manifest, memoryBytes: 2 ** 52 })).stream(),
          BUILT,
        ),
      SnapshotMismatch,
      why,
    );
  }
  // At the ends of their ranges they are read: a realtime pin absent
  // (null), 0 or u64 max; an offset as far below 0 as above.
  const ends: Record<string, unknown>[] = [
    { realtimePinNs: null },
    { realtimePinNs: { $bigint: "0" } },
    { realtimePinNs: { $bigint: U64_MAX } },
    { monotonicNs: { $bigint: U64_MAX }, captureWallNs: { $bigint: U64_MAX } },
    { realtimeOffsetNs: { $bigint: `-${U64_MAX}` } },
    { realtimeOffsetNs: { $bigint: U64_MAX } },
  ];
  for (const fields of ends) {
    await decodeSandboxSnapshot(
      (await rawSnapshot({ ...manifestJson(), ...fields })).stream(),
      BUILT,
    );
  }
});

/** u64 max, and one past it, as `$bigint` text. */
const U64_MAX = ((1n << 64n) - 1n).toString();
const U64_OVER = (1n << 64n).toString();

Deno.test("a seal whose kernel build or version is not the one its builtFrom names is refused", async () => {
  await assertRejects(
    async () =>
      await decodeSandboxSnapshot(
        (await rawSnapshot({
          ...manifestJson(),
          kernelBuildDigest: { $bytes: "cd".repeat(32) },
        })).stream(),
        BUILT,
      ),
    SnapshotMismatch,
    `sandbox snapshot's seal is of kernel build ${
      "cd".repeat(32)
    }, and its builtFrom names kernelSha256 ${BUILT.kernelSha256}`,
  );
  // A builtFrom that names another seal version than the seal's own, under
  // an expectation that asks for it.
  const other = { ...BUILT, sealVersion: 11 };
  await assertRejects(
    async () =>
      await decodeSandboxSnapshot(
        (await rawSnapshot({ ...manifestJson(), builtFrom: other })).stream(),
        other,
      ),
    SnapshotMismatch,
    "sandbox snapshot's seal is version 10, and its builtFrom names sealVersion 11",
  );
});

Deno.test("a bigint that is not a decimal integer is refused", async () => {
  for (const text of ["1.5", "0x10", "01", "", "-", " 1", "1e3"]) {
    await assertRejects(
      async () =>
        await decodeSandboxSnapshot(
          (await rawSnapshot({
            ...manifestJson(),
            monotonicNs: { $bigint: text },
          })).stream(),
          BUILT,
        ),
      Error,
      "holds a bigint that is not a decimal integer",
    );
  }
});

Deno.test("a sandbox snapshot built from anything else is refused, by name", async () => {
  const file = await encodeSandboxSnapshot(image(4096), BUILT);
  const others: Partial<BuiltFrom> = {
    pythonSet: "cd/python@3.14.8-yurt_0:fedcba9876543210",
    kernelSha256: "00".repeat(32),
    kernelRev: "0000000",
    sealVersion: 8,
    bootSetup: BOOT_SETUP + 1,
    imageSha256: "00".repeat(32),
    pythonSealSha256: "00".repeat(32),
  };
  assertEquals(Object.keys(others).sort(), Object.keys(BUILT).sort());
  for (const [key, other] of Object.entries(others)) {
    const expected = { ...BUILT, [key]: other };
    const error = await assertRejects(
      () => decodeSandboxSnapshot(file.stream(), expected),
      SnapshotMismatch,
      `${key} ${BUILT[key as keyof BuiltFrom]}, not ${other}`,
    );
    assertEquals(error.message.split(";").length, 1, "only what differs");
    await assertRejects(
      () => checkSandboxSnapshot(file.stream(), expected),
      SnapshotMismatch,
      key,
    );
  }
  await checkSandboxSnapshot(file.stream(), BUILT);
});

Deno.test("a sandbox snapshot that does not say what it was built from is refused", async () => {
  const file = await rawSnapshot({
    ...SEAL_JSON,
    format: FORMAT,
    kernelSha256: BUILT.kernelSha256,
    memoryBytes: 16,
  }, new Uint8Array(16));
  await assertRejects(
    () => decodeSandboxSnapshot(file.stream(), BUILT),
    SnapshotMismatch,
    "does not say what it was built from",
  );
});

Deno.test("a mismatched sandbox snapshot is refused before its memory is allocated", async () => {
  // 4 PiB: allocating it first would throw a RangeError, not the mismatch.
  const file = await rawSnapshot({
    ...SEAL_JSON,
    format: FORMAT,
    builtFrom: { ...BUILT, kernelSha256: "00".repeat(32) },
    memoryBytes: 2 ** 52,
  });
  await assertRejects(
    () => decodeSandboxSnapshot(file.stream(), BUILT),
    SnapshotMismatch,
    "kernelSha256",
  );
});

Deno.test("a truncated sandbox snapshot is refused", async () => {
  const raw = new Uint8Array(
    await (await encodeSandboxSnapshot(image(1 << 20), BUILT)).arrayBuffer(),
  );
  // In its memory, and in its trailer after the memory.
  for (const end of [raw.byteLength / 2, raw.byteLength - 10]) {
    await assertRejects(
      () =>
        decodeSandboxSnapshot(new Blob([raw.subarray(0, end)]).stream(), BUILT),
      Error,
      "truncated",
    );
  }
});

Deno.test("a seal with a process in it is no sandbox snapshot", async () => {
  const sealed = { ...image(16), processes: [{} as never] };
  await assertRejects(
    () => encodeSandboxSnapshot(sealed, BUILT),
    Error,
    "holds no process",
  );
});

Deno.test("a snapshot's identity is the pinned kernel, the image the browser boots, and the Python set", () => {
  const pin = (sha256: string) => ({
    repo: "r",
    rev: "v",
    build: "b",
    path: "p",
    sha256,
  });
  assertEquals(
    snapshotIdentity({
      kernelWasm: pin("k"),
      image: pin("full"),
      browserImage: pin("slim"),
      pythonSeal: { sha256: "py" },
    }),
    {
      kernelSha256: "k",
      kernelRev: "v",
      sealVersion: SEAL_VERSION,
      bootSetup: BOOT_SETUP,
      imageSha256: "slim",
      pythonSealSha256: "py",
    },
  );
  assertEquals(
    snapshotIdentity({ kernelWasm: pin("k"), image: pin("full") }),
    {
      kernelSha256: "k",
      kernelRev: "v",
      sealVersion: SEAL_VERSION,
      bootSetup: BOOT_SETUP,
      imageSha256: "full",
      pythonSealSha256: null,
    },
  );
});

/** A site serving `file` in parts at `name` (3-byte parts, so a small
 * file has several). */
function site(name: string, file: Uint8Array<ArrayBuffer>): typeof fetch {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const manifest = {
    size: file.byteLength,
    partBytes: 3,
    parts: Array.from(
      { length: Math.ceil(file.byteLength / 3) },
      (_, i) => `${base}.${i}`,
    ),
  };
  const dir = name.slice(0, name.lastIndexOf("/") + 1);
  return (input) => {
    const path = new URL(String(input), "http://pg/").pathname.slice(1);
    if (path === `${name}.parts.json`) {
      return Promise.resolve(new Response(JSON.stringify(manifest)));
    }
    const index = manifest.parts.findIndex((part) => `${dir}${part}` === path);
    if (index >= 0) {
      return Promise.resolve(
        new Response(file.slice(index * 3, index * 3 + 3)),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };
}

/** The pin for `file`: its sha256 (the site serves it in 3-byte
 * parts, each with its own sha256). */
async function pinFor(file: Uint8Array): Promise<SnapshotPin> {
  return {
    releaseRepo: "YurtOS/yurt-playground",
    format: FORMAT,
    release: "snapshot-test",
    sha256: await sha256Hex(file),
    size: file.byteLength,
    parts: await partDigests(file, 3),
    builtFrom: BUILT,
    memoryBytes: memoryOf(file),
  };
}

/** The kernel memory a snapshot zip's manifest names (16 for a file
 * that is no snapshot zip). */
function memoryOf(file: Uint8Array): number {
  // The stored manifest is the first entry: its JSON starts after the
  // 30-byte local header and the name.
  try {
    const view = new DataView(file.buffer, file.byteOffset);
    const start = 30 + view.getUint16(26, true);
    const json = new TextDecoder().decode(
      file.subarray(start, start + view.getUint32(18, true)),
    );
    return JSON.parse(json).memoryBytes ?? 16;
  } catch {
    return 16;
  }
}

/** How many 3-byte parts {@link site} serves `file` in. */
const partsOf = (file: Uint8Array) => Math.ceil(file.byteLength / 3);

Deno.test("only a snapshot pinned for the site's own kernel, image and Python set is used", () => {
  const pin = (sha256: string) => ({
    repo: "r",
    rev: "v",
    build: "b",
    path: "p",
    sha256,
  });
  const pins = {
    kernelWasm: { ...pin(BUILT.kernelSha256), rev: BUILT.kernelRev },
    image: pin("full"),
    browserImage: pin(BUILT.imageSha256),
    pythonSeal: { sha256: BUILT.pythonSealSha256! },
  };
  const snapshot: SnapshotPin = {
    releaseRepo: "r",
    format: FORMAT,
    release: "t",
    sha256: "00".repeat(32),
    size: 1,
    parts: { bytes: 1, sha256: ["00".repeat(32)] },
    builtFrom: BUILT,
    memoryBytes: 16,
  };
  assertEquals(pinnedSnapshot({ ...pins, snapshot }), snapshot);
  assertThrows(() => pinnedSnapshot(pins), SnapshotMismatch, "pins no");
  assertThrows(
    () =>
      pinnedSnapshot({
        ...pins,
        snapshot: {
          ...snapshot,
          builtFrom: { ...BUILT, imageSha256: "11".repeat(32) },
        },
      }),
    SnapshotMismatch,
    `pinned snapshot was built from imageSha256 ${"11".repeat(32)}`,
  );
});

Deno.test("a malformed snapshot entry never breaks the pins, and is refused where it is used", async () => {
  const raw = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const pins = parsePins({ ...raw, snapshot: undefined });
  const snapshot = {
    releaseRepo: "YurtOS/yurt-playground",
    format: FORMAT,
    release: "snapshot-x",
    sha256: "aa".repeat(32),
    size: 10,
    parts: { bytes: 6, sha256: ["aa".repeat(32), "bb".repeat(32)] },
    builtFrom: { ...snapshotIdentity(pins), pythonSet: null },
    memoryBytes: 16,
  };
  assertEquals(pinnedSnapshot({ ...pins, snapshot }), snapshot);
  for (
    const bad of [
      { ...snapshot, store: { identity: {} } },
      { ...snapshot, sha256: "AA".repeat(32) },
      { ...snapshot, size: 0 },
      { ...snapshot, builtFrom: { kernelSha256: BUILT.kernelSha256 } },
      "an older shape",
    ]
  ) {
    // The default boot and the deploy read the pins: they still parse.
    const parsed = parsePins({ ...raw, snapshot: bad });
    assertThrows(
      () => pinnedSnapshot(parsed),
      SnapshotMismatch,
      "the pinned snapshot entry is malformed",
    );
  }
});

Deno.test("a snapshot of another Python set than the live index offers is not restored", () => {
  checkPythonSet(BUILT, BUILT.pythonSet);
  // The index could not be asked: the snapshot, as a stored layer offline.
  checkPythonSet(BUILT, undefined);
  assertThrows(
    () => checkPythonSet(BUILT, "cd/python@3.14.8-yurt_1:fedcba9876543210"),
    SnapshotMismatch,
    "the live index offers cd/python@3.14.8",
  );
  // No request at all is the page's, not the index's: said so.
  assertThrows(
    () => checkPythonSet(BUILT, null),
    SnapshotMismatch,
    "this page installs no Python (a shell-only session, or no pins)",
  );
  // A snapshot with no set (no capture makes one now) restores only on a
  // page that installs none.
  checkPythonSet({ ...BUILT, pythonSet: null }, null);
  assertThrows(
    () => checkPythonSet({ ...BUILT, pythonSet: null }, "img/python@1"),
    SnapshotMismatch,
    "the snapshot holds no Python set, the live index offers img/python@1",
  );
});

Deno.test("a snapshot header of another format is refused", async () => {
  const file = await rawSnapshot({
    format: 5,
    builtFrom: BUILT,
    memoryBytes: 16,
  }, new Uint8Array(16));
  await assertRejects(
    () => decodeSandboxSnapshot(file.stream(), BUILT),
    SnapshotMismatch,
    "format 5, not 4",
  );
  await assertRejects(
    () => checkSandboxSnapshot(file.stream(), BUILT),
    SnapshotMismatch,
    "format 5",
  );
});

Deno.test("?snapshot=1 boots the image when the snapshot cannot be had, whatever the reason", async () => {
  const name = "snapshot/sandbox.seal.zip";
  const path = `http://pg/${name}`;
  const good = new Uint8Array(
    await (await encodeSandboxSnapshot(image(1 << 10), BUILT)).arrayBuffer(),
  );
  const truncated = good.slice(0, good.byteLength - 10);
  const notZip = new TextEncoder().encode("<html>not a snapshot</html>");
  const damaged = good.slice();
  damaged[damaged.byteLength - 20] ^= 0xff;
  const pin = await pinFor(good);
  const other = new Uint8Array(
    await (await encodeSandboxSnapshot(image(16), {
      ...BUILT,
      kernelSha256: "00".repeat(32),
    })).arrayBuffer(),
  );
  /** The restore `?snapshot=1` makes: the pinned file, served by `serve`. */
  const restoreFrom = (served: typeof fetch, pinned: SnapshotPin) => () =>
    fetchVerifiedSnapshot(path, pinned, served).then((body) =>
      decodeSandboxSnapshot(body, BUILT)
    );
  const notFound: typeof fetch = () =>
    Promise.resolve(new Response(null, { status: 404 }));
  const cases: [string, () => Promise<unknown>][] = [
    ["no parts.json", restoreFrom(notFound, pin)],
    [
      "a part 404s",
      restoreFrom((input) => {
        return String(input).endsWith(".parts.json")
          ? site(name, good)(input)
          : notFound(input);
      }, pin),
    ],
    ["a different size", restoreFrom(site(name, good.slice(0, -3)), pin)],
    [
      "bytes that are not the pinned ones",
      restoreFrom(site(name, damaged), pin),
    ],
    ["truncated", restoreFrom(site(name, truncated), await pinFor(truncated))],
    ["not a zip", restoreFrom(site(name, notZip), await pinFor(notZip))],
    ["another build", restoreFrom(site(name, other), await pinFor(other))],
  ];
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => warned.push(args.join(" "));
  try {
    for (const [why, restore] of cases) {
      assertEquals(
        await snapshotOrBoot(restore, () => Promise.resolve("booted")),
        { kernel: "booted", restored: false },
        why,
      );
    }
    assertEquals(warned.length, cases.length, "each fallback is noted");
    assertEquals(
      (await snapshotOrBoot(
        restoreFrom(site(name, good), pin),
        () => Promise.reject(new Error("not booted")),
      )).restored,
      true,
    );
  } finally {
    console.warn = warn;
  }
});

Deno.test("a pin of another snapshot format is not used", () => {
  const pin = (sha256: string) => ({
    repo: "r",
    rev: BUILT.kernelRev,
    build: "b",
    path: "p",
    sha256,
  });
  const pins = {
    kernelWasm: pin(BUILT.kernelSha256),
    image: pin("full"),
    browserImage: pin(BUILT.imageSha256),
    pythonSeal: { sha256: BUILT.pythonSealSha256! },
  };
  const snapshot = {
    releaseRepo: "r",
    release: "t",
    format: 2,
    sha256: "00".repeat(32),
    size: 1,
    parts: { bytes: 1, sha256: ["00".repeat(32)] },
    builtFrom: BUILT,
  };
  assertThrows(
    () => pinnedSnapshot({ ...pins, snapshot }),
    SnapshotMismatch,
    "format 2, not 4",
  );
});

Deno.test("a snapshot of another Python set is refused, with the download beside the check, and never restored", async () => {
  // A pin built for these pins here, not the committed entry: a train
  // may drop that one.
  const raw = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const unpinned = parsePins({ ...raw, snapshot: undefined });
  const built = { ...snapshotIdentity(unpinned), pythonSet: BUILT.pythonSet };
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot(image(1 << 10), built)).arrayBuffer(),
  );
  const pin = { ...await pinFor(file), builtFrom: built };
  const name = "snapshot/sandbox.seal.zip";
  const served = site(name, file);
  const pinsText = JSON.stringify({ ...raw, snapshot: pin });
  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    return url.endsWith("pins.json")
      ? Promise.resolve(new Response(pinsText))
      : served(url, init);
  }) as typeof fetch;
  try {
    for (const delayMs of [0, 50]) {
      fetched.length = 0;
      await assertRejects(
        () =>
          restoreSnapshot(
            {
              isolated: true,
              fetchBytes: () => Promise.reject(new Error("not in this test")),
              show: () => {},
              term: {} as never,
              // The index answers before or after the download is done.
              livePythonSet: () =>
                new Promise((resolve) =>
                  setTimeout(
                    () => resolve("a set the snapshot does not hold"),
                    delayMs,
                  )
                ),
            },
            // Not a kernel: a restore that went ahead would fail on it
            // with another error.
            new Uint8Array(),
            `http://pg/${name}`,
          ),
        SnapshotMismatch,
        "the live index offers a set the snapshot does not hold",
      );
      // The download ran beside the check: it is not on the critical path.
      assertEquals(
        fetched.some((url) => url.includes("snapshot/")),
        true,
        `delay ${delayMs}`,
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

/** A CacheStorage that keeps everything in memory. */
function memoryCaches(): CacheStorage & {
  store: Map<string, Uint8Array>;
  deleted: string[];
} {
  const store = new Map<string, Uint8Array>();
  // Kept beside the bodies, as the Cache API keeps a response's headers.
  const headers = new Map<string, Headers>();
  const deleted: string[] = [];
  const cache = {
    match: (key: string) =>
      Promise.resolve(
        store.has(key)
          ? new Response(store.get(key)!.slice(), { headers: headers.get(key) })
          : undefined,
      ),
    put: async (key: string, response: Response) => {
      headers.set(key, response.headers);
      store.set(key, new Uint8Array(await response.arrayBuffer()));
    },
    delete: (key: string | Request) =>
      Promise.resolve(store.delete(typeof key === "string" ? key : key.url)),
    keys: () =>
      Promise.resolve([...store.keys()].map((url) => new Request(url))),
  };
  return {
    store,
    deleted,
    open: () => Promise.resolve(cache as unknown as Cache),
    delete: (name: string) => {
      deleted.push(name);
      return Promise.resolve(false);
    },
  } as unknown as CacheStorage & {
    store: Map<string, Uint8Array>;
    deleted: string[];
  };
}

Deno.test("a verified cache outlives a visit that stops for another reason than its bytes", async () => {
  const sealed = image(1 << 10);
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot(sealed, BUILT)).arrayBuffer(),
  );
  const name = "snapshot/tablet.seal.zip";
  const path = `http://pg/${name}`;
  const pin = await pinFor(file);
  const served = site(name, file);
  let partFetches = 0;
  const counting: typeof fetch = (input, init) => {
    if (!String(input).endsWith(".parts.json")) partFetches++;
    return served(input, init);
  };
  const cache = memoryCaches();
  const restore = (beforeAllocate?: () => Promise<void>) =>
    fetchVerifiedSnapshot(path, pin, counting, undefined, cache).then((
      body,
    ) => decodeSandboxSnapshot(body, BUILT, undefined, beforeAllocate));
  assertEquals(await restore(), sealed);
  // The live index refuses its Python set: the download is cancelled.
  await assertRejects(
    () => restore(() => Promise.reject(new SnapshotMismatch("another set"))),
    SnapshotMismatch,
  );
  partFetches = 0;
  assertEquals(await restore(), sealed);
  assertEquals(partFetches, 0, "the verified parts were kept");
});

Deno.test("a file that is not a zip is refused as such", async () => {
  const gzip = await new Response(
    new Blob([new Uint8Array(64)]).stream().pipeThrough(
      new CompressionStream("gzip"),
    ),
  ).blob();
  await assertRejects(
    () => decodeSandboxSnapshot(gzip.stream(), BUILT),
    Error,
    "sandbox snapshot is not a zip (no entry header)",
  );
});

Deno.test("each device's snapshot is its own pins.json entry", async () => {
  const raw = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const pins = parsePins({
    ...raw,
    snapshot: undefined,
    tabletSnapshot: undefined,
    goSnapshot: undefined,
  });
  const entry = (pythonSet: string | null) => ({
    releaseRepo: "YurtOS/yurt-playground",
    release: "snapshot-x",
    format: FORMAT,
    sha256: "a".repeat(64),
    size: 1,
    parts: { bytes: 1, sha256: ["a".repeat(64)] },
    builtFrom: { ...snapshotIdentity(pins), pythonSet },
    memoryBytes: 4096,
    contents: {
      packages: [{ name: "git", version: "2.55.0", build: "yurt_0" }],
      remark: "BusyBox shell, git 2.55.0; no Python, no Jupyter",
    },
  });
  const all = {
    ...pins,
    snapshot: entry("set"),
    tabletSnapshot: entry("python"),
    goSnapshot: entry("go"),
  };
  assertEquals(pinnedSnapshot(all).builtFrom.pythonSet, "set");
  assertEquals(pinnedSnapshot(all, "tablet").builtFrom.pythonSet, "python");
  assertEquals(pinnedSnapshot(all, "go").builtFrom.pythonSet, "go");
  assertEquals(pinnedSnapshot(all, "go").memoryBytes, 4096);
  assertEquals(
    pinnedSnapshot(all, "go").contents?.remark,
    "BusyBox shell, git 2.55.0; no Python, no Jupyter",
  );
  assertThrows(
    () => pinnedSnapshot({ ...pins, snapshot: entry("set") }, "go"),
    SnapshotMismatch,
    "the site pins no go snapshot (goSnapshot)",
  );
  assertThrows(
    () =>
      pinnedSnapshot(
        { ...pins, tabletSnapshot: { ...entry("p"), contents: { remark: 1 } } },
        "tablet",
      ),
    SnapshotMismatch,
    "contents must be",
  );
});

Deno.test("a snapshot's header records what it holds, read without its memory", async () => {
  const contents = {
    packages: [{ name: "python", version: "3.14.7", build: "yurt_0" }],
    remark: "BusyBox shell, Python 3.14.7; no Jupyter",
  };
  const blob = await encodeSandboxSnapshot(image(1 << 12), BUILT, contents);
  assertEquals(
    await snapshotHeaderFacts(
      blob.stream() as ReadableStream<Uint8Array<ArrayBuffer>>,
    ),
    { format: FORMAT, memoryBytes: 1 << 12, contents },
  );
  // And the decode is the same seal as without them.
  assertEquals(
    await decodeSandboxSnapshot(
      blob.stream() as ReadableStream<Uint8Array<ArrayBuffer>>,
      BUILT,
    ),
    image(1 << 12),
  );
});

Deno.test("a manifest that names no memory size is refused as such", async () => {
  for (const memoryBytes of [undefined, -1, 1.5, "16"]) {
    const file = await rawSnapshot(
      { ...SEAL_JSON, format: FORMAT, builtFrom: BUILT, memoryBytes },
      new Uint8Array(16),
    );
    await assertRejects(
      () => decodeSandboxSnapshot(file.stream(), BUILT),
      SnapshotMismatch,
      "names no memoryBytes",
    );
  }
});

Deno.test("a check still pending refuses the snapshot before its memory is allocated", async () => {
  // More memory than any allocation gets: allocating it would throw a
  // RangeError, so the gate's own refusal shows it came first.
  const file = await rawSnapshot({
    ...SEAL_JSON,
    format: FORMAT,
    builtFrom: BUILT,
    memoryBytes: 2 ** 52,
  });
  let headerSeen = false;
  await assertRejects(
    () =>
      decodeSandboxSnapshot(
        file.stream(),
        BUILT,
        () => headerSeen = true,
        () =>
          Promise.reject(
            new SnapshotMismatch("the live index offers another set"),
          ),
      ),
    SnapshotMismatch,
    "the live index offers another set",
  );
  assertEquals(headerSeen, true, "the header was read and accepted first");
});

Deno.test("a download is the pin's: a parts list of another layout is refused before any part, and a part of another length when it comes", async () => {
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot(image(1 << 10), BUILT)).arrayBuffer(),
  );
  const name = "snapshot/tablet.seal.zip";
  const path = `http://pg/${name}`;
  const pin = await pinFor(file);
  const served = site(name, file);
  const manifest = JSON.parse(
    await (await served(`http://pg/${name}.parts.json`)).text(),
  );
  for (
    const listed of [
      // A stale list with one part too many (its size still the pin's).
      { ...manifest, parts: [...manifest.parts, `${name}.x`] },
      // Parts bigger than the page ever slices.
      { ...manifest, partBytes: IMAGE_PART_BYTES + 1, parts: ["a"] },
      { ...manifest, partBytes: undefined },
    ]
  ) {
    let partFetches = 0;
    const lying: typeof fetch = (input, init) => {
      if (String(input).endsWith(".parts.json")) {
        return Promise.resolve(new Response(JSON.stringify(listed)));
      }
      partFetches++;
      return served(input, init);
    };
    await assertRejects(
      () => fetchVerifiedSnapshot(path, pin, lying),
      Error,
      "not the pinned layout",
    );
    assertEquals(partFetches, 0);
  }
  // A part longer than its place in the layout stops the stream there.
  const long: typeof fetch = async (input, init) => {
    const response = await served(input, init);
    if (!String(input).endsWith(".2")) return response;
    return new Response(new Uint8Array([1, 2, 3, 4]));
  };
  await assertRejects(
    () =>
      fetchVerifiedSnapshot(path, pin, long).then((body) =>
        new Response(body).arrayBuffer()
      ),
    Error,
    "is 4 bytes, not its 3",
  );
});

/** A sealed sandbox's zip, its site path, and its pin. */
async function snapshotFixture(name = "snapshot/tablet.seal.zip") {
  const sealed = image(1 << 10);
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot(sealed, BUILT)).arrayBuffer(),
  );
  return {
    sealed,
    file,
    name,
    path: `http://pg/${name}`,
    pin: await pinFor(file),
  };
}

/** `fetchImpl`, counting the parts it is asked for. */
function countingParts(fetchImpl: typeof fetch) {
  const counted = {
    parts: 0,
    fetch: ((input, init) => {
      if (!String(input).endsWith(".parts.json")) counted.parts++;
      return fetchImpl(input, init);
    }) as typeof fetch,
  };
  return counted;
}

Deno.test("each part is checked against its pinned sha256 as it arrives, and the stream gives every byte of the pinned zip", async () => {
  const { sealed, file, name, path, pin } = await snapshotFixture(
    "snapshot/sandbox.seal.zip",
  );
  const progress: number[] = [];
  assertEquals(
    await decodeSandboxSnapshot(
      await fetchVerifiedSnapshot(
        path,
        pin,
        site(name, file),
        (loaded, total) => {
          assertEquals(total, file.byteLength);
          progress.push(loaded);
        },
      ),
      BUILT,
    ),
    sealed,
  );
  assertEquals(progress.length, partsOf(file), "one report per part");
  assertEquals(progress.at(-1), file.byteLength);
  // A file one part short is not the pinned size: refused before any part.
  await assertRejects(
    () => fetchVerifiedSnapshot(path, pin, site(name, file.slice(0, -3))),
    Error,
    "not the pinned",
  );
});

Deno.test("a corrupted part is refused before any of its bytes is handed on, and so before a restore reads it", async () => {
  const { file, name, path, pin } = await snapshotFixture();
  // One byte off in part 20: the parts before it pass, it does not.
  const bad = 20;
  const damaged = file.slice();
  damaged[bad * 3 + 1] ^= 0xff;
  const reader = (await fetchVerifiedSnapshot(path, pin, site(name, damaged)))
    .getReader();
  const had: number[] = [];
  const refused = await (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      had.push(...value);
    }
  })().catch((error: Error) => error);
  assert(refused instanceof Error, "the stream errors");
  assertEquals(
    refused.message,
    `sandbox snapshot tablet.seal.zip.${bad} has sha256 ${await sha256Hex(
      damaged.slice(bad * 3, bad * 3 + 3),
    )}, not the pinned ${pin.parts.sha256[bad]}`,
  );
  assertEquals(had, [...file.slice(0, bad * 3)], "only the parts before it");
  // A restore of it fails, and nothing of it is decoded past that point.
  await assertRejects(
    async () =>
      await decodeSandboxSnapshot(
        await fetchVerifiedSnapshot(path, pin, site(name, damaged)),
        BUILT,
      ),
    Error,
    "not the pinned",
  );
  // A part cut short is refused by its length, before its hash.
  const short: typeof fetch = async (input, init) => {
    const response = await site(name, file)(input, init);
    return String(input).endsWith(`.${bad}`)
      ? new Response(new Uint8Array([1, 2]))
      : response;
  };
  await assertRejects(
    () =>
      fetchVerifiedSnapshot(path, pin, short).then((body) =>
        new Response(body).arrayBuffer()
      ),
    Error,
    "is 2 bytes, not its 3",
  );
});

Deno.test("a repeat restore takes every part from the cache, checked, and drops parts no longer pinned", async () => {
  const { sealed, file, name, path, pin } = await snapshotFixture();
  const counted = countingParts(site(name, file));
  const cache = memoryCaches();
  const origin = "https://yurt-snapshot-parts.invalid/";
  const foreign = `${origin}${"0".repeat(64)}`;
  cache.store.set(foreign, new Uint8Array([1]));
  const restore = () =>
    fetchVerifiedSnapshot(path, pin, counted.fetch, undefined, cache)
      .then((body) => decodeSandboxSnapshot(body, BUILT));
  assertEquals(await restore(), sealed);
  // Parts of equal bytes may come from the cache already.
  assert(
    counted.parts >= new Set(pin.parts.sha256).size,
    "the first visit downloads",
  );
  assertEquals(cache.store.has(foreign), false, "a part no longer pinned");
  // Each part under its own sha256 (parts of equal bytes share one).
  assertEquals(
    [...cache.store.keys()].sort(),
    [...new Set(pin.parts.sha256)].map((digest) => `${origin}${digest}`)
      .sort(),
  );
  counted.parts = 0;
  assertEquals(await restore(), sealed);
  assertEquals(counted.parts, 0, "a repeat visit downloads no part");
  // The earlier caches go.
  assertEquals(cache.deleted.slice(0, 2), [
    "yurt-playground-snapshot-parts-v1",
    "yurt-playground-snapshot-parts-v2",
  ]);
});

Deno.test("a cached part that is not its pinned bytes is dropped and fetched again, never used", async () => {
  const { sealed, file, name, path, pin } = await snapshotFixture();
  const counted = countingParts(site(name, file));
  const cache = memoryCaches();
  const restore = () =>
    fetchVerifiedSnapshot(path, pin, counted.fetch, undefined, cache)
      .then((body) => decodeSandboxSnapshot(body, BUILT));
  assertEquals(await restore(), sealed);
  // Part 14 holds the manifest's name: bad bytes there would stop the
  // decode. Under its key: an HTML fallback, bytes of another length (another
  // slicing of the zip), and bytes of its own length that are not its own.
  const key = `https://yurt-snapshot-parts.invalid/${pin.parts.sha256[14]}`;
  const other = file.slice(14 * 3, 14 * 3 + 3);
  other[0] ^= 0xff;
  for (
    const planted of [
      new TextEncoder().encode("<ht"),
      file.slice(14 * 3, 14 * 3 + 4),
      other,
    ]
  ) {
    cache.store.set(key, planted);
    counted.parts = 0;
    assertEquals(await restore(), sealed);
    assertEquals(counted.parts, 1, "only that part is fetched again");
    assertEquals(cache.store.get(key), file.slice(14 * 3, 14 * 3 + 3));
  }
});

Deno.test("a part that fails its check is never cached, and a visit that stops keeps the parts it checked", async () => {
  const { sealed, file, name, path, pin } = await snapshotFixture();
  const cache = memoryCaches();
  const damaged = file.slice();
  damaged[20 * 3] ^= 0xff;
  await assertRejects(() =>
    fetchVerifiedSnapshot(path, pin, site(name, damaged), undefined, cache)
      .then((body) => decodeSandboxSnapshot(body, BUILT))
  );
  for (const bytes of cache.store.values()) {
    assert(
      pin.parts.sha256.includes(await sha256Hex(bytes)),
      "only pinned bytes are kept",
    );
  }
  // A visit left before its end (a closed tab: nothing cancels it).
  const reader = (await fetchVerifiedSnapshot(
    path,
    pin,
    site(name, file),
    undefined,
    cache,
  )).getReader();
  for (let i = 0; i < 20; i++) await reader.read();
  const counted = countingParts(site(name, file));
  assertEquals(
    await fetchVerifiedSnapshot(path, pin, counted.fetch, undefined, cache)
      .then((body) => decodeSandboxSnapshot(body, BUILT)),
    sealed,
  );
  assert(counted.parts < partsOf(file) - 20, "the checked parts were kept");
  await reader.cancel();
});

Deno.test("a cached part that cannot be read is fetched instead", async () => {
  const { sealed, file, name, path, pin } = await snapshotFixture();
  const counted = countingParts(site(name, file));
  const cache = memoryCaches();
  const restore = () =>
    fetchVerifiedSnapshot(path, pin, counted.fetch, undefined, cache)
      .then((body) => decodeSandboxSnapshot(body, BUILT));
  assertEquals(await restore(), sealed);
  // Part 14's entry answers a match, but its body fails to read (evicted
  // under it, a storage error).
  const key = `https://yurt-snapshot-parts.invalid/${pin.parts.sha256[14]}`;
  const store = await cache.open("any");
  const match = store.match.bind(store);
  store.match = ((request: string) =>
    request === key
      ? Promise.resolve(
        new Response(
          new ReadableStream({
            pull: (controller) => controller.error(new Error("gone")),
          }),
        ),
      )
      : match(request)) as typeof store.match;
  counted.parts = 0;
  assertEquals(await restore(), sealed);
  assertEquals(counted.parts, 1, "only that part is fetched");
});

Deno.test("a restore keeps the parts every other pinned snapshot names", async () => {
  const { sealed, file, name, path, pin } = await snapshotFixture();
  const cache = memoryCaches();
  const origin = "https://yurt-snapshot-parts.invalid/";
  const goPart = `${origin}${"1".repeat(64)}`;
  const stale = `${origin}${"2".repeat(64)}`;
  cache.store.set(goPart, new Uint8Array([1]));
  cache.store.set(stale, new Uint8Array([2]));
  assertEquals(
    await fetchVerifiedSnapshot(
      path,
      pin,
      site(name, file),
      undefined,
      cache,
      ["1".repeat(64)],
    ).then((body) => decodeSandboxSnapshot(body, BUILT)),
    sealed,
  );
  assert(cache.store.has(goPart), "another pinned kind's part");
  assertEquals(cache.store.has(stale), false, "a part no pin names");
});

Deno.test("the part cache keeps every pinned kind's parts, and a malformed entry names none", async () => {
  // A fixture, not the live artifacts/pins.json: a train that drops snapshot
  // kinds (release-playground.sh) leaves the live file without them.
  const live = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const keys = [
    "snapshot",
    "tabletSnapshot",
    "goSnapshot",
    "playwrightSnapshot",
    "rustSnapshot",
    "notebookSnapshot",
  ];
  const digits = "123456789abc";
  const entry = (n: number) => ({
    releaseRepo: "YurtOS/yurt-playground",
    release: `snapshot-${n}`,
    format: FORMAT,
    sha256: digits[n].repeat(64),
    size: 2,
    parts: {
      bytes: 1,
      sha256: [digits[n].repeat(64), digits[n + 6].repeat(64)],
    },
    builtFrom: {
      kernelSha256: "ab".repeat(32),
      kernelRev: "3d32068f59dcbbffd1aa7a9482e6b5e6f75472b1",
      sealVersion: 10,
      bootSetup: BOOT_SETUP,
      imageSha256: "cd".repeat(32),
      pythonSealSha256: null,
      pythonSet: null,
    },
    memoryBytes: 4096,
  });
  const raw = {
    ...live,
    ...Object.fromEntries(keys.map((key, i) => [key, entry(i)])),
  };
  const pins = parsePins(raw);
  const all = pinnedPartDigests(pins);
  assertEquals(all.length, 12);
  for (const key of keys) {
    for (const digest of raw[key].parts.sha256) {
      assert(all.includes(digest), `${key} ${digest}`);
    }
  }
  assertEquals(
    pinnedPartDigests(
      parsePins({
        ...raw,
        snapshot: { ...raw.snapshot, parts: undefined },
        tabletSnapshot: undefined,
        goSnapshot: undefined,
        playwrightSnapshot: undefined,
        rustSnapshot: undefined,
        notebookSnapshot: undefined,
      }),
    ),
    [],
  );
});

Deno.test("a cancelled snapshot download starts no part once its cancel settled", async () => {
  // Six small parts; part 0's bytes are already on their way when the
  // cancel comes (its fetch ignores the abort), so the read waiting on it
  // still resolves after the cancel.
  const bytes = 1024;
  const count = 6;
  const file = crypto.getRandomValues(new Uint8Array(bytes * count));
  const names = [...Array(count).keys()].map((at) => `s.zip.${at}`);
  const pin = {
    size: file.byteLength,
    parts: {
      bytes,
      sha256: await Promise.all(
        names.map((_, at) =>
          sha256Hex(file.slice(at * bytes, (at + 1) * bytes))
        ),
      ),
    },
  };
  const events: string[] = [];
  const fetchImpl = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith(".parts.json")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ size: pin.size, partBytes: bytes, parts: names }),
        ),
      );
    }
    const at = Number(url.split(".").pop());
    events.push(`fetch ${at}`);
    const body = file.slice(at * bytes, (at + 1) * bytes);
    return Promise.resolve(
      new Response(
        new ReadableStream({
          async start(controller) {
            await new Promise((done) => setTimeout(done, at === 0 ? 50 : 1));
            controller.enqueue(body);
            controller.close();
          },
        }),
      ),
    );
  }) as typeof fetch;
  const cache = memoryCaches();
  const reader = (await fetchVerifiedSnapshot(
    "https://pg.invalid/s.zip",
    pin,
    fetchImpl,
    undefined,
    cache,
  )).getReader();
  const reading = reader.read();
  await new Promise((done) => setTimeout(done, 5));
  await reader.cancel(new Error("refused"));
  const atCancel = [...events];
  const keptAtCancel = cache.store.size;
  await reading.catch(() => {});
  await new Promise((done) => setTimeout(done, 200));
  assertEquals(events, atCancel, "a part was asked for after the cancel");
  assertEquals(cache.store.size, keptAtCancel, "a part was kept after it");
});

Deno.test("a cancel during the end-of-download cache clean-up stops it", async () => {
  const bytes = 1024;
  const file = crypto.getRandomValues(new Uint8Array(bytes));
  const pin = {
    size: bytes,
    parts: { bytes, sha256: [await sha256Hex(file)] },
  };
  const fetchImpl = ((input: RequestInfo | URL) =>
    Promise.resolve(
      new Response(
        String(input).endsWith(".parts.json")
          ? JSON.stringify({
            size: bytes,
            partBytes: bytes,
            parts: ["s.zip.0"],
          })
          : file.slice(),
      ),
    )) as typeof fetch;
  // The clean-up lists the cache slowly and finds a part no pin names.
  const deleted: string[] = [];
  const store = {
    match: () => Promise.resolve(undefined),
    put: () => Promise.resolve(),
    keys: () =>
      new Promise((done) =>
        setTimeout(
          () =>
            done([new Request("https://yurt-snapshot-parts.invalid/stale")]),
          50,
        )
      ),
    delete: (request: Request) => {
      deleted.push(request.url);
      return Promise.resolve(true);
    },
  };
  const cache = {
    open: () => Promise.resolve(store),
    delete: () => Promise.resolve(true),
  } as unknown as CacheStorage;
  const reader = (await fetchVerifiedSnapshot(
    "https://pg.invalid/s.zip",
    pin,
    fetchImpl,
    undefined,
    cache,
  )).getReader();
  assertEquals((await reader.read()).value?.byteLength, bytes);
  // The next read runs the clean-up: the cancel comes while it lists.
  const reading = reader.read();
  await new Promise((done) => setTimeout(done, 5));
  await reader.cancel(new Error("refused"));
  await reading.catch(() => {});
  await new Promise((done) => setTimeout(done, 200));
  assertEquals(deleted, [], "the clean-up went on after the cancel");
});

/** `count` small parts of random bytes, their pin, and a fetch that serves
 * them, logging `fetch <at>` to `events`. */
async function smallParts(count: number, events: string[]) {
  const bytes = 1024;
  const file = crypto.getRandomValues(new Uint8Array(bytes * count));
  const names = [...Array(count).keys()].map((at) => `s.zip.${at}`);
  const pin = {
    size: file.byteLength,
    parts: {
      bytes,
      sha256: await Promise.all(
        names.map((_, at) =>
          sha256Hex(file.slice(at * bytes, (at + 1) * bytes))
        ),
      ),
    },
  };
  const fetchImpl = ((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith(".parts.json")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ size: pin.size, partBytes: bytes, parts: names }),
        ),
      );
    }
    const at = Number(url.split(".").pop());
    events.push(`fetch ${at}`);
    return Promise.resolve(
      new Response(file.slice(at * bytes, (at + 1) * bytes)),
    );
  }) as typeof fetch;
  return { pin, fetchImpl };
}

Deno.test("a progress report that throws stops the download like any failure", async () => {
  const events: string[] = [];
  const { pin, fetchImpl } = await smallParts(6, events);
  const cache = memoryCaches();
  const reader = (await fetchVerifiedSnapshot(
    "https://pg.invalid/s.zip",
    pin,
    fetchImpl,
    () => {
      throw new Error("the status line is gone");
    },
    cache,
  )).getReader();
  await assertRejects(() => reader.read(), Error, "the status line is gone");
  const atFailure = [...events];
  const keptAtFailure = cache.store.size;
  await new Promise((done) => setTimeout(done, 200));
  assertEquals(events, atFailure, "a part was asked for after the failure");
  assertEquals(cache.store.size, keptAtFailure, "a part was kept after it");
});

Deno.test("a cancel waits for a cache clean-up delete already under way", async () => {
  const events: string[] = [];
  const { pin, fetchImpl } = await smallParts(1, events);
  let release = () => {};
  const held = new Promise<void>((done) => release = done);
  const store = {
    match: () => Promise.resolve(undefined),
    put: () => Promise.resolve(),
    keys: () =>
      Promise.resolve([new Request("https://yurt-snapshot-parts.invalid/old")]),
    delete: async () => {
      events.push("delete started");
      await held;
      events.push("delete done");
      return true;
    },
  };
  const cache = {
    open: () => Promise.resolve(store),
    delete: () => Promise.resolve(true),
  } as unknown as CacheStorage;
  const reader = (await fetchVerifiedSnapshot(
    "https://pg.invalid/s.zip",
    pin,
    fetchImpl,
    undefined,
    cache,
  )).getReader();
  await reader.read();
  // The next read runs the clean-up; its delete is held open.
  const reading = reader.read();
  reading.catch(() => {});
  const deadline = Date.now() + 1000;
  while (!events.includes("delete started")) {
    assert(Date.now() < deadline, "the clean-up never deleted");
    await new Promise((done) => setTimeout(done, 1));
  }
  const cancelled = reader.cancel(new Error("refused")).then(() =>
    events.push("cancel settled")
  );
  setTimeout(release, 50);
  await cancelled;
  assertEquals(events.slice(-2), ["delete done", "cancel settled"]);
});
