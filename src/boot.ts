import { sha256Hex, type StoredSnapshot } from "./snapshot_store.ts";
import {
  defaultHostState,
  KERNEL_PID,
  KernelHostInterface,
  METHOD,
  pumpPtyMaster,
  s,
  type SandboxSealImage,
} from "@yurt/kernel-host-interface-js";
import {
  INSTALLED_LIST_PATH,
  parseInstalledList,
  type SandboxFiles,
} from "./installed_list.ts";
import { linuxRemark, terminalGreeting } from "./linux_remark.ts";
import type { Platform } from "./device.ts";
import { baseToolsHeld } from "./image_tools.ts";
import {
  DESKTOP_KERNEL_MEMORY_BYTES,
  desktopProbeOptions,
  GUEST_MEMORY_RESERVATION_BYTES,
  type GuestMemoryPlan,
  KERNEL_MEMORY_RESERVATION_BYTES,
  kernelMemoryForRestore,
  planGuestMemory,
  PROBE_LIMIT_BYTES,
  probeAvailableBytes,
} from "./guest_memory_reservation.ts";
import {
  changedFromNow,
  type LayerEntry,
  setPidCredentials,
  stageLayer,
  stageYurtimg,
  vfsReaddir,
  vfsReadFile,
  vfsReadlink,
  vfsReadWhole,
  vfsStat,
  vfsUnlink,
  writeRamfsFile,
  writeRamfsTree,
} from "./stage.ts";
import {
  createSessionController,
  type PtyTransport,
  type SessionController,
} from "./session_controller.ts";
import {
  type ArtifactProgress,
  fetchPinnedArtifact,
} from "./artifact_fetch.ts";
import { partsFetch } from "./image_parts.ts";
import type { ChunkedLowerBoot } from "./image_chunks.ts";
import { captureLayer } from "./python_layer.ts";
import { watchGuestMemoryRefusals } from "./memory_refused.ts";
import {
  browserTrustedRepos,
  IMAGE_TRUSTED_REPOS_PATH,
  ownTrustedRepos,
  PKG_RELAY_URL,
  relayTrustedRepos,
  TRUSTED_REPOS_PATH,
  trustsRelay,
} from "./packages.ts";
import {
  type PkgRelay,
  type RelayOptions,
  startPkgRelay,
} from "./pkg_relay.ts";
import {
  type CdpBridge,
  type CdpBridgeHandlers,
  startCdpBridge,
} from "./cdp_bridge.ts";
import { parsePins, type Pins } from "./pins.ts";
import { RESOLV_CONF, type TabNetwork } from "./network.ts";
import {
  checkPythonSet,
  decodeSandboxSnapshot,
  fetchVerifiedSnapshot,
  type LoadedSeal,
  pinnedPartDigests,
  pinnedSnapshot,
  type SnapshotKind,
  SnapshotMismatch,
} from "./sandbox_snapshot.ts";
import { uploadedSnapshot } from "./snapshot_source.ts";
import {
  type PageSeal,
  type ProposedRootStoreApi,
  rootStoreOf,
  sealWithStore,
  type StoreIdentity,
  type StoreRestoreTarget,
} from "./root_store.ts";
import { type SavedTerminals, SCREEN_MAX } from "./sandbox_live.ts";
import { FIRST_TERMINAL } from "./terminals.ts";
import { KILL_GRACE_MS, type Spawner, type WaitStatus } from "./executions.ts";
import {
  decodeWaitRecord,
  WAIT_RECORD_LEN,
  waitRequest,
} from "./wait_record.ts";

/** Linux errnos the host's reap tells apart. */
const ECHILD = 10;
const EAGAIN = 11;

export type PlaygroundTerm = {
  cols: number;
  rows: number;
  write: (data: string | Uint8Array) => void;
  onData: (handler: (data: string) => void) => void;
  onResize: (
    handler: (size: { rows: number; cols: number }) => void,
  ) => void;
};

/** A shell on one of the page's terminals: what names it in the page
 * (src/terminals.ts), its process and its pty in the kernel. */
export type OpenTerminal = { id: number; pid: number; pty: number };

export type PlaygroundEnv = {
  isolated: boolean;
  /** The sandbox an agent run sealed (src/agent_pane.ts), to resume instead
   * of anything else when it was sealed under this very kernel. */
  savedSession?: () => Promise<StoredSnapshot | undefined>;
  /** A saved session that would not resume: it is not tried again. */
  dropSavedSession?: () => Promise<void>;
  /** A sandbox the page saved or the user loaded (Save / Load sandbox,
   * src/sandbox_file.ts), checked already: restored instead of anything
   * else, and a restore that fails fails the boot rather than booting
   * anything in its place. */
  sealImage?: () => LoadedSeal | undefined;
  /** The page's terminal for one that a restored machine had open beside the
   * first; `closed` is told when it ends. */
  restoredTerminal?: (
    id: number,
    active: boolean,
  ) => { term: PlaygroundTerm; closed: () => void };
  /** Fail rather than boot the image when the snapshot cannot be restored. */
  snapshotRequired?: boolean;
  /** What the page runs as (src/device.ts): a phone's kernel takes the
   * small cap's maximum, a desktop's the larger one
   * ({@link plannedPlaygroundHostState}). */
  platform?: Platform;
  /** Give the kernel at least the host's default 1 GiB even under a
   * small cap (src/device.ts fullKernelMemory): every page but a phone's
   * home page on `?memory=512m`. */
  fullKernelMemory?: boolean;
  /** The kernel's sha256, once loaded: a later seal records it. */
  kernelSha256?: (sha256: string) => void;
  fetchBytes: (path: string) => Promise<Uint8Array>;
  /** The image to boot ({@link browserImagePath}); the full image when
   * unset. */
  imagePath?: string;
  /** Boot the image as a chunked lower of `/` (src/image_chunks.ts)
   * instead of unpacking it into the kernel: `?snapshot=0` on a site that
   * pins a chunk index. Unset, the image is fetched whole and staged. */
  imageLower?: () => Promise<ChunkedLowerBoot>;
  /** A sealed sandbox to restore instead of booting `imagePath`
   * (src/sandbox_snapshot.ts). */
  snapshotPath?: string;
  /** `?snapshot=<id>`: restore that uploaded snapshot
   * (src/snapshot_source.ts) instead of the pinned one. */
  snapshotId?: string;
  /** Which pinned snapshot a restore takes (the device's,
   * src/snapshot_pin.ts SNAPSHOT_KINDS); the desktop's when absent. */
  snapshotKind?: SnapshotKind;
  /** Where a restore keeps the snapshot's checked parts between visits
   * (the browser's Cache API); none, every visit downloads them. */
  snapshotCache?: CacheStorage;
  /** Told what this Linux holds once the shell is about to start
   * (src/linux_remark.ts), whether booted or restored. */
  linuxRemark?: (remark: string) => void;
  /** The Python set the live index offers now, as a layer key
   * (src/python_layer.ts): null when the site installs none, undefined
   * when the index cannot be asked. Asked with the snapshot's own set
   * (`sealed`), it answers that set as long as the index still offers its
   * exact releases, so a newer build published since does not refuse the
   * snapshot. A snapshot of another set is not restored. */
  livePythonSet?: (
    sealed: string | null,
  ) => Promise<string | null | undefined>;
  show: (text: string) => void;
  term: PlaygroundTerm;
  /** The browser refused a new process its memory; only a reload helps. */
  memoryRefused?: () => void;
  /** Serve the guest's `pkg` from the page (src/pkg_relay.ts): the
   * terminal sandbox's, not a short-lived one's. */
  pkgRelay?: RelayOptions;
  /** Serve a DevTools endpoint at the guest's 127.0.0.1:9222
   * (src/cdp_bridge.ts) whose messages go to `handlers`; `started` gets the
   * bridge to answer through. */
  cdpBridge?: {
    handlers: CdpBridgeHandlers;
    started: (bridge: CdpBridge) => void;
  };
  /** The tab's network through the relay (src/network.ts): its TCP
   * backend goes into the kernel, and its DNS serves the guest. */
  network?: TabNetwork;
};

export type PlaygroundSession = {
  stop: () => void;
  /** Stop, and free the kernel with every guest in it: for a session that
   * is done for good (a short-lived one, say), not one a page shows. */
  dispose?: () => void;
  /** The guest's `pkg` reaches the repository through the page's relay
   * (src/pkg_relay.ts): an install by name can run it as the terminal
   * would. */
  pkgRelay?: boolean;
  controller: SessionController;
  terminal: PtyTransport;
  /** Run a shell line as a process of the page's own (`sh -c`), as the
   * login user in the login home, with no terminal: what the Jupyter
   * kernel is started as, so it is no job of the user's shell. Absent on
   * the desktop app's page, which has only the terminal. */
  spawn?: (line: string) => Promise<void | { exited: Promise<unknown> }>;
  /** A guest file's bytes as the login shell would read them, or
   * `undefined` when there is no such file (the Jupyter connection file,
   * looked for without typing into the user's shell). */
  readFile?: (path: string) => Promise<Uint8Array | undefined>;
  /** Guest files read straight from the in-tab kernel's VFS (no process,
   * no credentials): what pkg has installed (src/installed_list.ts). */
  files?: SandboxFiles;
  /** Read pkg's list again after an install: /etc/motd and the page's
   * "This Linux" line follow what the sandbox now holds
   * (src/linux_remark.ts). */
  refreshRemark?: () => void;
  /** The same, handing the process back: what a driver's `exec` runs
   * (src/executions.ts). */
  process?: Spawner;
  /** Write guest files from the host, root's (0644, in root's
   * directories), creating their directories: what a package install
   * stages (src/packages.ts) before `sudo pkg` reads it. */
  writeFiles?: (files: { path: string; bytes: Uint8Array }[]) => void;
  /** The guest's filesystem as layers (src/python_layer.ts): what changed
   * since the last drain, those paths read out as a layer, and a layer
   * written in. All as the kernel, with no guest process. */
  layer?: {
    drainChanged(): string[];
    capture(touched: string[]): LayerEntry[];
    apply(entries: LayerEntry[]): void;
  };
  /** Kill the shell, wait for every guest process to be gone, and seal the
   * sandbox: what `?snapshot=capture` ships (src/sandbox_snapshot.ts). The
   * session is over afterwards. */
  seal?: () => Promise<PageSeal>;
  /** Seal the sandbox with its programs and terminals. It runs on, also when
   * this throws because one of them cannot be sealed. */
  save?: () => Promise<LoadedSeal>;
  /** The shells on the page's terminals: the first one is the boot's, and
   * more can run beside it. Absent on the desktop app's page. */
  terminals?: {
    /** The open ones in the order they were opened, and the one shown. */
    list(): { open: OpenTerminal[]; active: number };
    /** Start a login shell on `term`; `closed` is told once it has ended,
     * whichever way. */
    open(id: number, term: PlaygroundTerm, closed: () => void): Promise<void>;
    /** Hang up on one: its shell and what runs in front of it end. */
    close(id: number): void;
    show(id: number): void;
  };
  /** Deliver a signal to a process this page started. */
  signal?: (pid: number, signal: number) => Promise<void>;
  dialSandboxPort: (
    port: number,
  ) => ReturnType<KernelHostInterface["dialSandboxPort"]>;
  onOutput: (handler: (bytes: Uint8Array) => void) => () => void;
  /** Keep the shell's output off the screen until `show(tail)`: what the
   * page types into the user's shell on its own behalf (the Jupyter
   * launch) is not for the user to read. `tail` is written as the display
   * resumes. */
  hushOutput: () => { show(tail: Uint8Array): void };
};

/** The shell's output goes to the screen and to whoever asked to see it
 * (the Jupyter launch reads its connection file from here). */
export function outputFanout(term: PlaygroundTerm) {
  const handlers = new Set<(bytes: Uint8Array) => void>();
  let hushed = false;
  return {
    push(bytes: Uint8Array) {
      if (!hushed) term.write(bytes);
      for (const handler of handlers) handler(bytes);
    },
    onOutput(handler: (bytes: Uint8Array) => void) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    hushOutput() {
      hushed = true;
      return {
        show(tail: Uint8Array) {
          hushed = false;
          term.write(tail);
        },
      };
    },
  };
}

// The login setup and what a boot stages beside the image are part of a
// sandbox snapshot: a change to them is a new BOOT_SETUP
// (src/sandbox_snapshot.ts).
const LOGIN_USER = "user";
const LOGIN_UID = 1000;
const LOGIN_GID = 1000;
const LOGIN_HOME = "/home/user";
/** No such process: a `SYS_KILLPG` to a group with no live member. */
const ESRCH = 3;
const SIGKILL = 9;
const MIB = 1024 * 1024;

export const DEFAULT_ENV: Record<string, string> = {
  HOME: LOGIN_HOME,
  // Docker's default, in its order (yurt-ports#505), then the user's own
  // programs (`pip install --user` puts its scripts
  // in ~/.local/bin), as the image's /etc/profile has it, which only
  // the terminal's shell reads (TERMINAL_ENV).
  PATH:
    `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${LOGIN_HOME}/.local/bin`,
  PYTHONHOME: "/usr/local",
  PWD: LOGIN_HOME,
  USER: LOGIN_USER,
  LOGNAME: LOGIN_USER,
  TERM: "xterm-256color",
  // A UTF-8 locale, as Alpine's /etc/profile.d/locale.sh sets. Nothing in the
  // image does (the page runs /bin/sh directly, not as a login shell), and
  // terminal programs check for one: btop refuses to start without it.
  LANG: "C.UTF-8",
};

/** What the terminal's shell also gets: an interactive `sh` reads the file
 * ENV names, and the image's profile says which package has a command that
 * is not there (yurt-ports#550). Not for the page's other commands: to a
 * program ENV often means "development or production". */
export const TERMINAL_ENV: Record<string, string> = {
  ...DEFAULT_ENV,
  ENV: "/etc/profile",
};

let pinsPromise: Promise<Pins> | undefined;

async function browserPins(): Promise<Pins> {
  pinsPromise ??= fetch("./pins.json").then(async (response) => {
    if (!response.ok) {
      throw new Error(`fetch ./pins.json failed: ${response.status}`);
    }
    return parsePins(await response.json());
  });
  try {
    return await pinsPromise;
  } catch (error) {
    pinsPromise = undefined;
    throw error;
  }
}

/** The full image: what the desktop app and the CLI run, and where the
 * suspend/resume kernel stages its standard library from. */
export const FULL_IMAGE_PATH = "./playground.yurtimg";
/** The slim image (`browserImage` in the pins): no Python, no Node. */
export const SLIM_IMAGE_PATH = "./playground-slim.yurtimg";

/** The image the browser boots: the slim one when the train pins one,
 * else the full one. */
export async function browserImagePath(): Promise<string> {
  return (await browserPins()).browserImage === undefined
    ? FULL_IMAGE_PATH
    : SLIM_IMAGE_PATH;
}

/** The pins the page was built with (`./pins.json`). */
export function playgroundPins(): Promise<Pins> {
  return browserPins();
}

export async function fetchPlaygroundBytes(
  path: string,
  onProgress?: (progress: ArtifactProgress) => void,
): Promise<Uint8Array> {
  const pins = await browserPins();
  const isKernel = path.includes("yurt_kernel.wasm");
  const isSlim = path.includes("playground-slim.yurtimg");
  if (isSlim && pins.browserImage === undefined) {
    throw new Error("pins.json names no slim image (browserImage)");
  }
  const pin = isKernel
    ? pins.kernelWasm
    : isSlim
    ? pins.browserImage!
    : pins.image;
  const cacheStorage = typeof caches === "undefined" ? undefined : caches;
  return await fetchPinnedArtifact(pin, {
    url: path,
    cacheName: "yurt-playground-artifacts-v1",
    cacheStorage,
    // The image is published in parts (Cloudflare Pages' 25 MiB file cap).
    fetch: isKernel ? undefined : partsFetch(),
    onProgress,
  });
}

/** Up to `cap` bytes of a guest file, read through the kernel host
 * interface as the kernel: the same open/read/close the worker host uses
 * for guest modules. No guest process is involved, so what a command wrote
 * is read back exactly. Never as the login shell: a call in its name drops
 * the kernel's record of what the shell waits for, and every seal is then
 * refused until a key is typed. */
function readGuestFile(
  mk: KernelHostInterface,
  path: string,
  cap: number,
): Uint8Array {
  const pathBytes = new TextEncoder().encode(path);
  const open = new Uint8Array(12 + pathBytes.length);
  const view = new DataView(open.buffer);
  view.setUint32(0, 0, true); // O_RDONLY
  view.setUint32(4, 0, true);
  view.setUint32(8, pathBytes.length, true);
  open.set(pathBytes, 12);
  const opened = mk.kernelSyscall(METHOD.KERNEL_FS_OPEN, KERNEL_PID, open, 0);
  const fd = Number(opened.rc);
  if (fd < 0) return new Uint8Array();
  const fdRequest = new Uint8Array(4);
  new DataView(fdRequest.buffer).setUint32(0, fd, true);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const chunkCap = Math.max(512, Math.min(cap, mk.scratchLen - 16));
  try {
    while (total < cap) {
      const read = mk.kernelSyscall(
        METHOD.KERNEL_FS_READ,
        KERNEL_PID,
        fdRequest,
        chunkCap,
      );
      const count = Number(read.rc);
      if (count <= 0) break;
      chunks.push(
        read.response.subarray(0, Math.min(count, cap - total)).slice(),
      );
      total += count;
    }
  } finally {
    mk.kernelSyscall(METHOD.KERNEL_FS_CLOSE, KERNEL_PID, fdRequest, 0);
  }
  const out = new Uint8Array(Math.min(total, cap));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** The desktop per-process reservation on JavaScriptCore; a smaller one
 *  is picked where the tab cannot fit it (src/guest_memory_reservation.ts). */
export { GUEST_MEMORY_RESERVATION_BYTES };

/**
 * Whether this engine is JavaScriptCore (Safari, and every iOS browser).
 * Chromium and Edge also say `AppleWebKit/`, always with a `Chrome/`
 * token; Firefox and Deno say neither. The same test as the kernel's
 * `workerTeardownWaitsOnCompiles`.
 */
export function isJavaScriptCore(
  userAgent: string | undefined = globalThis.navigator?.userAgent,
): boolean {
  if (userAgent === undefined) return false;
  return /AppleWebKit\//.test(userAgent) && !/Chrome\//.test(userAgent);
}

/**
 * The host state every in-browser kernel is built with. Only on
 * JavaScriptCore does it set a per-process reservation: V8 and SpiderMonkey
 * reserve address space lazily and have no per-tab cap that a few dozen
 * 1 GiB memories reach, so there each process keeps the whole sandbox
 * budget (a 1.1 GB `np.zeros((12000, 12000))` or a large clang TU still
 * fits), and the budget still caps them all together.
 */
export function playgroundHostState(
  userAgent: string | undefined = globalThis.navigator?.userAgent,
  reservationBytes: number = GUEST_MEMORY_RESERVATION_BYTES,
  kernelMemoryBytes?: number,
):
  & ReturnType<typeof defaultHostState>
  & {
    guestMemoryReservationBytes?: number;
    kernelMemoryMaximumBytes?: number;
  } {
  // Kernels older than yurtos-kernel#3115 do not read the reservation, and
  // those older than #4239 not the kernel memory's maximum: both are hints.
  // Only JavaScriptCore runs out of shared-memory reservations.
  if (!isJavaScriptCore(userAgent)) {
    return defaultHostState();
  }
  return {
    ...defaultHostState(),
    guestMemoryReservationBytes: reservationBytes,
    // Unset is the kernel host's default (1 GiB).
    ...(kernelMemoryBytes !== undefined &&
      kernelMemoryBytes !== KERNEL_MEMORY_RESERVATION_BYTES &&
      { kernelMemoryMaximumBytes: kernelMemoryBytes }),
  };
}

/**
 * The host state for a kernel this page is about to build: on
 * JavaScriptCore, with the per-process reservation sized from what the tab
 * can still reserve right now ({@link planGuestMemory}, #270), and on a
 * phone (`platform`, the page's) the small cap's kernel maximum; elsewhere
 * {@link playgroundHostState}, on a desktop with
 * {@link DESKTOP_KERNEL_MEMORY_BYTES} unless it `suspends`: the Suspend
 * notebook stores its seals in IndexedDB, which refuses a kernel memory over
 * about 1 GiB. `fullKernelMemory` (a phone
 * without `?memory=512m`): the phone plans as any other device, so its kernel keeps
 * the default maximum. A desktop page's probe does not wait for its
 * reservations to settle ({@link desktopProbeOptions}).
 */
export async function plannedPlaygroundHostState(
  userAgent: string | undefined = globalThis.navigator?.userAgent,
  plan: (phone: boolean, desktop: boolean) => Promise<GuestMemoryPlan> = (
    phone,
    desktop,
  ) =>
    planGuestMemory(
      () => probeAvailableBytes(undefined, desktopProbeOptions(desktop)),
      phone,
    ),
  platform?: Platform,
  fullKernelMemory = false,
  suspends = false,
): Promise<ReturnType<typeof playgroundHostState>> {
  if (!isJavaScriptCore(userAgent)) {
    return {
      ...playgroundHostState(userAgent),
      ...(platform === "desktop" && !suspends &&
        { kernelMemoryMaximumBytes: DESKTOP_KERNEL_MEMORY_BYTES }),
    };
  }
  // A phone plans as any other device does, unless on `?memory=512m`.
  const planned = await plan(
    platform === "phone" && !fullKernelMemory,
    platform === "desktop",
  );
  console.info(
    `[memory] ${planned.reservationBytes / (1024 * 1024)} MiB per process, ` +
      `${planned.kernelMemoryBytes / (1024 * 1024)} MiB for the kernel` +
      (planned.availableBytes === undefined
        ? " (no probe)"
        : `; ${planned.availableBytes >= PROBE_LIMIT_BYTES ? "at least " : ""}${
          Math.floor(planned.availableBytes / (1024 * 1024))
        } MiB ` +
          `free to reserve, room for ${planned.processes} processes`),
  );
  return playgroundHostState(
    userAgent,
    planned.reservationBytes,
    planned.kernelMemoryBytes,
  );
}

/** Load a kernel for an in-browser sandbox. Every page and worker goes
 *  through this or {@link restorePlaygroundKernel}, so on JavaScriptCore
 *  each one reserves what {@link plannedPlaygroundHostState} picks per
 *  guest process. `platform`: what the page runs as, when it says;
 *  `fullKernelMemory`: see {@link PlaygroundEnv}; `suspends`: see
 *  {@link plannedPlaygroundHostState}. */
export async function loadPlaygroundKernel(
  kernel: Uint8Array,
  platform?: Platform,
  fullKernelMemory = false,
  network?: TabNetwork,
  /** The image's lower (src/image_chunks.ts): `/` is an overlay of it. */
  lower?: ChunkedLowerBoot["hostState"],
  suspends = false,
): Promise<KernelHostInterface> {
  return KernelHostInterface.load(kernel, {
    ...await plannedPlaygroundHostState(
      undefined,
      undefined,
      platform,
      fullKernelMemory,
      suspends,
    ),
    ...network?.hostState(),
    // Fields of the JS host's that the page reaches only when the pinned
    // kernel has them (src/image_chunks.ts chunkedLowerApi).
    ...lower,
  });
}

/** Restore a sealed in-browser sandbox; see {@link loadPlaygroundKernel}.
 *  Takes `image`'s kernel memory: it is empty afterwards, restored or not,
 *  and another restore reads or downloads its image again. */
export async function restorePlaygroundKernel(
  kernel: Uint8Array,
  image: Parameters<typeof KernelHostInterface.restore>[1],
  /** On a kernel whose root is a YurtFS store: its API and the written
   * store to mount as the root. */
  store?: {
    api: ProposedRootStoreApi;
    target: StoreRestoreTarget;
    expect: StoreIdentity;
  },
  platform?: Platform,
  fullKernelMemory = false,
  network?: TabNetwork,
  suspends = false,
): Promise<Awaited<ReturnType<typeof KernelHostInterface.restore>>> {
  const state = restoreHostState(
    {
      ...await plannedPlaygroundHostState(
        undefined,
        undefined,
        platform,
        fullKernelMemory,
        suspends,
      ),
      // A restored sandbox's connections come back closed: the kernel
      // holds none of this backend's handles. The private networks come
      // back from the page's config, not from the image.
      ...network?.hostState(),
    },
    image.kernelMemory.byteLength,
  );
  try {
    return await (store === undefined
      ? KernelHostInterface.restore(kernel, image, state)
      : store.api.restore(kernel, image, store, state));
  } finally {
    // The kernel has its own copy. Safari kept this one (414 MiB) for
    // minutes after its last use, so it is freed here, not by the collector.
    (image.kernelMemory.buffer as ArrayBuffer).transfer(0);
  }
}

/** `state` for restoring `imageBytes` of sealed kernel memory: without its
 *  smaller kernel maximum when the image would not fit under it with room
 *  to grow ({@link kernelMemoryForRestore}). */
export function restoreHostState<
  T extends { kernelMemoryMaximumBytes?: number },
>(state: T, imageBytes: number): T {
  const kernelMemoryMaximumBytes = kernelMemoryForRestore(
    state.kernelMemoryMaximumBytes,
    imageBytes,
  );
  if (kernelMemoryMaximumBytes === state.kernelMemoryMaximumBytes) return state;
  if (kernelMemoryMaximumBytes !== undefined) {
    return { ...state, kernelMemoryMaximumBytes };
  }
  const { kernelMemoryMaximumBytes: _dropped, ...rest } = state;
  return rest as T;
}

export async function bootPlayground(
  env: PlaygroundEnv,
): Promise<PlaygroundSession> {
  if (env.isolated !== true) {
    env.show("need COOP/COEP");
    throw new Error("not crossOriginIsolated");
  }

  env.show("loading kernel");
  // The kernel downloads beside a snapshot's download, on a page that
  // restores one. Each path awaits it where it first needs it; the handler
  // only keeps a failure that comes before that from being reported as
  // unhandled.
  const loaded = env.fetchBytes("./yurt_kernel.wasm").then(async (kernel) => {
    const kernelSha256 = await sha256Hex(kernel);
    env.kernelSha256?.(kernelSha256);
    return { kernel, kernelSha256 };
  });
  loaded.catch(() => {});
  /** The rest of the boot on a loaded or restored kernel; a boot that
   * fails there leaves nothing running: its kernel goes (a page may boot
   * again, as a fresh sandbox after a stalled install). */
  /** `restored`: the kernel already holds the image (a restore, or a
   * boot over the image's chunks), so nothing is staged. */
  const start = async (
    mk: KernelHostInterface,
    restored: boolean,
    programs?: RestoredPrograms,
  ) => {
    const stopWatchingRefusals = watchGuestMemoryRefusals(
      mk,
      () => env.memoryRefused?.(),
    );
    try {
      return await startPlayground(
        env,
        mk,
        stopWatchingRefusals,
        restored,
        programs,
      );
    } catch (error) {
      stopWatchingRefusals();
      try {
        mk.dispose();
      } catch {
        // Already gone.
      }
      throw error;
    }
  };
  const fromSeal = await restoreSealImage(env, loaded);
  if (fromSeal !== undefined) {
    return await start(fromSeal.host, true, fromSeal.programs);
  }
  const saved = await env.savedSession?.().catch(() => undefined);
  if (saved !== undefined) {
    // A kernel that does not load fails the boot, not the saved session.
    const { kernel, kernelSha256 } = await loaded;
    try {
      if (saved.kernelSha256 !== kernelSha256) {
        throw new Error("sealed under another kernel");
      }
      env.show("resuming your session");
      const started = performance.now();
      const restored = await restorePlaygroundKernel(
        kernel,
        saved.image,
        undefined,
        env.platform,
        env.fullKernelMemory,
        env.network,
      );
      if (restored.processes.length !== 0) {
        restored.host.dispose();
        throw new Error("a saved session must hold no process");
      }
      console.log(
        `[session] resumed in ${Math.round(performance.now() - started)} ms`,
      );
      return await start(restored.host, true);
    } catch (error) {
      // It only saves the sandbox's files; a fresh start is still a start.
      console.warn(`[session] not resumed: ${error}`);
      await env.dropSavedSession?.();
    }
  }
  /** The image as a chunked lower of `/` (src/image_chunks.ts). */
  const bootOverChunks = async (
    kernel: Uint8Array,
    imageLower: () => Promise<ChunkedLowerBoot>,
  ) => {
    env.show("loading image index");
    const lower = await imageLower();
    env.show("compiling kernel");
    const mk = await loadPlaygroundKernel(
      kernel,
      env.platform,
      env.fullKernelMemory,
      env.network,
      lower.hostState,
    );
    overChunks.add(mk);
    // `start` disposes the kernel when the shell does not come up.
    const session = await start(mk, true);
    // Not sealable: its memory names the lower's host capability, which a
    // restore does not bring back yet. Save sandbox and the agent's suspend
    // see no seal and refuse before they touch the running sandbox.
    session.seal = undefined;
    const { fetches, fetchedBytes } = lower.lower.stats;
    console.log(
      `[image] / is the pinned chunk index: ${fetches} chunks, ` +
        `${fetchedBytes} bytes fetched to the shell`,
    );
    return session;
  };
  const bootImage = async () => {
    const { kernel } = await loaded;
    if (env.imageLower !== undefined) {
      try {
        return await bootOverChunks(kernel, env.imageLower);
      } catch (error) {
        // The chunks only save a download: the staged image still boots.
        console.warn(
          `[image] not booted over the image's chunks, staging it: ${error}`,
        );
      }
    }
    env.show("compiling kernel");
    return await start(
      await loadPlaygroundKernel(
        kernel,
        env.platform,
        env.fullKernelMemory,
        env.network,
      ),
      false,
    );
  };
  /** The snapshot at `path`, downloaded beside the kernel. A kernel that
   * did not load is the boot's failure, whatever else stopped the
   * restore. */
  const restoreFromSnapshot = (path: string) =>
    restoreSnapshot(
      env,
      loaded.then(({ kernel }) => kernel),
      path,
    ).catch(async (error) => {
      await loaded;
      throw error;
    });
  const snapshotPath = env.snapshotPath;
  if (snapshotPath === undefined) return await bootImage();
  if (env.snapshotRequired === true) {
    const restored = await restoreFromSnapshot(snapshotPath);
    return await start(restored.host, true);
  }
  // A restored kernel that then fails to start its shell falls back too.
  return (await snapshotOrBoot(
    async () => {
      const restored = await restoreFromSnapshot(snapshotPath);
      try {
        return await start(restored.host, true);
      } catch (error) {
        // The image boots instead: no store of this restore stays.
        await restored.discard();
        throw error;
      }
    },
    bootImage,
  )).kernel;
}

/** Whether `path` is a regular file (not a symlink to one); a stat that
 * fails counts as not one, for checks that only shape a message. */
function isFile(mk: KernelHostInterface, path: string): boolean {
  try {
    return vfsStat(mk, path)?.type === "file";
  } catch {
    return false;
  }
}

/** pkg's installed list in the sandbox; a list that cannot be read counts
 * as none installed. */
function releasesIn(
  mk: KernelHostInterface,
): ReturnType<typeof parseInstalledList> {
  try {
    return parseInstalledList(
      readGuestFile(mk, INSTALLED_LIST_PATH, 1024 * 1024),
    );
  } catch {
    return [];
  }
}

/** This Linux's remark (src/linux_remark.ts) from pkg's installed list
 * and the tools its image has outside pkg (src/image_tools.ts). */
function remarkOf(mk: KernelHostInterface): string {
  return linuxRemark(
    releasesIn(mk),
    baseToolsHeld((path) => isFile(mk, path)),
  );
}

/**
 * `?snapshot=1`'s kernel: the restored snapshot, or the image's boot when
 * the snapshot cannot be had -- none pinned, one of another build, a
 * download that fails or is not the pinned bytes, a file that does not
 * inflate, a restore that is refused. The snapshot only saves time; the
 * image boot is always there, so any of these is a console note, not the
 * boot's failure.
 */
export async function snapshotOrBoot<K>(
  restore: () => Promise<K>,
  boot: () => Promise<K>,
): Promise<{ kernel: K; restored: boolean }> {
  try {
    return { kernel: await restore(), restored: true };
  } catch (error) {
    console.warn(
      `[snapshot] ${
        error instanceof Error ? error.message : String(error)
      }; booting the image instead`,
    );
    return { kernel: await boot(), restored: false };
  }
}

type RestoredProcess = Awaited<
  ReturnType<typeof KernelHostInterface.restore>
>["processes"][number];

/** The programs of a restored machine: not running yet, and the terminals
 * their shells are on. */
type RestoredPrograms = {
  processes: RestoredProcess[];
  terminals?: SavedTerminals;
};

/** The one refusal of a seal that waiting does not end
 * (yurtos-kernel#2225), and what to do about it. */
const LOADED_LIBRARY = /dlopen'ed module/;
const LOADED_LIBRARY_WHY =
  "a program has loaded compiled packages, such as pandas or matplotlib, " +
  "and cannot be saved while it runs; restart Python, or end that program";

/** How long a save waits for a moment when the kernel can seal: a program
 * that is starting, or a call that must finish first. */
const SAVE_WAIT_MS = 5_000;

/** The kernel waited that long for a program to make a call; the others stood
 * still meanwhile. */
const SEAL_TIMED_OUT = /seal timed out/;
const BUSY_WHY =
  "a program did not pause, probably because it is busy computing; try again when it is done";

/** Close what the page itself had open in the saved machine's network: its
 * relay's and DNS server's sockets, which nothing serves in this one. Before
 * they are started again, on the same ports. */
function closePageSockets(mk: KernelHostInterface): void {
  for (let fd = 0; fd < 1024; fd++) {
    const request = new Uint8Array(4);
    new DataView(request.buffer).setUint32(0, fd, true);
    mk.kernelSyscall(METHOD.SYS_SOCKET_CLOSE, KERNEL_PID, request, 0);
  }
}

/** The kernel over Save's or Load's seal (`env.sealImage`), or undefined
 * when there is none. Apart from {@link bootPlayground} so that nothing
 * holds the image once the kernel has its copy, while the shell and
 * Jupyter start. */
async function restoreSealImage(
  env: PlaygroundEnv,
  loaded: Promise<{ kernel: Uint8Array }>,
): Promise<
  { host: KernelHostInterface; programs: RestoredPrograms } | undefined
> {
  const image = env.sealImage?.();
  if (image === undefined) return undefined;
  const { terminals } = image;
  const { kernel } = await loaded;
  env.show("restoring the machine");
  const started = performance.now();
  // The same host state as every other restore: the tab's platform and
  // memory plan, and the network's TCP backend (else a loaded sandbox
  // has no network until a reload).
  const restored = await restorePlaygroundKernel(
    kernel,
    image,
    undefined,
    env.platform,
    env.fullKernelMemory,
    env.network,
  );
  console.log(
    `[sandbox] restored in ${Math.round(performance.now() - started)} ms`,
  );
  return {
    host: restored.host,
    programs: { processes: restored.processes, terminals },
  };
}

/** A kernel over a sealed sandbox with no process in it: its filesystem is
 * all in the kernel's memory, or -- once the kernel's root is a YurtFS
 * store (`rootStore`) -- in the store the snapshot carries, restored into
 * a fresh one before the memory. Nothing is staged. */
export async function restoreSnapshot(
  env: PlaygroundEnv,
  /** The kernel, or its download: the snapshot downloads beside it, and
   * only the restore waits for it. */
  kernel: Uint8Array | Promise<Uint8Array>,
  path: string,
  rootStore: ProposedRootStoreApi | undefined = rootStoreOf(
    KernelHostInterface,
  ),
): Promise<{
  host: KernelHostInterface;
  /** Remove the store it restored into (none without a root store), for
   * a boot that falls back after it. */
  discard: () => Promise<void>;
}> {
  const started = performance.now();
  // A kernel that fails to download stops the snapshot's download too.
  const stop = new AbortController();
  let kernelFailed = false;
  Promise.resolve(kernel).catch((error) => {
    kernelFailed = true;
    stop.abort(error);
  });
  // Settles only when the boot stops: a wait on the live index ends there.
  const stopped = new Promise<never>((_, reject) =>
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason), {
      once: true,
    })
  );
  stopped.catch(() => {});
  env.show("loading snapshot");
  // A pin of another build is refused before anything is downloaded, a
  // file whose own header says so before the kernel's memory is allocated
  // (SnapshotMismatch both).
  const pins = await browserPins();
  // An uploaded snapshot's manifest takes the pin's checks, from its own
  // commit; only its manifest (a few hundred bytes) is read before them.
  const source = env.snapshotId === undefined
    ? {
      pin: pinnedSnapshot(pins, env.snapshotKind, rootStore !== undefined),
      path,
      fetch: undefined,
    }
    : await uploadedSnapshot(
      env.snapshotId,
      pins,
      undefined,
      rootStore !== undefined,
    );
  const pin = source.pin;
  // The Python the capture installed must still be offered by the live
  // index: its exact releases, unyanked (a newer build published since
  // does not refuse it; the guest's pkg keeps installed packages too).
  // Asked beside the download, not before it (liveLayerKey's own bound,
  // 20 s): a refusal stops the download, and the restore waits for the
  // answer.
  const checked = Promise.resolve(env.livePythonSet?.(pin.builtFrom.pythonSet))
    .then((live) => checkPythonSet(pin.builtFrom, live));
  checked.catch((error) => stop.abort(error));
  // The store goes into a fresh copy, and a refused restore removes it.
  // Its lower comes from the image, fetched beside the snapshot.
  const target = await rootStore?.freshStore();
  let lowerImage = target === undefined
    ? undefined
    : env.fetchBytes(env.imagePath ?? FULL_IMAGE_PATH);
  lowerImage?.catch(() => {});
  const store = target === undefined ? undefined : {
    target,
    expect: pin.store!,
    // Taken once: the image is not held while the memory is allocated.
    image: () => {
      const image = lowerImage!;
      lowerImage = undefined;
      return image;
    },
  };
  // Only this frame holds the decoded memory (~250-545 MiB), and only
  // until the restore copied it: a fallback boot must not run beside it.
  let downloaded = started;
  let fetched = started;
  let restoring = started;
  let memoryBytes = 0;
  let image: SandboxSealImage | undefined;
  let restored: Awaited<ReturnType<typeof restorePlaygroundKernel>>;
  // The download into the decoder: a failed restore waits for it to stop,
  // so no part it started is still at work once the restore has failed.
  let download: Promise<void> | undefined;
  try {
    image = await (async () => {
      const piped = new TransformStream<
        Uint8Array<ArrayBuffer>,
        Uint8Array<ArrayBuffer>
      >();
      download = (await fetchVerifiedSnapshot(
        source.path,
        pin,
        source.fetch,
        (loaded, total) => {
          if (loaded === total) downloaded = performance.now();
          env.show(
            `loading snapshot ${(loaded / MIB).toFixed(1)} of ${
              (total / MIB).toFixed(1)
            } MiB`,
          );
        },
        env.snapshotCache,
        pinnedPartDigests(pins),
      )).pipeTo(piped.writable, { signal: stop.signal });
      download.catch(() => {});
      return decodeSandboxSnapshot(
        piped.readable,
        pin.builtFrom,
        undefined,
        // The live index's verdict before the memory is allocated: a
        // refused snapshot never holds it, so a fallback boot never runs
        // beside it.
        async (memoryBytes) => {
          // A kernel that fails while the decoder waits here is the
          // boot's failure at once, not after the set's answer.
          await Promise.race([checked, stopped]);
          // The pin's own record of what a restore allocates: the
          // manifest's number must be it, not only its part's bytes.
          if (memoryBytes !== pin.memoryBytes) {
            throw new SnapshotMismatch(
              `the snapshot's manifest names memoryBytes ${memoryBytes}, not the pinned ${pin.memoryBytes}`,
            );
          }
        },
        store ?? false,
      );
    })().catch(async (error) => {
      // A refused set says so, rather than the aborted download's reason;
      // a kernel that failed does not wait for the set's answer.
      if (!kernelFailed) await checked;
      throw error;
    });
    await checked;
    fetched = performance.now();
    const kernelBytes = await kernel;
    restoring = performance.now();
    memoryBytes = image.kernelMemory.byteLength;
    env.show("restoring snapshot");
    restored = await restorePlaygroundKernel(
      kernelBytes,
      image,
      store === undefined ? undefined : {
        api: rootStore!,
        target: store.target,
        expect: store.expect.identity,
      },
      env.platform,
      env.fullKernelMemory,
      env.network,
    );
    if (restored.processes.length !== 0) {
      restored.host.dispose();
      throw new Error("a sandbox snapshot must hold no process");
    }
  } catch (error) {
    await download?.catch(() => {});
    await target?.discard();
    throw error;
  } finally {
    image = undefined;
  }
  console.log(
    `[snapshot] ${memoryBytes} bytes of kernel memory: ` +
      `fetched+inflated in ${Math.round(fetched - started)} ms ` +
      `(parts had at ${Math.round(downloaded - started)} ms), ` +
      `kernel in ${Math.round(restoring - fetched)} ms later, ` +
      `restored in ${Math.round(performance.now() - restoring)} ms`,
  );
  return {
    host: restored.host,
    discard: async () => await target?.discard(),
  };
}

/**
 * What a seal does before sealing, once the page starts nothing more of
 * its own: wait until no spawn is in flight, then kill every live guest
 * process -- the shell and its background jobs, a running exec, a
 * Packages install -- until a look finds none alive and none starting,
 * and `afterSettled` has resolved; all within `deadlineMs`. Then run
 * `cleanUp` (one process, removing every exec's /tmp files) within its
 * own `cleanUpMs`, and require its exit 0; then look again, within
 * `deadlineMs` once more. Past any bound it throws, and nothing is sealed.
 */
export async function prepareSeal(deps: {
  host: {
    listProcesses(): { pid: number; state: string }[];
    killProcess(pid: number, signal: number): unknown;
  };
  spawning: () => number;
  cleanUp: () => Promise<number | null>;
  /** Awaited once nothing runs, before the clean-up. */
  afterSettled?: () => Promise<unknown>;
  deadlineMs?: number;
  cleanUpMs?: number;
  pollMs?: number;
}): Promise<void> {
  const deadlineMs = deps.deadlineMs ?? 30_000;
  const pollMs = deps.pollMs ?? 250;
  /** `work`, or a throw of `what` once `ms` have passed. */
  const within = async <T>(ms: number, what: string, work: Promise<T>) => {
    let timer: number | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`cannot seal: ${what}`)),
            ms,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  let last = "nothing looked at yet";
  /** Past a bound: the looks stop too. */
  let gaveUp = false;
  const settle = async () => {
    while (!gaveUp) {
      const live = deps.host.listProcesses().filter((p) =>
        p.pid !== KERNEL_PID && p.state !== "exited"
      );
      const spawning = deps.spawning();
      if (live.length === 0 && spawning === 0) return;
      last = `processes still alive: ${
        live.map((p) => `${p.pid}:${p.state}`).join(",")
      }${spawning === 0 ? "" : ` (and ${spawning} starting)`}`;
      // A spawn in flight is a process this look may not have seen yet.
      if (spawning === 0) {
        for (const p of live) deps.host.killProcess(p.pid, SIGKILL);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  };
  // `last` is read when the bound passes, so the error says what was left.
  const settled = async () => {
    await settle();
    last = "every process is gone, but the login shell's exit was not seen";
    await deps.afterSettled?.();
  };
  const giveUp = (error: Error): never => {
    gaveUp = true;
    throw new Error(`${error.message}: ${last}`);
  };
  await within(deadlineMs, "the guest did not stop", settled()).catch(giveUp);
  const code = await within(
    deps.cleanUpMs ?? 10_000,
    "removing the exec files did not finish",
    deps.cleanUp(),
  );
  if (code !== 0) {
    throw new Error(`cannot seal: removing the exec files exited ${code}`);
  }
  await within(deadlineMs, "the guest did not stop", settle()).catch(giveUp);
}

/** Kernels whose `/` is the image's chunked lower (src/image_chunks.ts):
 * not sealed, as a restore of one cannot reach its lower again yet
 * (yurtos-kernel#5615). */
const overChunks = new WeakSet<KernelHostInterface>();
const OVER_CHUNKS_WHY =
  "cannot seal a sandbox booted over the image's chunks (?snapshot=0) yet";

/** A terminal the session is on: its shell, and the session's hold on it. */
type AttachedTerminal = OpenTerminal & {
  end(): void;
  /** The end of what it has shown. */
  screen(): Uint8Array;
  /** Stop reading its pty, and read on. */
  pause(): void;
  resume(): void;
};

/** The last `max` bytes pushed. */
export function lastBytes(max: number) {
  let kept = new Uint8Array();
  return {
    push(bytes: Uint8Array) {
      const both = new Uint8Array(kept.length + bytes.length);
      both.set(kept);
      both.set(bytes, kept.length);
      kept = both.slice(-max);
    },
    read: () => kept,
  };
}

/** `screen` without the questions a program asked its terminal (its cursor,
 * its kind, a mode, a colour): shown again, the terminal would answer them again, as typing. */
export function withoutQueries(screen: Uint8Array): Uint8Array {
  const queries =
    // deno-lint-ignore no-control-regex
    /\x1b(?:\[[?>=]?[\d;]*(?:[cn]|\$p)|\][\d;]*\?(?:\x07|\x1b\\))/g;
  return bytesOf(textOf(screen).replace(queries, ""));
}

/** Bytes as text of one character each, as btoa and atob take them. */
const textOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
const bytesOf = (text: string) =>
  Uint8Array.from(text, (char) => char.charCodeAt(0));

/** The rest of {@link bootPlayground}, on its loaded (or restored) kernel. */
async function startPlayground(
  env: PlaygroundEnv,
  mk: Awaited<ReturnType<typeof loadPlaygroundKernel>>,
  stopWatchingRefusals: () => void,
  restored: boolean,
  programs?: RestoredPrograms,
): Promise<PlaygroundSession> {
  // The page writes into the guest as the kernel's process: root, whichever
  // way this kernel got its image.
  setPidCredentials(mk, KERNEL_PID, 0, 0);
  if (programs !== undefined) closePageSockets(mk);
  let sh: Uint8Array | undefined;
  if (restored) {
    sh = readGuestFile(mk, "/bin/sh", 64 * 1024 * 1024);
    if (sh.byteLength === 0) sh = undefined;
  } else {
    env.show("loading image");
    const image = await env.fetchBytes(env.imagePath ?? FULL_IMAGE_PATH);
    env.show("unpacking image");
    const files = new Map<string, Uint8Array>();
    await stageYurtimg(mk, image, files);
    sh = files.get("/bin/sh");
  }
  if (sh === undefined) {
    throw new Error("playground image is missing /bin/sh");
  }
  // Before any guest process: the relay's port is free, and the first
  // `pkg` already finds the configuration pointing at it.
  const relayOptions = env.pkgRelay;
  const reached = relayOptions === undefined
    ? undefined
    : await choosePackageEntry(env.term, mk, relayOptions);
  const pkgRelay = relayOptions === undefined || reached === undefined
    ? undefined
    : startPkgRelay(mk, relayOptions);
  // The guest's DevTools endpoint (src/cdp_bridge.ts): a port taken for
  // nothing is no failure, so a refused one only says so.
  let cdp: CdpBridge | undefined;
  if (env.cdpBridge !== undefined) {
    try {
      cdp = startCdpBridge(mk, env.cdpBridge.handlers);
      env.cdpBridge.started(cdp);
    } catch (error) {
      console.warn(`[cdp bridge] not started: ${error}`);
    }
  }
  const stopNetwork = env.network?.attach(
    mk,
    () =>
      writeRamfsFile(
        mk,
        "/etc/resolv.conf",
        new TextEncoder().encode(RESOLV_CONF),
      ),
  );
  const relay: PkgRelay | undefined = pkgRelay === undefined &&
      cdp === undefined && stopNetwork === undefined
    ? undefined
    : {
      stop() {
        pkgRelay?.stop();
        cdp?.stop();
        stopNetwork?.();
      },
    };
  try {
    return await startShell(
      env,
      mk,
      stopWatchingRefusals,
      sh,
      relay,
      reached === true,
      programs,
    );
  } catch (error) {
    relay?.stop();
    throw error;
  }
}

/** A whole trust file, "" when there is none. Throws when it cannot be read
 * whole: what is missing could name the entry a second time. */
const readGuestText = (mk: KernelHostInterface, path: string) =>
  new TextDecoder().decode(vfsReadWhole(mk, path));

/** A trust file was cut short and stayed so: no sandbox starts on it, and
 * none is saved with it. */
class TrustFileCut extends Error {}

/** Writes a trust file whole. When it cannot be (a full disk), throws with
 * the file as it was, not cut short to some of its entries; when it cannot
 * be put back either, {@link TrustFileCut}. */
function writeGuestText(
  mk: KernelHostInterface,
  path: string,
  text: string,
): void {
  const write = (text: string) =>
    writeRamfsFile(mk, path, new TextEncoder().encode(text));
  const before = readGuestText(mk, path);
  try {
    write(text);
    if (readGuestText(mk, path) === text) return;
  } catch {
    // Said below, once what was written is gone.
  }
  let whole = false;
  try {
    write(before);
    whole = readGuestText(mk, path) === before;
  } catch {
    // Not put back.
  }
  if (!whole) {
    throw new TrustFileCut(`${path} was cut short and could not be put back`);
  }
  throw new Error(`cannot write ${path}`);
}

/** Point the image's `pkg` at the relay (src/pkg_relay.ts), at the entry
 * this page's packages belong to: the one its server names, else the page's
 * own repository's. Whether `pkg` now reaches the repository through it;
 * `undefined` when there is no entry to give it, or the files could not be
 * read or written, which the terminal says: the relay then stays off, and
 * the sandbox starts all the same. Throws only {@link TrustFileCut}, which
 * stops the boot. */
export async function choosePackageEntry(
  term: { write(text: string): void },
  mk: KernelHostInterface,
  options: RelayOptions,
): Promise<boolean | undefined> {
  let id: string | Error | undefined;
  try {
    id = await options.repoId?.();
  } catch (error) {
    id = error instanceof Error ? error : new Error(String(error));
  }
  try {
    if (id === undefined) return pointPkgAtRelay(mk);
    selectTrustedRepo(mk, id);
    return true;
  } catch (error) {
    if (error instanceof TrustFileCut) throw error;
    const why = error instanceof Error ? error.message : String(error);
    term.write(`No packages: ${why}.\r\n`);
    return undefined;
  }
}

/** On a server's page: leave `pkg` the one entry with this id, at the relay,
 * and keep the image's whole file beside it. The relay can fetch only that
 * repository, and `pkg update` fails when any entry cannot be reached. An
 * image without the entry, or with a file the page cannot read, gets none,
 * never another one. Throws why, as when the image's file cannot be kept:
 * then nothing is changed. */
function selectTrustedRepo(mk: KernelHostInterface, id: string | Error): void {
  let image = readGuestText(mk, IMAGE_TRUSTED_REPOS_PATH);
  if (image === "") {
    image = readGuestText(mk, TRUSTED_REPOS_PATH);
    try {
      image = ownTrustedRepos(image);
    } catch {
      // Kept as it is; the selection below says what is wrong with it.
    }
    writeGuestText(mk, IMAGE_TRUSTED_REPOS_PATH, image);
  }
  let selected = "";
  try {
    if (id instanceof Error) throw id;
    selected = browserTrustedRepos(image, PKG_RELAY_URL, { id }).toml;
  } finally {
    writeGuestText(mk, TRUSTED_REPOS_PATH, selected);
  }
}

/** On any other page: point the image's YurtOS/yurt-packages entry at the
 * relay, nothing else. A file already pointing there (a restored sandbox) is
 * left as it is; one a server's page cut to its own entry is whole again
 * first. */
function pointPkgAtRelay(mk: KernelHostInterface): boolean {
  const image = readGuestText(mk, IMAGE_TRUSTED_REPOS_PATH);
  const toml = image === "" ? readGuestText(mk, TRUSTED_REPOS_PATH) : image;
  const relayed = relayTrustedRepos(toml) ?? toml;
  if (relayed !== toml || image !== "") {
    writeGuestText(mk, TRUSTED_REPOS_PATH, relayed);
  }
  // Emptied, last: from here on the file `pkg` reads is the image's own again.
  if (image !== "") writeGuestText(mk, IMAGE_TRUSTED_REPOS_PATH, "");
  // Whether the image's pkg now reaches the repository through it.
  return trustsRelay(relayed);
}

/** The session on a staged or restored sandbox: its login shell on the
 * terminal, and what the page runs beside it. */
async function startShell(
  env: PlaygroundEnv,
  mk: Awaited<ReturnType<typeof loadPlaygroundKernel>>,
  stopWatchingRefusals: () => void,
  shell: Uint8Array,
  relay: PkgRelay | undefined,
  relayed: boolean,
  programs?: RestoredPrograms,
): Promise<PlaygroundSession> {
  /** The relay serves the image's pkg: it listens, and the configuration
   * points there. Not once a seal or dispose has stopped it. */
  let relayServes = relayed;
  /** Each exec's sweep of its files, waiting out its delay (below). */
  const sweepTimers = new Set<number>();
  /** A seal has begun: the page starts nothing more of its own -- an exec,
   * a process, a sweep -- but the seal's own clean-up. */
  let sealing = false;
  /** A dispose has freed the kernel: nothing more may start, and no sweep
   * may be armed for an exec that ends after it. */
  let disposed = false;
  /** Cancel every pending sweep: a seal and a dispose both end them (the
   * seal removes the files itself). */
  const clearSweeps = () => {
    for (const timer of sweepTimers) clearTimeout(timer);
    sweepTimers.clear();
  };
  /** Spawns that have begun and not yet returned: a seal waits for them,
   * so no process it has not seen can start under it. */
  let spawning = 0;
  /** A save is under way: what the page would start waits for its end. */
  let saving: Promise<void> | undefined;
  /** Per group leader the page SIGKILLed, the wait for the rest of its
   * group to die (`signal` below): the leader's reap waits for it. */
  const groupKills = new Map<number, Promise<void>>();

  /** `/bin/sh` with `argv`, as the login user in the login home, leading
   * its own process group unless `ownGroup` is false. */
  const spawnShell = async (
    argv: string[],
    { ownGroup = true, vars = DEFAULT_ENV } = {},
  ) => {
    while (saving !== undefined) await saving;
    if (disposed) throw new Error("the sandbox is disposed");
    spawning++;
    try {
      return await spawnShellNow(argv, ownGroup, vars);
    } finally {
      spawning--;
    }
  };
  const spawnShellNow = async (
    argv: string[],
    ownGroup: boolean,
    vars: Record<string, string>,
  ) => {
    const process = await mk.spawnUserProcessWithArgsAsync(
      shell,
      argv.map((arg) => s(arg)),
      { ...vars },
    );
    setPidCredentials(mk, process.pid, LOGIN_UID, LOGIN_GID);
    // Its own process group, which everything it starts inherits, so
    // `signal` below reaches a pipeline or a background job with it.
    // setpgid(0, 0) as the pid: target 0 is the caller, pgid 0 its pid.
    if (ownGroup) {
      const { rc } = mk.kernelSyscall(
        METHOD.SYS_SETPGID,
        process.pid,
        new Uint8Array(8),
        0,
      );
      if (Number(rc) !== 0) {
        throw new Error(`setpgid pid=${process.pid} failed: rc=${rc}`);
      }
    }
    const { rc: chdirRc } = mk.kernelSyscall(
      METHOD.KERNEL_FS_CHDIR,
      process.pid,
      s(LOGIN_HOME),
      0,
    );
    if (Number(chdirRc) !== 0) {
      throw new Error(`chdir ${LOGIN_HOME} failed: rc=${chdirRc}`);
    }
    return reapedAtExit(process);
  };
  const reapedAtExit = <P extends RestoredProcess>(process: P) => {
    // Reap it at its exit: the host is its parent, so nothing in the guest
    // waits for it, and until the host does it stays in the process table
    // as a zombie (yurt-playground#148, yurtos-kernel#2813). Its output is
    // in guest files, not in the per-pid buffers the reap drops. The reap
    // is where the wait status is: the kernel's record, read whole, since
    // `runStartAsync`'s number folds a signal death into 128+n and
    // `reapHostChild`'s cannot tell exit 9 from SIGKILL (#204). Best
    // effort, as the kernel runner's `reapRootBestEffort`: a failed wait
    // leaves `runStartAsync`'s number, and must not replace it.
    let status: WaitStatus | undefined;
    const reap = () => {
      const { rc, response } = mk.kernelSyscall(
        METHOD.SYS_WAIT,
        KERNEL_PID,
        waitRequest(process.pid),
        WAIT_RECORD_LEN,
      );
      const n = Number(rc);
      // Not an exited child of the host: nothing to reap, and no status.
      if (n === -ECHILD || n === -EAGAIN) return;
      if (n !== WAIT_RECORD_LEN) throw new Error(`SYS_WAIT rc=${rc}`);
      status = decodeWaitRecord(response);
    };
    const start = process.runStartAsync.bind(process);
    process.runStartAsync = () =>
      start().finally(async () => {
        // A killed pipeline's members die after their leader, and each
        // is an orphan the kernel releases only when the host reaps a
        // root (yurtos-kernel#3002) -- one already dead when this reap
        // runs, or the next reap of any other command's, which may be
        // the one that lists it. Reaped once the group is dead, the
        // leader takes its members with it (yurt-sandbox#357).
        await groupKills.get(process.pid);
        groupKills.delete(process.pid);
        try {
          reap();
        } catch (error) {
          console.warn(
            `reap host-parented pid ${process.pid} failed: ${error}`,
          );
        }
      });
    return Object.assign(process, {
      /** Its wait status, once `runStartAsync` has settled and reaped it. */
      waitStatus: (): WaitStatus | undefined => status,
    });
  };
  /** The exit of a process `spawnShell` started: its wait status when the
   * reap took one (a signal death is then a signal, not a folded 128+n),
   * else `runStartAsync`'s number. A function of its own so the caller's
   * closures do not hold the process: one an exec hands the registry, or
   * its files' sweep 5 s later, would keep the process and its guest
   * memory reachable after its exit, and a browser fits only about 110 of
   * those (yurtos-kernel#5417). */
  const exitOf = (
    process: Awaited<ReturnType<typeof spawnShell>>,
  ): Promise<WaitStatus | number> =>
    process.runStartAsync().then((rc) => process.waitStatus() ?? rc);
  // What this Linux holds, from pkg's own list: said to the page and kept in
  // /etc/motd, again after each install (refreshRemark).
  let lastRemark: string | undefined;
  const sayRemark = () => {
    const remark = remarkOf(mk);
    if (remark === lastRemark) return remark;
    lastRemark = remark;
    writeRamfsFile(mk, "/etc/motd", new TextEncoder().encode(`${remark}\n`));
    env.linuxRemark?.(remark);
    return remark;
  };
  sayRemark();
  // Its shell runs already, and was greeted when it started.
  const firstShell = programs?.terminals?.open.find(({ id }) =>
    id === FIRST_TERMINAL
  );
  if (firstShell === undefined) {
    env.term.write(
      `\x1b[2m${
        terminalGreeting(releasesIn(mk), relayServes, {
          mainRs: isFile(mk, `${LOGIN_HOME}/main.rs`),
        })
      }\x1b[0m\r\n`,
    );
  }
  env.show("starting ash");
  /** The open terminals, in the order of their tabs, and the one shown. */
  const terminals = new Map<number, AttachedTerminal>();
  let activeTerminal = FIRST_TERMINAL;
  const listTerminals = () => ({
    open: [...terminals.values()].map(({ id, pid, pty }) => ({ id, pid, pty })),
    // Shown before its shell has started, or after that has gone.
    active: terminals.has(activeTerminal) ? activeTerminal : FIRST_TERMINAL,
  });
  /** The exits of their shells not seen yet: a seal waits for them. */
  const shellExits = new Set<Promise<void>>();
  const encoder = new TextEncoder();

  /** Put `term` on a shell that runs already, on its pty, until `exited`
   * settles or `end` hangs up; `closed` is told then. `shown` is what the
   * terminal showed before. */
  const attachTerminal = (
    { id, pid, pty }: OpenTerminal,
    term: PlaygroundTerm,
    exited: Promise<unknown>,
    closed: () => void = () => {},
    shown?: Uint8Array,
  ) => {
    mk.ptySetWinsize(pty, term.rows, term.cols);
    const output = outputFanout(term);
    const screen = lastBytes(SCREEN_MAX);
    const show = (bytes: Uint8Array) => {
      screen.push(bytes);
      output.push(bytes);
    };
    if (shown !== undefined) show(shown);
    let stopPump = pumpPtyMaster(mk, pty, show);
    const terminal: PtyTransport = {
      write(bytes) {
        mk.ptyMasterWrite(pty, bytes);
        return Promise.resolve();
      },
      close() {
        mk.ptyMasterClose(pty);
      },
    };
    const controller = createSessionController({ pty: terminal });
    let ended = false;
    term.onData((data) => {
      // Keys after the shell has gone have nowhere to go; the pty is closed
      // and a write to it is an error, not a keystroke.
      if (ended || controller.state !== "ready") return;
      void controller.current.pty.write(encoder.encode(data));
    });
    term.onResize(({ rows, cols }) => {
      // A stopped session's kernel may be freed: a fresh sandbox after a
      // stalled install shares the page's terminal with it.
      if (!ended) mk.ptySetWinsize(pty, rows, cols);
    });
    const end = () => {
      if (ended) return;
      ended = true;
      stopPump();
      try {
        controller.current.pty.close();
      } catch {
        // guest may already have hung up
      }
      terminals.delete(id);
      closed();
    };
    terminals.set(id, {
      id,
      pid,
      pty,
      end,
      screen: screen.read,
      pause: () => stopPump(),
      resume() {
        if (!ended) stopPump = pumpPtyMaster(mk, pty, show);
      },
    });
    const seen: Promise<void> = exited.then(() => {}, () => {}).then(() => {
      shellExits.delete(seen);
      end();
    });
    shellExits.add(seen);
    return { output, terminal, controller };
  };

  /** A new login shell on `term`. */
  const openTerminal = async (
    id: number,
    term: PlaygroundTerm,
    closed?: () => void,
  ) => {
    // Not a group leader: attaching the terminal makes the login shell a
    // session leader, which the kernel refuses a group leader (EPERM).
    const process = await spawnShell(["/bin/sh"], {
      ownGroup: false,
      vars: TERMINAL_ENV,
    });
    const { pid } = process;
    const pty = mk.attachHostPty(pid);
    const exited = process.runStartAsync();
    return {
      ...attachTerminal({ id, pid, pty }, term, exited, closed),
      exited,
    };
  };

  /** Runs what a restored machine was running, each shell on its terminal
   * again with what that showed; the exit of each by its pid. */
  const runRestored = ({ processes, terminals: saved }: RestoredPrograms) => {
    const exits = new Map(
      processes.map((process) => {
        const exited = reapedAtExit(process).runStartAsync();
        exited.catch(() => {});
        return [process.pid, exited] as const;
      }),
    );
    const attached = new Map(
      saved?.open.map(({ id, pid, pty, screen }) => {
        const { term, closed } = id === FIRST_TERMINAL
          ? { term: env.term, closed: undefined }
          : env.restoredTerminal!(id, id === saved.active);
        const exited = exits.get(pid)!;
        const shown = withoutQueries(bytesOf(atob(screen ?? "")));
        return [id, {
          ...attachTerminal({ id, pid, pty }, term, exited, closed, shown),
          exited,
        }] as const;
      }),
    );
    activeTerminal = saved?.active ?? FIRST_TERMINAL;
    return attached;
  };

  let stopped = false;
  const restoredShells = programs && runRestored(programs);
  const first = restoredShells?.get(FIRST_TERMINAL) ??
    await openTerminal(FIRST_TERMINAL, env.term);
  first.exited.then(() => {
    // `exit` at the prompt: the shell is done, the sandbox is still there
    // (the notebook's kernel keeps answering). Say so where the prompt
    // was, and in the status, instead of failing the next keystroke.
    // A seal kills it on purpose; the capture says what happens next.
    if (!stopped && !sealing) {
      env.term.write(
        "\r\n[the shell exited; reload the page for a new one]\r\n",
      );
      env.show("shell exited");
    }
  }, (error) => {
    if (!stopped && !sealing) {
      env.show(error instanceof Error ? error.message : String(error));
    }
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    // A stopped session's kernel must not raise the banner for whatever
    // session the page runs next.
    stopWatchingRefusals();
    for (const terminal of [...terminals.values()]) terminal.end();
  };

  env.show("");
  return {
    stop,
    get pkgRelay() {
      return relayServes;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearSweeps();
      relayServes = false;
      try {
        stop();
        relay?.stop();
      } finally {
        mk.dispose();
      }
    },
    controller: first.controller,
    terminal: first.terminal,
    terminals: {
      list: listTerminals,
      async open(id, term, closed) {
        if (sealing) throw new Error("the machine is being saved");
        await openTerminal(id, term, closed);
      },
      close(id) {
        if (id !== FIRST_TERMINAL) terminals.get(id)?.end();
      },
      show(id) {
        activeTerminal = id;
      },
    },
    async spawn(line) {
      if (sealing) throw new Error("the sandbox is being sealed");
      if (disposed) throw new Error("the sandbox is disposed");
      const process = await spawnShell(["/bin/sh", "-c", line]);
      // Nothing feeds it: stdin is at end-of-file from the start.
      process.closeStdin();
      // Its exit is the kernel's business (the connection file, the log);
      // the launch only watches for it, to stop waiting for a file a dead
      // kernel will not write.
      const exited = exitOf(process);
      exited.catch(() => {});
      return { exited };
    },
    async process(line, io) {
      // The host keeps stdio per pid: a forked child's output lands in its
      // own buffer (grouped after the parent's, not interleaved), and
      // host-fed stdin never reaches a pipeline element
      // (yurtos-kernel#2817). Guest files have neither problem, so the
      // command's three streams are redirected through /tmp and the
      // outputs read back once it has exited, bounded, by an exec'd
      // `head` -- a single command, whose own stdout the host does
      // capture. `line` ends in the exec of the command, so the redirects
      // bind to the command and every child inherits them.
      if (sealing) throw new Error("the sandbox is being sealed");
      if (disposed) throw new Error("the sandbox is disposed");
      const tag = crypto.randomUUID();
      const path = (name: string) => `/tmp/.yurt-exec-${tag}.${name}`;
      const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      // By the page itself: an `rm` per command doubled the programs the tab
      // starts, and each costs WebKit memories (#468). A save's files stay
      // as they are until it ends; after a seal began they are the seal's to
      // remove, once nothing runs.
      const sweep = async () => {
        while (saving !== undefined) await saving;
        if (sealing || disposed) return;
        for (const name of ["out", "err", "in"]) {
          try {
            vfsUnlink(mk, path(name));
          } catch (error) {
            console.warn("an exec's file is left:", error);
          }
        }
      };
      let stdinRedirect = "< /dev/null";
      if (io.stdin !== undefined) {
        // From the host, not through a process: host-fed stdin passes the
        // console line discipline (ICRNL, VEOF, VERASE, ISIG) and a 64 KiB
        // buffer, so bytes would be altered or dropped; a file written by
        // the kernel is exact at any size.
        // The login user's, as the command's own files are.
        writeRamfsFile(mk, path("in"), io.stdin, {
          uid: LOGIN_UID,
          gid: LOGIN_GID,
        });
        stdinRedirect = `< ${q(path("in"))}`;
      }
      const process = await spawnShell([
        "/bin/sh",
        "-c",
        `${line} > ${q(path("out"))} 2> ${q(path("err"))} ${stdinRedirect}`,
      ]).catch(async (error) => {
        // Nothing started, so no exit will arm the sweep.
        await sweep();
        throw error;
      });
      process.closeStdin();
      // Read back once the command has exited, one byte past the bound
      // so the registry sees the cut and says so; the files go afterwards.
      let done = false;
      const exited = exitOf(process).then((status) => {
        done = true;
        return status;
      }, (error) => {
        done = true;
        throw error;
      });
      // The registry reads the files right after the exit; the sweep comes
      // well after, whichever way the exit went.
      exited.finally(() => {
        if (disposed) return;
        const timer = setTimeout(() => {
          sweepTimers.delete(timer);
          void sweep();
        }, 5000);
        sweepTimers.add(timer);
      }).catch(() => {});
      const cap = io.maxOutputBytes + 1;
      const taken = { out: false, err: false };
      const take = (stream: "out" | "err") => {
        if (!done || taken[stream]) return new Uint8Array();
        taken[stream] = true;
        return readGuestFile(mk, path(stream), cap);
      };
      return {
        pid: process.pid,
        exited,
        takeStdout: () => take("out"),
        takeStderr: () => take("err"),
        // The files are readable while the command runs: what a stuck
        // process has written so far.
        peek: () => ({
          stdout: readGuestFile(mk, path("out"), cap),
          stderr: readGuestFile(mk, path("err"), cap),
        }),
      };
    },
    async save() {
      if (disposed) throw new Error("the sandbox is disposed");
      if (sealing) throw new Error("the sandbox is being sealed");
      if (overChunks.has(mk)) throw new Error(OVER_CHUNKS_WHY);
      let saved = () => {};
      saving = new Promise((resolve) => saved = resolve);
      try {
        const deadline = performance.now() + SAVE_WAIT_MS;
        for (;;) {
          // What a program prints from here on stays in its pty, so in the
          // file, and is shown after the restore too.
          for (const terminal of terminals.values()) terminal.pause();
          try {
            if (spawning !== 0) throw new Error("a program is starting");
            const image = await mk.sealSandbox({
              deadlineMs: Math.max(1, deadline - performance.now()),
            });
            return {
              ...image,
              terminals: {
                open: [...terminals.values()].map((
                  { id, pid, pty, screen },
                ) => ({ id, pid, pty, screen: btoa(textOf(screen())) })),
                active: listTerminals().active,
              },
            };
          } catch (error) {
            if (LOADED_LIBRARY.test(String(error))) {
              throw new Error(LOADED_LIBRARY_WHY);
            }
            if (SEAL_TIMED_OUT.test(String(error))) throw new Error(BUSY_WHY);
            if (performance.now() > deadline) throw error;
          } finally {
            for (const terminal of terminals.values()) terminal.resume();
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } finally {
        saving = undefined;
        saved();
      }
    },
    async seal() {
      // From here the page starts nothing (an exec, a process and a sweep
      // are refused): see prepareSeal.
      if (disposed) throw new Error("the sandbox is disposed");
      if (overChunks.has(mk)) {
        // Its memory names the lower's host capability, which a restore
        // does not bring back yet: refused rather than saved unrestorable.
        throw new Error(OVER_CHUNKS_WHY);
      }
      sealing = true;
      clearSweeps();
      await prepareSeal({
        host: mk,
        spawning: () => spawning,
        // Every exec's files, the ones whose sweep never ran included.
        cleanUp: async () => {
          const clean = await spawnShell([
            "/bin/sh",
            "-c",
            "exec rm -f /tmp/.yurt-exec-*",
          ]);
          clean.closeStdin();
          const rc = await clean.runStartAsync();
          return clean.waitStatus()?.code ?? Number(rc);
        },
        afterSettled: () => Promise.all(shellExits),
      });
      // No host-owned socket in the snapshot: its restore listens anew. A
      // seal that fails after this leaves the relay stopped, which ends the
      // capture anyway.
      relayServes = false;
      relay?.stop();
      // A kernel whose root is a YurtFS store exports it with the seal.
      const rootStore = rootStoreOf(KernelHostInterface);
      return rootStore === undefined
        ? await mk.sealSandbox()
        : await sealWithStore(rootStore, mk);
    },
    writeFiles(files) {
      for (const { path, bytes } of files) writeRamfsTree(mk, path, bytes);
    },
    layer: {
      drainChanged: changedFromNow(mk),
      capture: (touched) =>
        captureLayer({
          stat: (path) => vfsStat(mk, path),
          readFile: (path, size) => vfsReadFile(mk, path, size),
          readlink: (path) => vfsReadlink(mk, path),
          readdir: (path) => vfsReaddir(mk, path),
        }, touched),
      apply: (entries) => stageLayer(mk, entries),
    },
    signal(pid, signal) {
      // Every process `spawnShell` starts leads its own group, which its
      // children (a pipeline, a background job) share: killpg(pid, signal)
      // as the kernel, never as the login shell (see readGuestFile).
      const request = new Uint8Array(8);
      const view = new DataView(request.buffer);
      view.setUint32(0, pid, true);
      const killpg = (signal: number) => {
        view.setUint32(4, signal, true);
        return Number(
          mk.kernelSyscall(METHOD.SYS_KILLPG, KERNEL_PID, request, 0).rc,
        );
      };
      const rc = killpg(signal);
      // An empty group: the execution is already gone.
      if (rc !== 0 && rc !== -ESRCH) {
        return Promise.reject(
          new Error(`killpg pgid=${pid} sig=${signal} failed: rc=${rc}`),
        );
      }
      if (signal !== SIGKILL) return Promise.resolve();
      // Resolved once no member is alive (signal 0 counts only the live
      // ones), or after half of KILL_GRACE_MS, so a dead leader's reap is
      // never late enough to be reported Stuck: the reap above then
      // releases the dead members, so "killed" means no survivors.
      const gone = (async () => {
        const deadline = Date.now() + KILL_GRACE_MS / 2;
        while (killpg(0) === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      })().catch((error) => {
        // Best effort, like the reap: a failed look must not skip it.
        console.warn(`waiting out group ${pid} failed: ${error}`);
      });
      groupKills.set(pid, gone);
      // A kill after the leader's reap leaves no entry behind.
      gone.then(() => {
        if (groupKills.get(pid) === gone) groupKills.delete(pid);
      });
      return gone;
    },
    // The Jupyter connection file, looked for by the page itself: nothing is
    // typed into the user's shell for it (yurtos-kernel#2824). A missing file
    // is `undefined`.
    readFile(path) {
      // Enough for the kernel log the failure message tails.
      const bytes = readGuestFile(mk, path, 4 * 1024 * 1024);
      return Promise.resolve(bytes.byteLength > 0 ? bytes : undefined);
    },
    refreshRemark: () => void sayRemark(),
    files: {
      // In an executor, so a failed read is a rejection, not a throw.
      readWhole: (path) =>
        new Promise((resolve) => resolve(vfsReadWhole(mk, path))),
      exists: (path) =>
        new Promise((resolve) => resolve(vfsStat(mk, path) !== undefined)),
      isFile: (path) =>
        new Promise((resolve) => resolve(vfsStat(mk, path)?.type === "file")),
    },
    dialSandboxPort: (port) => mk.dialSandboxPort(port),
    onOutput: first.output.onOutput,
    hushOutput: first.output.hushOutput,
  };
}
