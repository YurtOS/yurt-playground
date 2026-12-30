/**
 * A sandbox with the Python set already installed, shipped as a sealed
 * kernel (`?snapshot=1`): the page restores it instead of booting the slim
 * image and running `pkg install` (~9,250 files) on every visit.
 *
 * The seal is taken with no guest process alive -- after the install, the
 * shell killed and every helper reaped, before Jupyter -- so the restore
 * brings back no process to rewind: the page then starts its shell and
 * Jupyter on it as after a boot.
 *
 * File: a zip (src/snapshot_zip.ts) of, in this order:
 * - `snapshot.json`, stored: the manifest. What the sandbox was built from
 *   ({@link SnapshotIdentity}; a restore under anything else is refused
 *   before the memory is read), the seal's own fields (bigints written as
 *   `{"$bigint": "<decimal>"}`), and, once the kernel's root is a YurtFS
 *   store, that store's identity, totals and lower (src/root_store.ts);
 * - with a store, `store`, deflated: the store's export, as the log of
 *   the kernel barrier's sink calls (src/store_log.ts: each content
 *   file, the active journal, `meta` last; holes stay holes);
 * - `kernel-memory`, deflated;
 * - in a saved machine with running programs, their parts
 *   (src/sandbox_live.ts).
 * Without a root store the kernel's memory holds the whole filesystem
 * (its ramfs) and the zip holds no store; with one, the memory is only a
 * cache, and a restore writes the store into a fresh one first.
 *
 * The zip is published as a yurt-playground release by
 * scripts/release-snapshot.ts, pinned in artifacts/pins.json (`snapshot`:
 * its sha256, each part's, and what it was built from), fetched into the
 * site by scripts/install-pinned-artifacts.sh, and checked part by part as
 * the page downloads it.
 */
import { createSHA256, type IHasher } from "hash-wasm";
import { sha256Hex } from "./integrity.ts";
import { IMAGE_PART_BYTES, type ImagePartsManifest } from "./image_parts.ts";
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";
import {
  type BuiltFrom,
  parseStorePin,
  type SnapshotIdentity,
  type SnapshotPin,
  type StoreLower,
  type StorePin,
} from "./pins.ts";
import {
  identityMismatch,
  type PageSeal,
  type StoreRestoreTarget,
} from "./root_store.ts";
import {
  decodeLive,
  encodeLive,
  LIVE_FORMAT,
  type LiveManifest,
  liveManifest,
  type LiveState,
  partName,
  partsBytes,
  processesRefusal,
  runningRefusal,
  type SavedTerminals,
} from "./sandbox_live.ts";
import {
  buildMismatch,
  FORMAT,
  formatRefusal,
  SEAL_VERSION,
  type SnapshotContents,
  SnapshotMismatch,
  storeRefusal,
} from "./snapshot_pin.ts";
import { writeZip, type ZipEntry, ZipStreamReader } from "./snapshot_zip.ts";
import { StoreLogReader } from "./store_log.ts";

// The pins half, kernel-free (src/snapshot_pin.ts), for this module's
// existing importers. Code the desktop app or the local server loads
// imports src/snapshot_pin.ts itself.
export * from "./snapshot_pin.ts";

/** The host's seal image version is the one this page writes and
 * restores: a host with another version fails the type check here until
 * SEAL_VERSION follows it. */
const _hostSealVersion: SandboxSealImage["version"] = SEAL_VERSION;

const MANIFEST = "snapshot.json";
const MEMORY = "kernel-memory";
const STORE = "store";
/** A manifest is a few KiB; anything near this is not one. */
const MANIFEST_MAX = 1 << 20;

/** The store as a snapshot's manifest names it: which one, the files and
 * bytes its export holds (the pin's {@link StorePin}), and its lower. */
export type ManifestStore = StorePin & { lower: StoreLower };

type Manifest = Omit<SandboxSealImage, "kernelMemory" | "processes"> & {
  format: number;
  builtFrom: BuiltFrom;
  memoryBytes: number;
  /** What it holds: pkg's installed list and the remark, recorded at
   * capture; a saved sandbox names none. */
  contents?: SnapshotContents;
  store?: ManifestStore;
  /** A saved sandbox's (src/sandbox_file.ts): its kernel memory's sha256,
   * which the signature covers with the rest of the manifest. */
  memorySha256?: string;
  /** A saved sandbox's: this browser's HMAC-SHA-256 of
   * {@link manifestSigningBytes} (src/save_key.ts), as hex. */
  signature?: string;
  /** A saved sandbox's running programs, in one of format
   * {@link LIVE_FORMAT}. */
  live?: LiveManifest;
};

/** A decoded seal, with the terminals its file names. */
export type LoadedSeal = SandboxSealImage & { terminals?: SavedTerminals };

/** The manifest's JSON: a bigint as `{"$bigint": decimal}`, bytes (the
 * seal's `kernelBuildDigest`) as `{"$bytes": lowercase hex}`. */
export function replacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Uint8Array) return { $bytes: hex(value) };
  return value;
}

export function reviver(_key: string, value: unknown): unknown {
  if (
    value === null || typeof value !== "object" ||
    Object.keys(value).length !== 1
  ) {
    return value;
  }
  if ("$bigint" in value) {
    const text = (value as { $bigint: unknown }).$bigint;
    if (typeof text !== "string" || !/^-?(0|[1-9][0-9]*)$/.test(text)) {
      throw new Error(
        "sandbox snapshot manifest holds a bigint that is not a decimal integer",
      );
    }
    return BigInt(text);
  }
  if ("$bytes" in value) {
    const text = (value as { $bytes: unknown }).$bytes;
    if (typeof text !== "string" || !/^(?:[0-9a-f]{2})*$/.test(text)) {
      throw new Error("sandbox snapshot manifest holds bytes that are not hex");
    }
    return Uint8Array.from(
      text.match(/../g) ?? [],
      (pair) => parseInt(pair, 16),
    );
  }
  return value;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The length of a seal's `kernelBuildDigest`, a SHA-256. */
const KERNEL_BUILD_DIGEST_BYTES = 32;

/** The largest value a u64 field of the kernel's clock records holds. */
const U64_MAX = (1n << 64n) - 1n;

/** Why a manifest's seal fields are not a version {@link SEAL_VERSION}
 * image, or undefined. A subset of the kernel host's restore checks, run
 * before anything changes: the fields' shape, and the clock ranges of
 * kernel-host-interface-js validateSealClocks (captureWallNs in
 * (0, u64 max]; monotonicNs and a realtimePinNs in [0, u64 max];
 * realtimeOffsetNs within u64 max of 0). A seal of another version is
 * refused by name: nothing converts one. */
export function sealVersionRefusal(
  manifest: Record<string, unknown>,
): string | undefined {
  if (manifest.version !== SEAL_VERSION) {
    return `holds a seal image of version ${manifest.version}; this page reads version ${SEAL_VERSION} only`;
  }
  const digest = manifest.kernelBuildDigest;
  if (
    !(digest instanceof Uint8Array) ||
    digest.byteLength !== KERNEL_BUILD_DIGEST_BYTES
  ) {
    return "names no kernelBuildDigest of 32 bytes";
  }
  for (
    const key of [
      "kernelToken",
      "monotonicNs",
      "captureWallNs",
      "realtimeOffsetNs",
    ]
  ) {
    if (typeof manifest[key] !== "bigint") return `names no ${key}`;
  }
  const wall = manifest.captureWallNs as bigint;
  if (wall <= 0n) {
    return "names a captureWallNs that is not after the epoch";
  }
  if (wall > U64_MAX) return "names a captureWallNs above u64";
  if (
    manifest.realtimePinNs !== null &&
    typeof manifest.realtimePinNs !== "bigint"
  ) {
    return "names a realtimePinNs that is neither a bigint nor null";
  }
  for (const key of ["monotonicNs", "realtimePinNs"]) {
    const value = manifest[key] as bigint | null;
    if (value !== null && (value < 0n || value > U64_MAX)) {
      return `names a ${key} outside u64`;
    }
  }
  const offset = manifest.realtimeOffsetNs as bigint;
  if (offset < -U64_MAX || offset > U64_MAX) {
    return "names a realtimeOffsetNs beyond u64";
  }
  if (!Array.isArray(manifest.hostWaits)) return "names no hostWaits list";
  if (
    !Array.isArray(manifest.sharedBackings) ||
    !manifest.sharedBackings.every((backing) =>
      typeof backing?.id === "bigint" && backing.bytes instanceof Uint8Array
    )
  ) return "names no sharedBackings list";
  for (
    const key of ["tcpReceive", "hostMounts", "hostFiles", "hostDirectories"]
  ) {
    if (!Array.isArray(manifest[key])) return `names no ${key} list`;
  }
  if (
    manifest.startupMounts !== null &&
    !(manifest.startupMounts instanceof Uint8Array)
  ) return "names startupMounts that are neither bytes nor null";
  const counters = manifest.hostHandleCounters as
    | { file?: unknown; selector?: unknown }
    | undefined;
  if (
    typeof counters?.file !== "bigint" || typeof counters.selector !== "bigint"
  ) return "names no hostHandleCounters";
  return undefined;
}

/** Why a manifest's seal does not belong to the build its `builtFrom`
 * names, or undefined: its kernel build digest is the kernel wasm's
 * sha256, and its version the seal version recorded with the build. */
function sealBuildMismatch(manifest: Partial<Manifest>): string | undefined {
  const built = manifest.builtFrom;
  if (built === undefined) return undefined;
  const digest = hex(manifest.kernelBuildDigest!);
  if (digest !== built.kernelSha256) {
    return `sandbox snapshot's seal is of kernel build ${digest}, and its builtFrom names kernelSha256 ${built.kernelSha256}`;
  }
  if (manifest.version !== built.sealVersion) {
    return `sandbox snapshot's seal is version ${manifest.version}, and its builtFrom names sealVersion ${built.sealVersion}`;
  }
  return undefined;
}

/** An incremental sha256 for a kernel memory (wasm, about as fast as
 * the platform's): never the platform's one-shot digest, which copies its
 * input, so a memory of up to 2 GiB would be held twice. */
export const memoryHasher = (): Promise<IHasher> => createSHA256();

/** `bytes`' sha256 as hex, hashed a slice at a time. */
export async function sha256Sliced(bytes: Uint8Array): Promise<string> {
  const hash = await memoryHasher();
  const slice = 16 * 1024 * 1024;
  for (let at = 0; at < bytes.byteLength; at += slice) {
    hash.update(bytes.subarray(at, at + slice));
  }
  return hash.digest("hex");
}

/** What a saved sandbox's signature covers: its manifest without the
 * signature, as the zip writes it, under a label of its own. With the
 * manifest's `memorySha256`, every byte a restore reads. */
export function manifestSigningBytes(
  manifest: Record<string, unknown>,
): Uint8Array<ArrayBuffer> {
  const { signature: _signature, ...signed } = manifest;
  return new TextEncoder().encode(
    `yurt-sandbox-save-v1\n${JSON.stringify(signed, replacer)}`,
  );
}

/** The snapshot zip for `image`, a seal with no process unless signed: with its
 * root store's files when it was taken with them. With `sign` (a saved
 * sandbox, src/sandbox_file.ts), the manifest also holds the memory's
 * sha256 and `sign`'s signature of {@link manifestSigningBytes}, and the
 * seal may hold processes, whose terminals the file then names too. */
export async function encodeSandboxSnapshot(
  image: PageSeal,
  builtFrom: BuiltFrom,
  contents?: SnapshotContents,
  sign?: (bytes: Uint8Array<ArrayBuffer>) => Promise<string>,
  /** Its programs must load on a phone or tablet. */
  smallDevice = false,
): Promise<Blob> {
  const { terminals } = image as LoadedSeal;
  const running = image.processes.length !== 0;
  if (running && sign === undefined) {
    throw new Error(
      `a sandbox snapshot holds no process; this seal has ${image.processes.length}`,
    );
  }
  if (running || terminals !== undefined) {
    const why = runningRefusal(image, terminals);
    if (why !== undefined) {
      throw new Error(`this machine cannot be saved: ${why}`);
    }
  }
  // Before anything is encoded: as text, shared memory takes many times its
  // size, enough to end the tab.
  const shared = running ? 0 : image.sharedBackings.reduce(
    (sum, { bytes }) => sum + bytes.byteLength,
    0,
  );
  if (shared * 2 > MANIFEST_MAX) {
    throw new Error(
      `the sandbox holds ${
        Math.ceil(shared / 1024)
      } KiB of shared memory, over the ${
        MANIFEST_MAX / 2048
      } KiB a sandbox snapshot takes`,
    );
  }
  const {
    kernelMemory,
    processes,
    rootStore,
    terminals: _loadedWith,
    ...rest
  } = image as PageSeal & LoadedSeal;
  const { hostWaits, sharedBackings, tcpReceive } = rest;
  const live = running
    ? await encodeLive(
      { processes, hostWaits, sharedBackings, tcpReceive } satisfies LiveState,
      sha256Sliced,
    )
    : undefined;
  const tooBig = live &&
    processesRefusal(partsBytes(live.parts), smallDevice);
  if (tooBig !== undefined) {
    throw new Error(`this machine cannot be saved: ${tooBig}`);
  }
  const manifest: Manifest = {
    ...rest,
    // The fields `live` holds instead.
    ...(live === undefined
      ? {}
      : { hostWaits: [], sharedBackings: [], tcpReceive: [] }),
    format: live === undefined ? FORMAT : LIVE_FORMAT,
    builtFrom,
    memoryBytes: kernelMemory.byteLength,
    ...(contents === undefined ? {} : { contents }),
    ...(rootStore === undefined ? {} : {
      store: {
        identity: rootStore.identity,
        files: rootStore.files,
        bytes: rootStore.bytes,
        pieceBytes: rootStore.pieceBytes,
        lower: rootStore.lower,
      },
    }),
    ...(live === undefined ? {} : {
      live: {
        state: live.state,
        parts: live.parts.map(({ bytes, sha256 }) => ({ bytes, sha256 })),
        ...(terminals === undefined ? {} : { terminals }),
      },
    }),
  };
  if (sign !== undefined) {
    manifest.memorySha256 = await sha256Sliced(kernelMemory);
    manifest.signature = await sign(manifestSigningBytes(manifest));
  }
  const manifestBytes = new TextEncoder().encode(
    JSON.stringify(manifest, replacer),
  );
  if (manifestBytes.byteLength > MANIFEST_MAX) {
    throw new Error(
      `the sandbox snapshot's manifest is ${manifestBytes.byteLength} bytes, over the ${MANIFEST_MAX} a page reads`,
    );
  }
  return await writeZip([
    {
      name: MANIFEST,
      bytes: manifestBytes,
      deflate: false,
    },
    ...(rootStore === undefined
      ? []
      : [{ name: STORE, bytes: rootStore.log, deflate: true }]),
    { name: MEMORY, bytes: kernelMemory, deflate: true },
    ...(live?.parts ?? []).map(({ data }, at) => ({
      name: partName(at),
      bytes: data,
      deflate: true,
    })),
  ]);
}

/** Read up to the end of the manifest; the zip's next entries stay in
 * `zip`. */
async function readManifest(zip: ZipStreamReader): Promise<Partial<Manifest>> {
  const entry = await zip.next();
  if (entry?.name !== MANIFEST) {
    throw new Error(`sandbox snapshot does not begin with ${MANIFEST}`);
  }
  return JSON.parse(
    new TextDecoder().decode(await zip.readWhole(entry, MANIFEST_MAX)),
    reviver,
  );
}

/** A manifest's store, checked, or a throw saying what is wrong. */
function manifestStore(raw: unknown): ManifestStore {
  const fail = (what: string): never => {
    throw new Error(`sandbox snapshot manifest's ${what}`);
  };
  const value = (raw ?? {}) as Record<string, unknown>;
  const lower = (value.lower ?? {}) as Record<string, unknown>;
  if (
    !Number.isInteger(lower.bytes) || (lower.bytes as number) <= 0 ||
    typeof lower.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(lower.sha256)
  ) fail("store.lower must be {bytes, sha256}");
  return {
    ...parseStorePin(value, fail),
    lower: { bytes: lower.bytes as number, sha256: lower.sha256 as string },
  };
}

/** Why a manifest is not one this page restores under `expected`:
 * another format (running programs, unless `live` takes them), a store where the kernel has none or none where it has
 * one (`rootStore`; undefined takes either), a malformed store, or
 * another build. */
function manifestMismatch(
  manifest: Partial<Manifest>,
  expected: SnapshotIdentity | BuiltFrom,
  rootStore: boolean | undefined,
  live = false,
): string | undefined {
  const running = live && manifest.format === LIVE_FORMAT;
  if (!running && manifest.live !== undefined) {
    return `sandbox snapshot ${
      formatRefusal(manifest.format) ??
        `is format ${FORMAT} and holds running programs`
    }`;
  }
  const refused = (running ? undefined : formatRefusal(manifest.format)) ??
    sealVersionRefusal(manifest as Record<string, unknown>) ??
    storeRefusal(manifest.store !== undefined, rootStore);
  if (refused !== undefined) return `sandbox snapshot ${refused}`;
  if (
    !Number.isInteger(manifest.memoryBytes) || manifest.memoryBytes! < 0
  ) {
    return "sandbox snapshot manifest names no memoryBytes";
  }
  if (running) {
    try {
      manifest.live = liveManifest(manifest.live);
    } catch (error) {
      return (error as Error).message;
    }
  }
  if (manifest.store !== undefined) {
    try {
      manifest.store = manifestStore(manifest.store);
    } catch (error) {
      return (error as Error).message;
    }
  }
  return buildMismatch(manifest.builtFrom, expected) ??
    sealBuildMismatch(manifest);
}

/** The next entry, which must be `name` of `size` bytes uncompressed. */
async function expectEntry(
  zip: ZipStreamReader,
  name: string,
  size?: number,
): Promise<ZipEntry> {
  const entry = await zip.next();
  if (entry?.name !== name) {
    throw new Error(
      `sandbox snapshot holds ${
        entry?.name ?? "no more entries"
      }, not ${name}, next`,
    );
  }
  if (size !== undefined && entry.size !== size) {
    throw new Error(
      `sandbox snapshot's ${name} is ${entry.size} bytes, not the manifest's ${size}`,
    );
  }
  return entry;
}

/** Write the zip's store into `target`, from the entry after the
 * manifest: the lower from the image first, then the export's log,
 * replayed (never past the manifest's totals, which are the pin's). The
 * store's own bytes are not parsed yet: the copy is completed and
 * replayed only once every part of the zip passed its hash
 * ({@link decodeSandboxSnapshot}). */
async function restoreStore(
  zip: ZipStreamReader,
  store: ManifestStore,
  target: StoreRestoreTarget,
  image: () => Promise<Uint8Array>,
): Promise<StoreLogReader> {
  const lower = await target.materializeLower(await image());
  if (
    lower.bytes !== store.lower.bytes || lower.sha256 !== store.lower.sha256
  ) {
    throw new SnapshotMismatch(
      `the image materializes to a lower.tar of ${lower.bytes} bytes, sha256 ${lower.sha256}; ` +
        `the snapshot's store was made over ${store.lower.bytes} bytes, sha256 ${store.lower.sha256}`,
    );
  }
  const log = new StoreLogReader(target, store);
  await zip.read(await expectEntry(zip, STORE), (chunk) => log.push(chunk));
  log.finish();
  return log;
}

/** Skip the zip's store (a check that mounts nothing), checking its log
 * all the same. */
async function skipStore(
  zip: ZipStreamReader,
  store: ManifestStore,
): Promise<void> {
  const log = new StoreLogReader({
    write: () => {},
    setLength: () => {},
  }, store);
  await zip.read(await expectEntry(zip, STORE), (chunk) => log.push(chunk));
  log.finish();
}

/** A snapshot zip's manifest: what it was built from, read without its
 * memory. Throws {@link SnapshotMismatch} when that is not `expected`
 * (every field it has), or is not for a kernel whose root is (or is not)
 * a store (`rootStore`; undefined takes either). */
export async function checkSandboxSnapshot(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  expected: SnapshotIdentity | BuiltFrom,
  rootStore?: boolean,
): Promise<BuiltFrom> {
  const reader = body.getReader();
  try {
    const manifest = await readManifest(new ZipStreamReader(reader));
    const why = manifestMismatch(manifest, expected, rootStore);
    if (why !== undefined) throw new SnapshotMismatch(why);
    return manifest.builtFrom!;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** A snapshot zip's manifest facts for its pin: its format, its kernel
 * memory, what it holds (when its manifest names it) and its store's
 * identity (when it has one). Reads no memory. */
export async function snapshotHeaderFacts(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<{
  format: number;
  memoryBytes: number;
  contents?: SnapshotContents;
  store?: SnapshotPin["store"];
}> {
  const reader = body.getReader();
  try {
    const manifest = await readManifest(new ZipStreamReader(reader));
    if (!Number.isInteger(manifest.memoryBytes)) {
      throw new Error("sandbox snapshot manifest names no memoryBytes");
    }
    if (!Number.isInteger(manifest.format)) {
      throw new Error("sandbox snapshot manifest names no format");
    }
    return {
      format: manifest.format!,
      memoryBytes: manifest.memoryBytes!,
      ...(manifest.contents === undefined
        ? {}
        : { contents: manifest.contents }),
      ...(manifest.store === undefined ? {} : {
        store: (({ lower: _lower, ...pin }) => pin)(
          manifestStore(manifest.store),
        ),
      }),
    };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Where a restore on a kernel whose root is a store writes the zip's
 * store. */
export type StoreRestore = {
  /** The fresh store to write; the caller discards it on a throw. */
  target: StoreRestoreTarget;
  /** The pin's store: its identity, and the totals its export may not
   * pass. */
  expect: StorePin;
  /** The image the store's lower is materialized from. */
  image: () => Promise<Uint8Array>;
};

/** Read a snapshot zip back into a seal image, to the end of the stream
 * (whose own checks, each part's hash, may still refuse it there). A
 * snapshot not built from `expected` is refused as soon as its manifest
 * is read, before its memory (over 500 MiB) is allocated. `root` says
 * whether the kernel's root is a YurtFS store, and so which zips are
 * taken: false (the default), only one without a store; a
 * {@link StoreRestore}, only one with a store, written into its target
 * first -- a manifest that names another store than the pin's is refused
 * before anything is written, and a written copy that replays to another
 * is refused once the stream ended (so every part was checked first); true,
 * only one with a store, read but not written (the release tools mount
 * nothing); "either", any. */
export async function decodeSandboxSnapshot(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  expected: SnapshotIdentity | BuiltFrom,
  /** Told what the manifest says the snapshot was built from, once it is
   * accepted. */
  onHeader?: (builtFrom: BuiltFrom) => void,
  /** Awaited after the manifest is accepted and before the store or the
   * memory is written: a check that may still refuse the snapshot (the
   * live index's) refuses it before the ~250-545 MiB exist.
   * `processBytes`: what its running programs take besides. */
  beforeAllocate?: (memoryBytes: number, processBytes: number) => Promise<void>,
  root: StoreRestore | boolean | "either" = false,
  /** Check every entry's CRC-32 too: the release tools' full check, whose
   * file no pinned hash covers yet. */
  checkCrc = false,
  /** Awaited with the manifest as read, before any other check of it: a
   * saved sandbox's signature (src/sandbox_file.ts), which refuses the
   * file before anything in it is believed. Only with it is a file with
   * running programs taken. */
  verifyManifest?: (manifest: Record<string, unknown>) => Promise<void>,
  /** Given each piece of the kernel memory as it is read, in order: a
   * saved sandbox's digest, made without a second pass or a copy. */
  onMemory?: (chunk: Uint8Array) => void,
): Promise<LoadedSeal> {
  const store = typeof root === "object" ? root : undefined;
  // A reader, not `for await`: WebKit's ReadableStream is not async-iterable.
  const reader = body.getReader();
  const zip = new ZipStreamReader(reader, { checkCrc });
  try {
    const manifest = await readManifest(zip);
    await verifyManifest?.(manifest as Record<string, unknown>);
    const why = manifestMismatch(
      manifest,
      expected,
      root === "either" ? undefined : root !== false,
      verifyManifest !== undefined,
    );
    if (why !== undefined) throw new SnapshotMismatch(why);
    if (store !== undefined) {
      const named = manifest.store!;
      const pinned = identityMismatch(named.identity, store.expect.identity);
      if (pinned !== undefined) {
        throw new SnapshotMismatch(`the snapshot's manifest says ${pinned}`);
      }
      if (
        named.files !== store.expect.files ||
        named.bytes !== store.expect.bytes ||
        named.pieceBytes !== store.expect.pieceBytes
      ) {
        throw new SnapshotMismatch(
          `the snapshot's manifest names a store of ${named.files} files of ${named.bytes} bytes (${named.pieceBytes} in pieces), ` +
            `not the pinned ${store.expect.files} of ${store.expect.bytes} (${store.expect.pieceBytes})`,
        );
      }
    }
    onHeader?.(manifest.builtFrom!);
    await beforeAllocate?.(
      manifest.memoryBytes!,
      partsBytes(manifest.live?.parts ?? []),
    );
    let log: StoreLogReader | undefined;
    if (manifest.store !== undefined) {
      if (store !== undefined) {
        log = await restoreStore(
          zip,
          manifest.store,
          store.target,
          store.image,
        );
      } else {
        await skipStore(zip, manifest.store);
      }
    }
    const {
      format: _format,
      builtFrom: _builtFrom,
      memoryBytes,
      contents: _contents,
      store: _store,
      memorySha256: _memorySha256,
      signature: _signature,
      live,
      ...seal
    } = manifest as Manifest;
    const entry = await expectEntry(zip, MEMORY, memoryBytes);
    const memory = new Uint8Array(memoryBytes);
    await zip.read(entry, (chunk, offset) => {
      memory.set(chunk, offset);
      onMemory?.(chunk);
    });
    const parts: Uint8Array<ArrayBuffer>[] = [];
    if (live !== undefined) {
      const hash = await memoryHasher();
      for (const [at, { bytes, sha256 }] of live.parts.entries()) {
        const name = partName(at);
        const entry = await expectEntry(zip, name, bytes);
        const part = new Uint8Array(bytes);
        hash.init();
        await zip.read(entry, (chunk, offset) => {
          part.set(chunk, offset);
          hash.update(chunk);
        });
        if (hash.digest("hex") !== sha256) {
          throw new Error(
            `sandbox snapshot's ${name} is not the one its manifest names`,
          );
        }
        parts.push(part);
      }
    }
    if (await zip.next() !== undefined) {
      throw new Error(
        `sandbox snapshot holds an entry after ${
          parts.length === 0 ? "the memory" : "its last part"
        }`,
      );
    }
    await zip.finish();
    if (store !== undefined) {
      // Past every part's hash: only now does the copy get its meta.
      await log!.writeMeta();
      const why = identityMismatch(
        await store.target.complete(),
        manifest.store!.identity,
      );
      if (why !== undefined) {
        throw new SnapshotMismatch(`restoring the snapshot's store: ${why}`);
      }
    }
    if (live === undefined) {
      return { ...seal, kernelMemory: memory, processes: [] };
    }
    const image = {
      ...seal,
      ...decodeLive(live.state, (at) => parts[at]) as LiveState,
      kernelMemory: memory,
    };
    // The fields `live` held, as the manifest's own were checked.
    const malformed = sealVersionRefusal(image);
    if (malformed !== undefined) {
      throw new SnapshotMismatch(`sandbox snapshot ${malformed}`);
    }
    return live.terminals === undefined
      ? image
      : { ...image, terminals: live.terminals };
  } catch (error) {
    // Whatever is still downloading stops: the source is cancelled.
    await reader.cancel(error).catch(() => {});
    throw error;
  }
}

/** The Cache API store that keeps a snapshot's parts between visits,
 * each under its own sha256: a repeat visit downloads nothing. */
export const SNAPSHOT_PARTS_CACHE = "yurt-playground-snapshot-parts-v3";
/** Part caches no page reads (v1, v2): a visit deletes them, so a
 * browser that still holds one gets its storage back. */
const OLD_PARTS_CACHES = [
  "yurt-playground-snapshot-parts-v1",
  "yurt-playground-snapshot-parts-v2",
];
const PART_KEY_ORIGIN = "https://yurt-snapshot-parts.invalid/";

/** How many parts are downloaded at once (20 MiB each), so a few, not all
 * of them. */
export const SNAPSHOT_PARTS_IN_FLIGHT = 3;

/** The snapshot zip at `path`, in the parts the site publishes (transport
 * only: Cloudflare Pages refuses a file over 25 MiB), as a stream for
 * {@link decodeSandboxSnapshot}. Each part is checked against its pinned
 * length and sha256 (`pin.parts`, one platform digest per part) before
 * any of its bytes is handed on, so nothing reads a byte the pin does not
 * name, and a part that fails errors the stream there. Up to
 * {@link SNAPSHOT_PARTS_IN_FLIGHT} parts download at once, and the stream
 * gives them in order. With `cache`, each part is kept there under its
 * sha256 once it passed, taken from there on a later visit -- and checked
 * again, as a download is: a cached part that is not its pinned bytes is
 * dropped and fetched. Once a visit had every part, parts that neither
 * this pin nor `keepDigests` names are dropped. */
export async function fetchVerifiedSnapshot(
  path: string,
  pin: Pick<SnapshotPin, "size" | "parts">,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  /** Bytes had so far, of the whole file's. */
  onProgress?: (loaded: number, total: number) => void,
  cache?: CacheStorage,
  /** Other parts the cache keeps, by sha256: the site's other pinned
   * snapshots' (src/snapshot_pin.ts pinnedPartDigests), so restoring one
   * kind does not evict another's. */
  keepDigests: readonly string[] = [],
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const base = typeof location === "undefined" ? undefined : location.href;
  const manifestUrl = new URL(`${path}.parts.json`, base);
  const manifestResponse = await fetchImpl(manifestUrl);
  if (!manifestResponse.ok) {
    throw new Error(
      `fetch ${path}.parts.json failed: ${manifestResponse.status}`,
    );
  }
  const manifest = await manifestResponse.json() as Partial<
    ImagePartsManifest
  >;
  if (manifest.size !== pin.size) {
    throw new Error(
      `${path} is published as ${manifest.size} bytes, not the pinned ${pin.size}`,
    );
  }
  // The layout, before any part is fetched: the pinned one (every part but
  // the last `partBytes` long, at most the page's own, one sha256 each), so
  // the download is the pin's and no part is bigger than one.
  const partBytes = pin.parts.bytes;
  const digests = pin.parts.sha256;
  const names = manifest.parts;
  if (
    manifest.partBytes !== partBytes || partBytes > IMAGE_PART_BYTES ||
    !Array.isArray(names) || names.length !== digests.length ||
    digests.length !== Math.ceil(pin.size / partBytes)
  ) {
    throw new Error(
      `${path} is published in ${names?.length} parts of ${manifest.partBytes} bytes, ` +
        `not the pinned layout of ${digests.length} parts of ${partBytes} bytes`,
    );
  }
  /** Part `at`'s length in that layout. */
  const lengthOf = (at: number) =>
    Math.min(partBytes, pin.size - at * partBytes);
  for (const old of OLD_PARTS_CACHES) cache?.delete(old).catch(() => {});
  const store = cache === undefined
    ? undefined
    : await cache.open(SNAPSHOT_PARTS_CACHE).catch(() => undefined);
  const giveUp = new AbortController();
  // Keyed by the bytes' own sha256: a key names its content, whichever
  // visit, tab or deploy put it.
  const keyOf = (at: number) => `${PART_KEY_ORIGIN}${digests[at]}`;
  /** Whether `bytes` are part `at` as pinned. */
  const isPinned = async (at: number, bytes: Uint8Array) =>
    bytes.byteLength === lengthOf(at) &&
    await sha256Hex(bytes) === digests[at];
  /** Part `at`, checked: from the cache when it holds the pinned bytes,
   * else fetched (and kept). */
  const part = async (at: number): Promise<Uint8Array<ArrayBuffer>> => {
    const cached = await store?.match(keyOf(at))
      .then(async (response) =>
        response === undefined
          ? undefined
          : new Uint8Array(await response.arrayBuffer())
      )
      // An entry that cannot be read (evicted under it, a storage
      // error) is as good as none: the part is fetched.
      .catch(() => null);
    if (cached instanceof Uint8Array && await isPinned(at, cached)) {
      return cached;
    }
    if (cached !== undefined) {
      await store!.delete(keyOf(at)).catch(() => {});
    }
    const name = names[at];
    const response = await fetchImpl(new URL(name, manifestUrl), {
      signal: giveUp.signal,
    });
    if (!response.ok) {
      throw new Error(`fetch ${name} failed: ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== lengthOf(at)) {
      throw new Error(
        `${name} is ${bytes.byteLength} bytes, not its ${lengthOf(at)}`,
      );
    }
    const actual = await sha256Hex(bytes);
    if (actual !== digests[at]) {
      throw new Error(
        `sandbox snapshot ${name} has sha256 ${actual}, not the pinned ${
          digests[at]
        }`,
      );
    }
    await store?.put(keyOf(at), new Response(bytes)).catch(() => {});
    return bytes;
  };
  const pending: Promise<Uint8Array<ArrayBuffer>>[] = [];
  /** What the stream has under way and not yet settled: the parts asked
   * for, the one being read included (a settled part's bytes are not held
   * here), and the read step itself. */
  const running = new Set<Promise<unknown>>();
  const track = (task: Promise<unknown>) => {
    running.add(task);
    const settled = () => running.delete(task);
    task.then(settled, settled);
  };
  let asked = 0;
  const askMore = () => {
    while (
      asked < names.length && !giveUp.signal.aborted &&
      pending.length < SNAPSHOT_PARTS_IN_FLIGHT
    ) {
      const next = part(asked++);
      pending.push(next);
      track(next);
    }
  };
  /** Abort the parts still downloading and wait for everything under way
   * to settle, so nothing (a digest, a cache put or delete) outlives the
   * stream. Every way the stream ends comes here. */
  const stop = async (reason: unknown) => {
    giveUp.abort(reason);
    await Promise.allSettled(running);
  };
  let loaded = 0;
  /** One read: the next part, or at the end the cache's clean-up. Once
   * the download is given up it says nothing more. */
  const step = async (
    controller: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>,
  ) => {
    const next = pending.shift();
    if (next === undefined) {
      // Every part is had: parts no pin names go (another deploy's,
      // another layout's). Before the end is seen, so the cache is
      // settled when it is.
      const keep = new Set([
        ...names.map((_, at) => keyOf(at)),
        ...keepDigests.map((digest) => `${PART_KEY_ORIGIN}${digest}`),
      ]);
      for (const request of await store?.keys().catch(() => []) ?? []) {
        if (giveUp.signal.aborted) return;
        if (!keep.has(request.url)) {
          await store!.delete(request).catch(() => {});
        }
      }
      if (!giveUp.signal.aborted) controller.close();
      return;
    }
    const bytes = await next;
    if (giveUp.signal.aborted) return;
    askMore();
    loaded += bytes.byteLength;
    onProgress?.(loaded, pin.size);
    controller.enqueue(bytes);
  };
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start() {
      askMore();
    },
    async pull(controller) {
      const reading = step(controller);
      track(reading);
      try {
        await reading;
      } catch (error) {
        await stop(error);
        throw error;
      }
    },
    cancel: stop,
  });
}
