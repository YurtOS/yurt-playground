export type ArtifactPin = {
  repo: string;
  rev: string;
  build: string;
  path: string;
  sha256: string;
};

export type Pins = {
  /** `rootStore: true` once the pinned kernel's root is a YurtFS store
   * (src/root_store.ts): every snapshot of it must then carry the store,
   * and none of a kernel without one may. Set with the kernel pin that
   * brings it; tests/root_store_snapshot_test.ts holds it to the pinned
   * JS host. */
  kernelWasm: ArtifactPin & { rootStore?: true };
  /** The full image: the desktop app, the CLI, and (on a site with no
   * slim pin) the suspend/resume kernel's standard library. */
  image: ArtifactPin;
  /** The slim image the browser boots: no Node, and no Python set. Absent,
   * the browser boots `image`, as before. Its pages install the Python set
   * from the live signed repository (src/python_install.ts): packages are
   * not pinned here. `python` is the python package the image itself
   * ships, from its pkg installed list (scripts/release-playground.sh);
   * absent, it ships none. pkg never replaces it, so the set installed
   * beside it is the one at its build. */
  browserImage?: ArtifactPin & {
    python?: { version: string; build: string };
    /** sha256 of the slim image's chunk index (yurtos-kernel#5615,
     * src/image_chunks.ts): `?snapshot=0` boots `/` over the image's
     * chunks instead of unpacking it. Derived from the image by
     * `yurt-image-chunks produce`, which is deterministic. The image
     * release publishes the chunks (`playground-slim.chunks.tar`, whose
     * sha256 sidecar the train pins here); scripts/install-pinned-artifacts.sh
     * fetches them and the static build refuses an index of another
     * sha256. */
    chunkIndex?: string;
  };
  /** Earlier trains' chunked slim images the site keeps serving, so a tab
   * opened before a deploy still reads its chunks (yurtos-kernel#5615):
   * `[{chunkIndex, releaseRepo, release}]`, newest first, written by
   * scripts/release-playground.sh. Kept as written, like `snapshot`: only
   * the install script and the static build read it
   * (scripts/install-image-chunks.ts keptImageChunkPins), and an entry of
   * another shape is left out, never a failed boot or deploy. */
  keptImageChunks?: unknown;
  /** The train's sealable CPython (the notebook kernel's interpreter),
   * built with the Python set it belongs to: what names that set here. */
  pythonSeal?: { sha256: string };
  /** The sealed sandbox `?snapshot=1` restores (src/sandbox_snapshot.ts),
   * captured locally by scripts/release-snapshot.ts and published as a
   * yurt-playground release; absent, `?snapshot=1` boots as without it.
   * Kept as written: only `?snapshot=1`, the static build and the release
   * script read it, through parseSnapshotPin, so an entry of another shape
   * never breaks a default boot or a deploy. */
  snapshot?: unknown;
  /** The desktop's Rust snapshot (src/snapshot_pin.ts, kind `rust`). */
  rustSnapshot?: unknown;
  /** The tablet's (a phone's too), and the desktop's Go and Playwright
   * snapshots (src/sandbox_snapshot.ts SNAPSHOT_KINDS), kept as written
   * like `snapshot`. */
  tabletSnapshot?: unknown;
  goSnapshot?: unknown;
  playwrightSnapshot?: unknown;
  /** The Suspend/Resume notebook's ready image (src/notebook_image.ts), kept as
   * written like `snapshot`. */
  notebookSnapshot?: unknown;
};

/** What a sandbox snapshot was built from: a restore needs the same of
 * all of it. The kernel (its wasm, and the rev its JS host is bundled
 * from) and the seal format must match the memory layout; the image, the
 * Python set and the page's boot setup are what the sandbox's files and
 * login came from. */
export type SnapshotIdentity = {
  /** The kernel build the image was sealed under. */
  kernelSha256: string;
  /** The yurtos-kernel rev (`kernelWasm.rev`): the page bundles its JS
   * host from that rev, which can change while the wasm does not. */
  kernelRev: string;
  /** The host's seal image version (`SandboxSealImage.version`). */
  sealVersion: number;
  /** The page's own boot setup (`BOOT_SETUP` in src/sandbox_snapshot.ts):
   * what it stages beside the image and how it sets up the login. */
  bootSetup: number;
  /** The image the sandbox booted (the slim one, when the pins name it). */
  imageSha256: string;
  /** The train's Python set, by its sealable CPython's hash (`pythonSeal`);
   * null on a site that pins none. */
  pythonSealSha256: string | null;
};

/** What a snapshot records it was built from: its identity, and the
 * Python set the capture installed from the live repository (its layer
 * key, src/python_layer.ts), which a restore compares with the live index
 * as a stored layer is. */
export type BuiltFrom = SnapshotIdentity & {
  /** null on a site that installs no Python (the full image has it). */
  pythonSet: string | null;
  /** The ready notebook image's: the index_version its Python was verified
   * under. */
  indexVersion?: number;
};

export type SnapshotPin = {
  releaseRepo: string;
  release: string;
  /** The snapshot zip's format (its manifest's, src/sandbox_snapshot.ts):
   * a page restores only its own. */
  format: number;
  /** The whole zip's sha256: the release's and the install's check
   * (scripts/install-pinned-artifacts.sh). */
  sha256: string;
  size: number;
  /** The parts the site publishes the zip in (src/image_parts.ts): every
   * one but the last `bytes` long, and each one's sha256, in order. A
   * restore checks each part against its sha256 before any of its bytes
   * is used (src/sandbox_snapshot.ts fetchVerifiedSnapshot). */
  parts: SnapshotParts;
  builtFrom: BuiltFrom;
  /** The kernel memory a restore allocates (the manifest's memoryBytes):
   * checked against the manifest's before anything is allocated, so
   * required from format 4 (the zip) on. */
  memoryBytes?: number;
  /** What it holds (src/sandbox_snapshot.ts SnapshotContents). */
  contents?: {
    packages: { name: string; version: string; build: string }[];
    remark: string;
  };
  /** The renderer's peak memory while restoring it, in MiB, as
   * scripts/measure-boot.ts measured it in the device's emulation. */
  restorePeakMiB?: number;
  /** The YurtFS root store the zip carries beside the kernel memory
   * (src/root_store.ts), as its manifest names it; absent, the zip is
   * the kernel memory alone. */
  store?: StorePin;
};

export type SnapshotParts = { bytes: number; sha256: string[] };

/** A YurtFS store's identity (yurtos-kernel#4089, the kernel's
 * `Identity`): its lineage UUID, its last batch's sequence and the
 * history hash `H` up to it. Two stores that diverged never share it, so
 * a checkpoint binds it and a restore refuses any other. */
export type StoreIdentity = {
  /** 16 bytes, hex. */
  lineage: string;
  /** A u64 in decimal: exact, where a JSON number is not past 2^53. */
  sequence: string;
  /** SHA-256, hex. */
  hash: string;
};

/** `lower.tar` as the store's `meta` records it: the pinned image
 * (`builtFrom.imageSha256`) inflated, so a snapshot never ships it. */
export type StoreLower = { bytes: number; sha256: string };

/** A snapshot's store, as its pin names it: which one, and how much its
 * export holds (src/store_log.ts: the files it names, their lengths' sum
 * and the bytes its pieces hold, which a sparse file's holes are not). A
 * restore checks the manifest's against these before it writes
 * anything, and never writes past them, before or after every part's
 * hash is checked, as it never allocates more memory than `memoryBytes`. */
export type StorePin = {
  identity: StoreIdentity;
  files: number;
  bytes: number;
  pieceBytes: number;
};

/** A store identity (a pin's, or a snapshot manifest's), checked; `fail`
 * is called with what is wrong. */
export function parseStoreIdentity(
  raw: unknown,
  fail: (what: string) => never,
): StoreIdentity {
  const isHex = (value: unknown, bytes: number): value is string =>
    typeof value === "string" &&
    new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(value);
  const value = (raw ?? {}) as Record<string, unknown>;
  if (
    !isHex(value.lineage, 16) || !isHex(value.hash, 32) ||
    typeof value.sequence !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(value.sequence)
  ) {
    fail(
      "store.identity must be {lineage: 16 bytes hex, sequence: decimal, hash: sha256}",
    );
  }
  return {
    lineage: value.lineage as string,
    sequence: value.sequence as string,
    hash: value.hash as string,
  };
}

/** A store pin (a pin's, or a snapshot manifest's identity and totals),
 * checked; `fail` is called with what is wrong. */
export function parseStorePin(
  raw: unknown,
  fail: (what: string) => never,
): StorePin {
  const value = (raw ?? {}) as Record<string, unknown>;
  const identity = parseStoreIdentity(value.identity, fail);
  // At least the active journal and meta.
  if (!Number.isSafeInteger(value.files) || (value.files as number) < 2) {
    fail("store.files must be an integer of at least 2");
  }
  if (!Number.isSafeInteger(value.bytes) || (value.bytes as number) <= 0) {
    fail("store.bytes must be a positive integer");
  }
  if (
    !Number.isSafeInteger(value.pieceBytes) ||
    (value.pieceBytes as number) <= 0 ||
    (value.pieceBytes as number) > (value.bytes as number)
  ) {
    fail("store.pieceBytes must be a positive integer, at most store.bytes");
  }
  return {
    identity,
    files: value.files as number,
    bytes: value.bytes as number,
    pieceBytes: value.pieceBytes as number,
  };
}

export type ArtifactSource = "artifacts" | "siblings" | "urls";

export type ResolvedArtifacts = {
  kernelWasmPath: string;
  imagePath: string;
  source: ArtifactSource;
};

export type ResolveArtifactsOptions = {
  artifactsDir: string;
  pins: Pins;
  kernelRoot?: string;
  portsRoot?: string;
  kernelUrl?: string;
  imageUrl?: string;
  fetchBytes?: (url: string) => Promise<Uint8Array>;
};

export class PinResolutionError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "PinResolutionError";
    this.exitCode = exitCode;
  }
}

const KERNEL_BLOB = "yurt_kernel.wasm";
const IMAGE_BLOB = "playground.yurtimg";

const MISSING_SOURCE_HELP = [
  "no matching playground artifacts.",
  "provide one of:",
  "  1. artifacts/yurt_kernel.wasm and artifacts/playground.yurtimg",
  "  2. YURT_KERNEL_ROOT and YURT_PORTS_ROOT pointing at sibling checkouts",
  "  3. PLAYGROUND_KERNEL_WASM_URL and PLAYGROUND_IMAGE_URL",
].join("\n");

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function parsePins(raw: unknown): Pins {
  if (raw === null || typeof raw !== "object") {
    throw new PinResolutionError("pins.json must be an object", 1);
  }
  const value = raw as {
    kernelWasm?: unknown;
    image?: unknown;
    browserImage?: unknown;
    pythonSeal?: { sha256?: unknown } | null;
    snapshot?: unknown;
    tabletSnapshot?: unknown;
    goSnapshot?: unknown;
    playwrightSnapshot?: unknown;
    rustSnapshot?: unknown;
    notebookSnapshot?: unknown;
    keptImageChunks?: unknown;
  };
  const pins: Pins = {
    kernelWasm: parsePin(value.kernelWasm, "kernelWasm"),
    image: parsePin(value.image, "image"),
  };
  const rootStore = (value.kernelWasm as { rootStore?: unknown }).rootStore;
  if (rootStore === true) pins.kernelWasm.rootStore = true;
  else if (rootStore !== undefined) {
    throw new PinResolutionError(
      "kernelWasm.rootStore must be true or absent",
      1,
    );
  }
  if (value.browserImage !== undefined) {
    pins.browserImage = parsePin(value.browserImage, "browserImage");
    const python = (value.browserImage as { python?: unknown }).python;
    if (python !== undefined) {
      const { version, build } = (python ?? {}) as Record<string, unknown>;
      if (
        typeof version !== "string" || version === "" ||
        typeof build !== "string" || !/^yurt_\d+$/.test(build)
      ) {
        throw new PinResolutionError(
          "browserImage.python must be {version, build: yurt_N}",
          1,
        );
      }
      pins.browserImage.python = { version, build };
    }
    const chunkIndex = (value.browserImage as { chunkIndex?: unknown })
      .chunkIndex;
    if (chunkIndex !== undefined) {
      if (
        typeof chunkIndex !== "string" || !/^[0-9a-f]{64}$/.test(chunkIndex)
      ) {
        throw new PinResolutionError(
          "browserImage.chunkIndex must be a lowercase hex sha256",
          1,
        );
      }
      pins.browserImage.chunkIndex = chunkIndex;
    }
  }
  // Read only for a snapshot's identity: an entry of another shape is
  // left out (the identity then names none, and no snapshot matches it)
  // rather than failing the default boot or a deploy.
  const sealSha256 = value.pythonSeal?.sha256;
  if (typeof sealSha256 === "string" && sealSha256 !== "") {
    pins.pythonSeal = { sha256: sealSha256.toLowerCase() };
  }
  if (value.snapshot !== undefined) pins.snapshot = value.snapshot;
  if (value.tabletSnapshot !== undefined) {
    pins.tabletSnapshot = value.tabletSnapshot;
  }
  if (value.goSnapshot !== undefined) pins.goSnapshot = value.goSnapshot;
  if (value.rustSnapshot !== undefined) pins.rustSnapshot = value.rustSnapshot;
  if (value.playwrightSnapshot !== undefined) {
    pins.playwrightSnapshot = value.playwrightSnapshot;
  }
  if (value.notebookSnapshot !== undefined) {
    pins.notebookSnapshot = value.notebookSnapshot;
  }
  if (value.keptImageChunks !== undefined) {
    pins.keptImageChunks = value.keptImageChunks;
  }
  return pins;
}

/** A pins.json `snapshot` entry, checked; throws on any other shape. */
export function parseSnapshotPin(raw: unknown): SnapshotPin {
  const fail = (what: string): never => {
    throw new PinResolutionError(`snapshot.${what}`, 1);
  };
  const isHex = (value: unknown): value is string =>
    typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  const value = (raw ?? {}) as Record<string, unknown>;
  for (const key of ["releaseRepo", "release"] as const) {
    if (typeof value[key] !== "string" || value[key] === "") {
      fail(`${key} must be a string`);
    }
  }
  if (!Number.isInteger(value.format)) fail("format must be an integer");
  if (!isHex(value.sha256)) fail("sha256 must be a lowercase sha256");
  if (!Number.isInteger(value.size) || (value.size as number) <= 0) {
    fail("size must be a positive integer");
  }
  const parts = (value.parts ?? {}) as Record<string, unknown>;
  if (
    !Number.isInteger(parts.bytes) || (parts.bytes as number) <= 0 ||
    !Array.isArray(parts.sha256) || !parts.sha256.every(isHex) ||
    parts.sha256.length !==
      Math.ceil((value.size as number) / (parts.bytes as number))
  ) fail("parts must be {bytes, sha256: [a sha256 per part of size]}");
  const built = (value.builtFrom ?? {}) as Record<string, unknown>;
  if (!isHex(built.kernelSha256) || !isHex(built.imageSha256)) {
    fail("builtFrom must name the kernel and image sha256");
  }
  if (built.pythonSealSha256 !== null && !isHex(built.pythonSealSha256)) {
    fail("builtFrom.pythonSealSha256 must be a sha256 or null");
  }
  if (typeof built.kernelRev !== "string" || built.kernelRev === "") {
    fail("builtFrom.kernelRev must be a string");
  }
  for (const key of ["sealVersion", "bootSetup"] as const) {
    if (!Number.isInteger(built[key])) {
      fail(`builtFrom.${key} must be an integer`);
    }
  }
  if (
    built.pythonSet !== null &&
    (typeof built.pythonSet !== "string" || built.pythonSet === "")
  ) fail("builtFrom.pythonSet must be a string or null");
  if (
    built.indexVersion !== undefined && !Number.isInteger(built.indexVersion)
  ) fail("builtFrom.indexVersion must be an integer");
  if (
    (value.memoryBytes !== undefined || (value.format as number) >= 4) &&
    (!Number.isInteger(value.memoryBytes) || (value.memoryBytes as number) <= 0)
  ) fail("memoryBytes must be a positive integer");
  if (
    value.restorePeakMiB !== undefined &&
    (!Number.isInteger(value.restorePeakMiB) ||
      (value.restorePeakMiB as number) <= 0)
  ) fail("restorePeakMiB must be a positive integer");
  const contents = value.contents as
    | { packages?: unknown; remark?: unknown }
    | undefined;
  if (
    contents !== undefined &&
    (typeof contents?.remark !== "string" ||
      !Array.isArray(contents.packages) ||
      !contents.packages.every((p) =>
        p !== null && typeof p === "object" &&
        ["name", "version", "build"].every((k) =>
          typeof (p as Record<string, unknown>)[k] === "string"
        )
      ))
  ) fail("contents must be {packages: [{name, version, build}], remark}");
  const store = value.store === undefined
    ? undefined
    : parseStorePin(value.store, fail);
  return {
    releaseRepo: value.releaseRepo as string,
    release: value.release as string,
    format: value.format as number,
    sha256: value.sha256 as string,
    size: value.size as number,
    parts: {
      bytes: parts.bytes as number,
      sha256: [...parts.sha256 as string[]],
    },
    builtFrom: {
      kernelSha256: built.kernelSha256 as string,
      kernelRev: built.kernelRev as string,
      sealVersion: built.sealVersion as number,
      bootSetup: built.bootSetup as number,
      imageSha256: built.imageSha256 as string,
      pythonSealSha256: built.pythonSealSha256 as string | null,
      pythonSet: built.pythonSet as string | null,
      ...(built.indexVersion === undefined
        ? {}
        : { indexVersion: built.indexVersion as number }),
    },
    ...(value.memoryBytes === undefined
      ? {}
      : { memoryBytes: value.memoryBytes as number }),
    ...(contents === undefined
      ? {}
      : { contents: contents as NonNullable<SnapshotPin["contents"]> }),
    ...(value.restorePeakMiB === undefined
      ? {}
      : { restorePeakMiB: value.restorePeakMiB as number }),
    ...(store === undefined ? {} : { store }),
  };
}

export async function loadPins(path: string): Promise<Pins> {
  return parsePins(JSON.parse(await Deno.readTextFile(path)));
}

export async function resolveArtifacts(
  opts: ResolveArtifactsOptions,
): Promise<ResolvedArtifacts> {
  const kernelPath = joinPath(opts.artifactsDir, KERNEL_BLOB);
  const imagePath = joinPath(opts.artifactsDir, IMAGE_BLOB);
  const existing = await readPair(kernelPath, imagePath);
  if (existing !== undefined) {
    await assertHashes(
      existing.kernel,
      existing.image,
      opts.pins,
      "artifacts/",
    );
    return { kernelWasmPath: kernelPath, imagePath, source: "artifacts" };
  }

  if (opts.kernelRoot && opts.portsRoot) {
    const kernelSrc = joinPath(
      opts.kernelRoot,
      opts.pins.kernelWasm.path,
    );
    const imageSrc = joinPath(opts.portsRoot, opts.pins.image.path);
    const pair = await readPair(kernelSrc, imageSrc);
    if (pair === undefined) {
      throw new PinResolutionError(
        `sibling artifacts missing:\n  ${kernelSrc}\n  ${imageSrc}`,
        1,
      );
    }
    await assertHashes(pair.kernel, pair.image, opts.pins, "sibling checkouts");
    await writePair(opts.artifactsDir, pair.kernel, pair.image);
    return { kernelWasmPath: kernelPath, imagePath, source: "siblings" };
  }

  if (opts.kernelUrl && opts.imageUrl) {
    const fetchBytes = opts.fetchBytes ?? defaultFetchBytes;
    const pair = {
      kernel: await fetchBytes(opts.kernelUrl),
      image: await fetchBytes(opts.imageUrl),
    };
    await assertHashes(pair.kernel, pair.image, opts.pins, "pin URLs");
    await writePair(opts.artifactsDir, pair.kernel, pair.image);
    return { kernelWasmPath: kernelPath, imagePath, source: "urls" };
  }

  throw new PinResolutionError(MISSING_SOURCE_HELP, 2);
}

function parsePin(raw: unknown, label: string): ArtifactPin {
  if (raw === null || typeof raw !== "object") {
    throw new PinResolutionError(`${label} pin must be an object`, 1);
  }
  const value = raw as Record<string, unknown>;
  for (const key of ["repo", "rev", "build", "path", "sha256"] as const) {
    if (typeof value[key] !== "string" || value[key].length === 0) {
      throw new PinResolutionError(`${label}.${key} must be a string`, 1);
    }
  }
  return {
    repo: value.repo as string,
    rev: value.rev as string,
    build: value.build as string,
    path: value.path as string,
    sha256: (value.sha256 as string).toLowerCase(),
  };
}

async function readPair(
  kernelPath: string,
  imagePath: string,
): Promise<{ kernel: Uint8Array; image: Uint8Array } | undefined> {
  try {
    const kernel = await Deno.readFile(kernelPath);
    const image = await Deno.readFile(imagePath);
    return { kernel, image };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

async function writePair(
  artifactsDir: string,
  kernel: Uint8Array,
  image: Uint8Array,
): Promise<void> {
  await Deno.mkdir(artifactsDir, { recursive: true });
  await Deno.writeFile(joinPath(artifactsDir, KERNEL_BLOB), kernel);
  await Deno.writeFile(joinPath(artifactsDir, IMAGE_BLOB), image);
}

async function assertHashes(
  kernel: Uint8Array,
  image: Uint8Array,
  pins: Pins,
  source: string,
): Promise<void> {
  const kernelSha = await sha256Hex(kernel);
  const imageSha = await sha256Hex(image);
  const problems: string[] = [];
  if (kernelSha !== pins.kernelWasm.sha256) {
    problems.push(
      `kernel wasm sha256 mismatch from ${source}: got ${kernelSha}, pin ${pins.kernelWasm.sha256}`,
    );
  }
  if (imageSha !== pins.image.sha256) {
    problems.push(
      `image sha256 mismatch from ${source}: got ${imageSha}, pin ${pins.image.sha256}`,
    );
  }
  if (problems.length > 0) {
    throw new PinResolutionError(problems.join("\n"), 1);
  }
}

async function defaultFetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new PinResolutionError(
      `fetch ${url} failed: ${response.status}`,
      1,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

function joinPath(root: string, ...parts: string[]): string {
  const trimmed = [root, ...parts]
    .flatMap((part) => part.split("/"))
    .filter((part) => part.length > 0);
  const leading = root.startsWith("/") ? "/" : "";
  return `${leading}${trimmed.join("/")}`;
}
