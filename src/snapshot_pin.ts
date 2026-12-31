/**
 * Which sandbox snapshots the site pins and when one may be restored: the
 * kinds, their pins, and the identity a snapshot must have been built
 * from. No kernel import here: the local server and the desktop app
 * (scripts/desktop.ts, compiled without the kernel checkout) import this
 * module, while the file codec that needs the kernel host's seal image
 * stays in src/sandbox_snapshot.ts, which re-exports all of it.
 */
import {
  type BuiltFrom,
  parseSnapshotPin,
  type Pins,
  type SnapshotIdentity,
  type SnapshotPin,
} from "./pins.ts";

export type { BuiltFrom, SnapshotIdentity, SnapshotPin };

/** Where the page fetches the snapshot (in parts, src/image_parts.ts). */
export const SANDBOX_SNAPSHOT_NAME = "snapshot/sandbox.seal.zip";
export const SANDBOX_SNAPSHOT_PATH = `./${SANDBOX_SNAPSHOT_NAME}`;

/**
 * Which snapshot a device restores by default, each made from the slim
 * image: a desktop the one with the Python set and Jupyter installed; a
 * tablet or phone the tablet's, with python alone installed
 * (src/device.ts platformSnapshotKind).
 * A desktop that asks for Go (`?env=go`, or Go on the start screen:
 * src/device.ts chooseEnv) restores the Go one instead: the go package and
 * a build cache that already holds the standard library it compiled, no
 * Python. Each has its own
 * pins.json entry, file, capture mode and release tag; the checks are the
 * same. `?env=rust` restores the Rust one the same way: the rust package,
 * the clang it links with, and ~/main.rs. A phone's or tablet's page asks the live index about python
 * alone (checkPythonSet); a Go page asks about the go package
 * (`builtFrom.pythonSet` then holds that package's layer key).
 */
export type SnapshotKind = "desktop" | "tablet" | "go" | "playwright" | "rust";

export const SNAPSHOT_KINDS: Record<SnapshotKind, {
  /** Its artifacts/pins.json entry. */
  pinKey:
    | "snapshot"
    | "tabletSnapshot"
    | "goSnapshot"
    | "playwrightSnapshot"
    | "rustSnapshot";
  /** Its file in the site, published in parts. */
  name: string;
  /** The release asset (the name's last part). */
  asset: string;
  /** `?snapshot=<capture>` makes it. */
  capture:
    | "capture"
    | "capture-tablet"
    | "capture-go"
    | "capture-playwright"
    | "capture-rust";
  /** Its release tag, before the train. */
  tagPrefix: string;
}> = {
  desktop: {
    pinKey: "snapshot",
    name: SANDBOX_SNAPSHOT_NAME,
    asset: "sandbox.seal.zip",
    capture: "capture",
    tagPrefix: "snapshot-",
  },
  tablet: {
    pinKey: "tabletSnapshot",
    name: "snapshot/tablet.seal.zip",
    asset: "tablet.seal.zip",
    capture: "capture-tablet",
    tagPrefix: "snapshot-tablet-",
  },
  go: {
    pinKey: "goSnapshot",
    name: "snapshot/go.seal.zip",
    asset: "go.seal.zip",
    capture: "capture-go",
    tagPrefix: "snapshot-go-",
  },
  // The Playwright demo's (src/playwright_demo.ts): node, playwright-core
  // and the yurt-chrome module already in the login home, no Python.
  playwright: {
    pinKey: "playwrightSnapshot",
    name: "snapshot/playwright.seal.zip",
    asset: "playwright.seal.zip",
    capture: "capture-playwright",
    tagPrefix: "snapshot-playwright-",
  },
  rust: {
    pinKey: "rustSnapshot",
    name: "snapshot/rust.seal.zip",
    asset: "rust.seal.zip",
    capture: "capture-rust",
    tagPrefix: "snapshot-rust-",
  },
};

/** The page query that restores `kind` (the platform it is made for, and
 * Go's or Rust's `env`): what a printed restore URL and a live check open. */
export function kindQuery(kind: SnapshotKind): string {
  return kind === "go" || kind === "playwright" || kind === "rust"
    ? `platform=desktop&env=${kind}`
    : `platform=${kind}`;
}

export const SNAPSHOT_KIND_NAMES = Object.keys(
  SNAPSHOT_KINDS,
) as SnapshotKind[];

/** The kind `?snapshot=<value>` captures, or undefined. */
export function captureKindOf(
  value: string | null,
): SnapshotKind | undefined {
  return SNAPSHOT_KIND_NAMES.find((kind) =>
    SNAPSHOT_KINDS[kind].capture === value
  );
}

/** The command line tools every browser snapshot installs with its
 * packages, in the same `pkg install` (yurt-ports#369: the slim image has
 * none of them). Each resolves to its own newest release (resolveSet). */
export const TOOL_PACKAGES: readonly string[] = [
  "zsh",
  "make",
  "jq",
  "sqlite",
  "zstd",
  "xz",
];

/** python's interpreter built for a browser's engine, which the page puts in
 * the place of python's own (src/python_install.ts `useBrowserPython`). */
export const BROWSER_PYTHON_PACKAGE = "python-browser";

/** The tablet snapshot's Python: the interpreter alone, installed with
 * pkg on the slim image (no numpy, pyzmq or Jupyter kernel: a tablet runs
 * no Jupyter). Its capture installs it, and its restore asks the live
 * index about it, keyed like the full set (a layer key). */
export const TABLET_PYTHON_SET: readonly string[] = [
  "python",
  BROWSER_PYTHON_PACKAGE,
];

export function tabletPythonRequest(
  pins: Pick<Pins, "browserImage">,
): { label: string; set: string[]; image: string } | undefined {
  return pins.browserImage === undefined ? undefined : {
    label: "Python",
    set: [...TABLET_PYTHON_SET, ...TOOL_PACKAGES],
    image: pins.browserImage.sha256,
  };
}

/** The Go snapshot's set: the go package alone, installed with pkg on the
 * slim image. Its capture installs it and warms its build cache
 * (src/capture_outcome.ts goWarmupScript), and its restore asks the
 * live index about it, keyed like a Python set (a layer key). */
export const GO_SET: readonly string[] = ["go"];

export function goSetRequest(
  pins: Pick<Pins, "browserImage">,
): { label: string; set: string[]; image: string } | undefined {
  return pins.browserImage === undefined ? undefined : {
    label: "Go",
    set: [...GO_SET, ...TOOL_PACKAGES],
    image: pins.browserImage.sha256,
  };
}

/** The Playwright snapshot's set: node alone, installed with pkg on the
 * slim image; its capture then stages playwright-core and the yurt-chrome
 * module (src/playwright_setup.ts), and its restore asks the live index
 * about node, keyed like a Python set (a layer key). */
export const PLAYWRIGHT_SET: readonly string[] = ["node"];

export function playwrightSetRequest(
  pins: Pick<Pins, "browserImage">,
): { label: string; set: string[]; image: string } | undefined {
  return pins.browserImage === undefined ? undefined : {
    label: "node",
    set: [...PLAYWRIGHT_SET, ...TOOL_PACKAGES],
    image: pins.browserImage.sha256,
  };
}

/** The Rust snapshot's set: the rust package (rustc and cargo; pkg brings
 * the clang it links with), installed on the slim image. Its capture then
 * leaves ~/main.rs, once it has compiled and run
 * (src/capture_outcome.ts rustWarmupScript), and its restore asks the live
 * index about rust, keyed like a Python set (a layer key). */
export const RUST_SET: readonly string[] = ["rust"];

export function rustSetRequest(
  pins: Pick<Pins, "browserImage">,
): { label: string; set: string[]; image: string } | undefined {
  return pins.browserImage === undefined ? undefined : {
    label: "Rust",
    set: [...RUST_SET, ...TOOL_PACKAGES],
    image: pins.browserImage.sha256,
  };
}

/** What a snapshot holds, recorded at capture: pkg's installed list and
 * one line for people (src/linux_remark.ts). */
export type SnapshotContents = {
  packages: { name: string; version: string; build: string }[];
  remark: string;
};
/** The seal image version this page's host writes and restores, the
 * only one it reads (src/sandbox_snapshot.ts checks it against the host's
 * own type). */
export const SEAL_VERSION = 10;

/** The page's boot setup, as a snapshot records it: bump it when
 * src/boot.ts changes what a boot stages beside the image or how it sets
 * up the login user, so a snapshot made the old way is not restored.
 * 2: /etc/motd holds this Linux's remark (src/linux_remark.ts). */
export const BOOT_SETUP = 2;

/** The identity a snapshot made under `pins` records, and a restore under
 * them requires. */
export function snapshotIdentity(
  pins: Pick<Pins, "kernelWasm" | "image" | "browserImage" | "pythonSeal">,
): SnapshotIdentity {
  return {
    kernelSha256: pins.kernelWasm.sha256,
    kernelRev: pins.kernelWasm.rev,
    sealVersion: SEAL_VERSION,
    bootSetup: BOOT_SETUP,
    imageSha256: (pins.browserImage ?? pins.image).sha256,
    pythonSealSha256: pins.pythonSeal?.sha256 ?? null,
  };
}

/** A snapshot built from something else than this site's pins (or one
 * whose manifest does not say, or none pinned at all). Nothing of its
 * memory was read. */
export class SnapshotMismatch extends Error {}

/** The site's pinned snapshot of `kind`, when the entry is well formed
 * and was built from the site's own pins: what a restore may download. */
export function pinnedSnapshot(
  pins: Pins,
  kind: SnapshotKind = "desktop",
  /** Whether the kernel's root is a YurtFS store ({@link storeRefusal}). */
  rootStore?: boolean,
): SnapshotPin {
  const entry = pins[SNAPSHOT_KINDS[kind].pinKey];
  if (entry === undefined) {
    throw new SnapshotMismatch(
      kind === "desktop"
        ? "the site pins no sandbox snapshot"
        : `the site pins no ${kind} snapshot (${SNAPSHOT_KINDS[kind].pinKey})`,
    );
  }
  return acceptedSnapshot(entry, pins, undefined, rootStore);
}

/** A snapshot entry (the pin's shape: `?snapshot=1`'s pin, or an uploaded
 * snapshot's manifest, src/snapshot_source.ts) when it is well formed, of
 * this page's format and built from `pins`; else {@link SnapshotMismatch},
 * its message starting with `what`. */
export function acceptedSnapshot(
  entry: unknown,
  pins: Pins,
  what = "pinned snapshot",
  /** Whether the kernel's root is a YurtFS store: the page knows, and
   * takes only a snapshot with ({@link storeRefusal}) or without one;
   * undefined (the release tools, which check a file against the pins and
   * mount nothing) takes either. */
  rootStore?: boolean,
): SnapshotPin {
  let pin: SnapshotPin;
  try {
    pin = parseSnapshotPin(entry);
  } catch (error) {
    throw new SnapshotMismatch(
      `the ${what} entry is malformed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const refused = formatRefusal(pin.format) ??
    storeRefusal(pin.store !== undefined, rootStore);
  if (refused !== undefined) {
    throw new SnapshotMismatch(`the ${what} ${refused}`);
  }
  const why = buildMismatch(pin.builtFrom, snapshotIdentity(pins));
  if (why !== undefined) {
    throw new SnapshotMismatch(
      `${what} ${why.replace(/^sandbox snapshot /, "")}`,
    );
  }
  return pin;
}

/** Refuses a snapshot whose Python set is not the one the live index
 * answers (`live`, a layer key as liveLayerKey makes it): the page asks
 * with the snapshot's own set, which the answer is while the index still
 * offers its releases; a train asks for the newest set, and captures again
 * when it is another.
 * `live` undefined -- the index could not be asked -- takes the snapshot,
 * as a stored layer is used offline. */
export function checkPythonSet(
  builtFrom: BuiltFrom,
  live: string | null | undefined,
): void {
  if (live === undefined || live === builtFrom.pythonSet) return;
  throw new SnapshotMismatch(
    live === null
      // No request at all, the index not asked: a shell-only
      // session, or a page without its pins.
      ? `this page installs no Python (a shell-only session, or no pins), and the snapshot holds ${builtFrom.pythonSet}`
      : builtFrom.pythonSet === null
      ? `the snapshot holds no Python set, the live index offers ${live}`
      : `the snapshot's Python set is ${builtFrom.pythonSet}, the live index offers ${live}`,
  );
}

/** The snapshot's format: a zip of the manifest, the YurtFS root store
 * when the kernel has one, and the kernel memory. */
export const FORMAT = 4;

/** Why a snapshot of `format` is not one this page reads -- "is format
 * N, not 4" -- or undefined. */
export function formatRefusal(format: unknown): string | undefined {
  if (format === FORMAT) return undefined;
  return `is format ${format}, not ${FORMAT}`;
}

/** Why a snapshot with (`hasStore`) or without a YurtFS root store is not
 * restored on a kernel whose root is (`rootStore`) or is not a store, or
 * undefined. `rootStore` undefined takes either. */
export function storeRefusal(
  hasStore: boolean,
  rootStore: boolean | undefined,
): string | undefined {
  if (rootStore === undefined || hasStore === rootStore) return undefined;
  return hasStore
    ? "carries a YurtFS root store, and this kernel keeps its root filesystem in its memory"
    : "holds the kernel memory alone, and this kernel's root filesystem is a YurtFS store that it does not hold; capture it again";
}

/** Why a snapshot's `builtFrom` is not `expected` (every field `expected`
 * has), or undefined when it is the same build. */
export function buildMismatch(
  builtFrom: Partial<BuiltFrom> | undefined,
  expected: SnapshotIdentity | BuiltFrom,
): string | undefined {
  if (builtFrom === undefined) {
    return "sandbox snapshot does not say what it was built from";
  }
  const want = expected as Partial<BuiltFrom>;
  const differs = (Object.keys(want) as (keyof BuiltFrom)[])
    .filter((key) => builtFrom[key] !== want[key])
    .map((key) => `${key} ${builtFrom[key]}, not ${want[key]}`);
  return differs.length === 0
    ? undefined
    : `sandbox snapshot was built from ${differs.join("; ")}`;
}

/** Where the page fetches the Suspend/Resume notebook's ready image. */
export const NOTEBOOK_IMAGE_NAME = "snapshot/notebook.seal.zip";

/** What a release makes and pins (scripts/release-snapshot.ts): each device's
 * snapshot, and the ready notebook, which no device boots from. */
export type ReleaseKind = SnapshotKind | "notebook";

export const RELEASE_KINDS: Record<ReleaseKind, {
  pinKey: (typeof SNAPSHOT_KINDS)[SnapshotKind]["pinKey"] | "notebookSnapshot";
  name: string;
  asset: string;
  tagPrefix: string;
}> = {
  ...SNAPSHOT_KINDS,
  notebook: {
    pinKey: "notebookSnapshot",
    name: NOTEBOOK_IMAGE_NAME,
    asset: "notebook.seal.zip",
    tagPrefix: "snapshot-notebook-",
  },
};

/** The ready notebook image's format (src/notebook_image.ts), no sandbox
 * snapshot's. */
export const NOTEBOOK_FORMAT = 101;

/** Bump it when public/demo/cell_server.py or src/notebook_guest.ts changes, so
 * a page never starts an image that holds the older one
 * (tests/notebook_image_test.ts). */
export const NOTEBOOK_SETUP = 5;

/** What a ready notebook image made under `pins` records. */
export function notebookIdentity(
  pins: Parameters<typeof snapshotIdentity>[0],
): SnapshotIdentity {
  return { ...snapshotIdentity(pins), bootSetup: NOTEBOOK_SETUP };
}

export function notebookImageRefusal(
  { format, builtFrom }: { format: number; builtFrom: BuiltFrom },
  expected: SnapshotIdentity | BuiltFrom,
): string | undefined {
  if (format !== NOTEBOOK_FORMAT) {
    return `the notebook image is format ${format}, not ${NOTEBOOK_FORMAT}`;
  }
  return buildMismatch(builtFrom, expected);
}

/** The pinned ready notebook image, when it was made from the site's own pins;
 * else a {@link SnapshotMismatch}. */
export function pinnedNotebookImage(pins: Pins): SnapshotPin {
  if (pins.notebookSnapshot === undefined) {
    throw new SnapshotMismatch(
      "the site pins no ready notebook (notebookSnapshot)",
    );
  }
  let pin: SnapshotPin;
  try {
    pin = parseSnapshotPin(pins.notebookSnapshot);
  } catch (error) {
    throw new SnapshotMismatch((error as Error).message);
  }
  const why = notebookImageRefusal(pin, notebookIdentity(pins));
  if (why !== undefined) throw new SnapshotMismatch(why);
  return pin;
}

/** Every part sha256 the site's snapshot pins name, of every kind: what
 * the page's part cache keeps (src/sandbox_snapshot.ts
 * fetchVerifiedSnapshot), so a desktop and a Go page do not evict each
 * other's parts. A malformed entry names none. */
export function pinnedPartDigests(pins: Pins): string[] {
  return Object.values(RELEASE_KINDS).flatMap(({ pinKey }) => {
    const entry = pins[pinKey];
    if (entry === undefined) return [];
    try {
      return parseSnapshotPin(entry).parts.sha256;
    } catch {
      return [];
    }
  });
}

/** A pinned snapshot's download in whole MB, or `about` when `entry` (its
 * pins.json entry) is missing or does not parse. */
export function downloadMB(entry: unknown, about: number): number {
  try {
    return Math.round(parseSnapshotPin(entry).size / 1e6);
  } catch {
    return about;
  }
}
