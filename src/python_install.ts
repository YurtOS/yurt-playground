/**
 * Python on the slim image: when the site's pins name a slim image
 * (`browserImage`), the coordinator installs the Python set with the
 * guest's own `pkg` (src/packages.ts) when the image lacks it (no python3,
 * or only the python package; src/coordinator_start.ts), before
 * it starts ipykernel. Which builds is the live signed repository's answer,
 * not the page's: the newest complete set (see {@link PYTHON_SET}).
 */
import { SHORT_BUSY_WAITS_MS } from "./fetch_retry.ts";
import {
  type Catalog,
  fetchWithProgress,
  INSTALL_STALL_MS,
  InstallStalled,
  loadCatalog,
  type PackageHost,
  resolveSet,
  SetNotOffered,
} from "./packages.ts";
import type { InstalledRelease } from "./installed_list.ts";
import { parsePins, type Pins } from "./pins.ts";
import { IndexUnreadable, keyReleases, layerKey } from "./python_layer.ts";
import { siteUrl } from "./site_url.ts";
import { BROWSER_PYTHON_PACKAGE, TOOL_PACKAGES } from "./snapshot_pin.ts";

export { IndexUnreadable };

/** Where the python-browser package has its interpreter. */
export const BROWSER_PYTHON_PATH = "/usr/local/lib/yurt/python3-browser.wasm";

/** The progress messages' label: "Python: downloading python 1.2 MiB of
 * 22.6 MiB". */
export const PYTHON_LABEL = "Python";

/**
 * The Python set, in install order. numpy's and pyzmq's C extensions are
 * linked into python's interpreter, and python-browser is that interpreter
 * again, so the five are published together and share one `yurt_N` build,
 * the set's marker; the page installs the newest build all five have, and
 * never a set that is only partly published.
 */
export const PYTHON_SET = [
  "python",
  "numpy",
  "pyzmq",
  "jupyter-kernel",
  BROWSER_PYTHON_PACKAGE,
];

/** After an install of `set`: puts python-browser's interpreter in the place
 * of python's, once `pkg` has verified and installed both: the same program,
 * built for a browser's engine (yurt-ports ports/python-browser). Moved, not
 * copied: the sandbox's files are the tab's memory. Answers whether python3 is
 * now that build (or the set has none, as Go's): without it python3 is only
 * slower, so a failure is no failed install, but not one to keep for later
 * visits. Throws InstallStalled when the sandbox stops answering for
 * `stallMs`, wherever in the run that is. */
export async function useBrowserPython(
  host: Pick<PackageHost, "stageAndRun">,
  set: readonly string[],
  stallMs = INSTALL_STALL_MS,
): Promise<boolean> {
  if (!set.includes(BROWSER_PYTHON_PACKAGE)) return true;
  const giveUp = new AbortController();
  let alive = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Raced, not only signalled: the run reads the signal while its script
  // runs, not while it starts or cleans up.
  const stalled = new Promise<never>((_, reject) => {
    alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        reject(new InstallStalled(PYTHON_LABEL, stallMs, true));
        giveUp.abort();
      }, stallMs);
    };
  });
  alive();
  try {
    const { code, stderr } = await Promise.race([
      host.stageAndRun(
        [],
        `[ ! -f ${BROWSER_PYTHON_PATH} ] || ` +
          `sudo mv -f ${BROWSER_PYTHON_PATH} /usr/local/bin/python3`,
        { alive, signal: giveUp.signal },
      ),
      stalled,
    ]);
    if (code !== 0) throw new Error(`mv exited with ${code}: ${stderr}`);
    return true;
  } catch (error) {
    if (error instanceof InstallStalled) throw error;
    console.warn("python3 stays the slower build:", error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The set's sealable CPython, for the Suspend/Resume kernel: the same
 * `yurt_N` build as the set it belongs to, never installed in a sandbox;
 * that kernel reads its interpreter out of this archive and its standard
 * library out of `python`'s. */
export const SEAL_PACKAGE = "python-seal";
export const SEAL_WASM_PATH = "/usr/local/lib/yurt/python3-seal.wasm";

/** The Suspend/Resume kernel's set as a suspended notebook records it: its
 * python and python-seal releases, `name@version-build:sha256`, joined. */
export function sealSetId(
  releases: readonly {
    name: string;
    version: string;
    build: string;
    sha256: string;
  }[],
): string {
  return releases.map((r) => `${r.name}@${r.version}-${r.build}:${r.sha256}`)
    .join(";");
}

/** The python and python-seal releases a suspended notebook recorded
 * (`id`, a {@link sealSetId}), while `catalog` still offers exactly them:
 * listed, unyanked, readable, with the same sha256, and at the python the
 * slim image ships (`installed`), if it ships one. `undefined` otherwise,
 * and for a record that is not such an id: the notebook is then refused. */
export function recordedSealSet(
  catalog: Catalog,
  id: unknown,
  installed: readonly InstalledRelease[],
): ReturnType<typeof resolveSet> | undefined {
  if (typeof id !== "string") return undefined;
  const recorded: InstalledRelease[] = [];
  for (const part of id.split(";")) {
    const release = /^([^@]+)@(.+)-(yurt_\d+):[0-9a-f]{64}$/.exec(part);
    if (release === null) return undefined;
    const [, name, version, build] = release;
    recorded.push({ name, version, build });
  }
  let set: ReturnType<typeof resolveSet>;
  try {
    set = resolveSet(catalog, ["python", SEAL_PACKAGE], recorded);
  } catch (error) {
    if (error instanceof SetNotOffered) return undefined;
    throw error;
  }
  const atImage = installed.every((image) =>
    set.every((r) =>
      r.name !== image.name ||
      (r.version === image.version && r.build === image.build)
    )
  );
  // The whole id, sha256s included: a release republished with other bytes
  // is not the one the notebook ran.
  return atImage && sealSetId(set) === id ? set : undefined;
}

/** How the Suspend/Resume kernel's set (python and python-seal, from
 * src/notebook_kernel_worker.ts) is verified in a sandbox of the slim
 * image, given what that sandbox's pkg has installed. pkg reuses an
 * installed release and fetches nothing for it, so a verify-all install
 * may name only what is not installed. An installed python is the image's
 * own, at the set's exact release (resolveSet pinned the set to it): its
 * standard library is staged from the image, which the pins name by its
 * sha256, instead of from the python archive. An installed member at any
 * other release than the set's is an image that cannot run this set, and
 * any other member installed at all is refused: the kernel reads its
 * archive, which pkg would then not verify. */
export function sealVerification<
  R extends { name: string; version: string; build: string },
>(
  releases: readonly R[],
  installed: readonly InstalledRelease[],
  /** Whether the pins say the image ships python (`browserImage.python`):
   * the kernel stages its standard library from the image only then, so
   * a sandbox that disagrees is refused. */
  pinsNamePython?: boolean,
): { verify: R[]; stdlibFromImage: boolean } {
  const verify: R[] = [];
  for (const release of releases) {
    const have = installed.find((r) => r.name === release.name);
    if (have === undefined) {
      verify.push(release);
      continue;
    }
    if (have.version !== release.version || have.build !== release.build) {
      throw new Error(
        `the slim image has ${release.name} ${have.version}-${have.build} ` +
          `installed, not the set's ${release.version}-${release.build}`,
      );
    }
    // Only python's archive may go unverified: its standard library then
    // comes from the image. The kernel reads every other member's archive
    // itself, so pkg must fetch and verify it.
    if (release.name !== "python") {
      throw new Error(
        `the slim image has ${release.name} installed: this kernel reads ` +
          `its archive, so pkg must fetch and verify it`,
      );
    }
  }
  const stdlibFromImage = !verify.some((release) => release.name === "python");
  if (pinsNamePython !== undefined && pinsNamePython !== stdlibFromImage) {
    throw new Error(
      stdlibFromImage
        ? "the slim image ships a python its pins do not name"
        : "the slim image does not ship the python its pins name",
    );
  }
  return { verify, stdlibFromImage };
}

/** What the coordinator installs for Python: the set, resolved against the
 * live index at install time. `undefined` when the site boots the full
 * image (which has Python) and so installs nothing. `installed`: the
 * python the slim image ships (its pin's `python`), which pins the set to
 * its build (src/packages.ts `resolveSet`) -- for the snapshot's and the
 * stored layer's keys, read before the sandbox is; the install itself
 * reads the sandbox's own installed list. */
export function pythonInstallRequest(
  pins: Pick<Pins, "browserImage">,
):
  | {
    label: string;
    set: string[];
    image: string;
    installed?: InstalledRelease[];
  }
  | undefined {
  const slim = pins.browserImage;
  return slim === undefined ? undefined : {
    label: PYTHON_LABEL,
    set: [...PYTHON_SET, ...TOOL_PACKAGES],
    // What a stored install is keyed by (src/python_layer.ts).
    image: slim.sha256,
    ...(slim.python === undefined
      ? {}
      : { installed: [{ name: "python", ...slim.python }] }),
  };
}

/** The Install button's state on an image without python3. */
export function pythonInstallState(
  pins: Pick<Pins, "browserImage"> | undefined,
): { available: boolean; reason: string } {
  return pins !== undefined && pythonInstallRequest(pins) !== undefined
    ? { available: true, reason: "" }
    : {
      available: false,
      reason: "this image's Python is not installable here",
    };
}

/** The site's pins, as a page reads them (`pins.json` at the site's root,
 * from any page path); `undefined` when they cannot be read, and the page then asks for
 * no install. */
export async function fetchSitePins(): Promise<Pins | undefined> {
  try {
    const response = await fetch(siteUrl("./pins.json"));
    if (!response.ok) return undefined;
    return parsePins(await response.json());
  } catch {
    return undefined;
  }
}

/** What the live index is asked about a site's Python set: its members,
 * the slim image, and what the image already has installed of it. */
type PythonSetQuestion = {
  set: readonly string[];
  image?: string;
  installed?: readonly InstalledRelease[];
};

/** How long the live index may take to answer which set it offers; past
 * it, the answer is "cannot tell" (a stored layer, or a snapshot, is then
 * used as when offline). */
const LIVE_INDEX_TIMEOUT_MS = 20_000;

/** The live repository's catalog, its downloads bounded by `signal`. */
const defaultCatalogLoad = (signal: AbortSignal) =>
  loadCatalog((url, limit, onBytes) =>
    // A stored snapshot or layer is used when the index cannot be had.
    fetchWithProgress(url, limit, onBytes, signal, SHORT_BUSY_WAITS_MS)
  );

/** The set the live index offers for `set` on `image`, as a layer key
 * (src/python_layer.ts); undefined when the index answered but does not
 * offer the set (SetNotOffered). Throws IndexUnreadable when the index
 * cannot be had -- downloaded within `timeoutMs` and parsed; a throw while
 * resolving the set (other than SetNotOffered: a crash) is thrown as it
 * is, never taken for an answer. */
export async function liveLayerKey(
  image: string,
  set: readonly string[],
  timeoutMs = LIVE_INDEX_TIMEOUT_MS,
  /** The index read; the live repository's, bounded by `signal`. */
  load: (signal: AbortSignal) => Promise<Catalog> = defaultCatalogLoad,
  /** What pins the set to a build: the python the image ships. */
  installed?: readonly InstalledRelease[],
  /** A snapshot's or a layer's key: answered as it is while the index still
   * offers every release it names -- unyanked, the same archive -- as one
   * complete set; else the newest set, as without it. */
  sealed?: string,
): Promise<string | undefined> {
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), timeoutMs);
  let catalog: Catalog;
  try {
    catalog = await load(giveUp.signal);
  } catch (error) {
    // Any failure to have the index -- a download that failed or ran past
    // the bound, an index or package file that does not parse -- is no
    // answer: as offline (a stored layer, or a snapshot, is used). pkg
    // would read the same index, and fail the same way. (The page does
    // not check the index's signature; the guest's pkg does.)
    throw new IndexUnreadable(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
  }
  if (sealed !== undefined) {
    // The sealed releases pin the set as pkg's installed list would: a
    // newer build published since leaves them installable, and the guest's
    // pkg, which never replaces an installed package, would keep them too.
    // Where both name a package (the image's python), the sealed release
    // pins it; the key compared below names the image too.
    try {
      const pinned = resolveSet(catalog, set, [
        ...installed ?? [],
        ...keyReleases(catalog, set, sealed),
      ]);
      if (layerKey(image, pinned) === sealed) return sealed;
    } catch (error) {
      if (!(error instanceof SetNotOffered)) throw error;
    }
  }
  let releases: ReturnType<typeof resolveSet>;
  try {
    releases = resolveSet(catalog, set, installed);
  } catch (error) {
    // The repository answered: a set it does not offer (yanked, removed,
    // incomplete) is no layer's either.
    if (error instanceof SetNotOffered) return undefined;
    throw error;
  }
  return layerKey(image, releases);
}

/** A snapshot's `pythonSet` as the live index would make it now -- the one
 * mapping the page (`?snapshot=1`) and scripts/release-snapshot.ts share:
 * null when the site installs no Python; NO_COMPLETE_SET when the index
 * answered without the set (no snapshot matches that); undefined when the
 * index cannot be had, downloaded in time and parsed (the snapshot is then
 * used, as a stored layer is offline). A crash while resolving the set is
 * thrown, never taken for one of these. */
export async function livePythonSet(
  request: PythonSetQuestion | undefined,
  timeoutMs = LIVE_INDEX_TIMEOUT_MS,
  load?: (signal: AbortSignal) => Promise<Catalog>,
  /** The snapshot's own `pythonSet`: answered as it is while the index
   * still offers its releases ({@link liveLayerKey}). Without it, the
   * newest set (a train's capture). */
  sealed?: string | null,
): Promise<string | null | undefined> {
  if (request?.image === undefined) return null;
  try {
    return await liveLayerKey(
      request.image,
      request.set,
      timeoutMs,
      load,
      request.installed,
      sealed ?? undefined,
    ) ?? NO_COMPLETE_SET;
  } catch (error) {
    if (error instanceof IndexUnreadable) {
      console.info("the live package index could not be had:", error);
      return undefined;
    }
    throw error;
  }
}

/** One boot's two questions to the live index about `request`'s Python
 * set -- a snapshot's (`pythonSet`), then the install's stored layer
 * (`layerKey`) -- answered from one read of it, kept for that boot, a
 * failed read included (no second 20 s wait). The install's answer, or
 * `finish` when the boot is over (a restore, a capture, a tablet: no
 * install's question), ends the boot's read: a later question (a retry on
 * the same sandbox) reads again. Made anew for each boot. The two questions come one after the
 * other: the first one's time bound bounds the shared read. */
export function liveAnswers(
  request: PythonSetQuestion | undefined,
  load: (signal: AbortSignal) => Promise<Catalog> = defaultCatalogLoad,
): {
  pythonSet: (sealed?: string | null) => Promise<string | null | undefined>;
  layerKey: (stored?: string) => Promise<string | undefined>;
  /** The boot is over: drop its read; a later question reads again. */
  finish: () => void;
} {
  let read: Promise<Catalog> | undefined;
  let finished = false;
  const once = (signal: AbortSignal) =>
    finished ? load(signal) : read ??= load(signal);
  const finish = () => {
    finished = true;
    read = undefined;
  };
  return {
    pythonSet: (sealed) => livePythonSet(request, undefined, once, sealed),
    layerKey: async (stored) => {
      if (request?.image === undefined) return undefined;
      try {
        return await liveLayerKey(
          request.image,
          request.set,
          undefined,
          once,
          request.installed,
          stored,
        );
      } finally {
        finish();
      }
    },
    finish,
  };
}

/** What {@link livePythonSet} says for an index without a complete set. */
export const NO_COMPLETE_SET = "(no complete set)";
