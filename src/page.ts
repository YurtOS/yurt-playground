import { AGENT_CHAT_STORAGE } from "./snapshot_store.ts";
import { isChunkIndexPin, serveImageChunks } from "./image_chunks.ts";
import { BRIDGE_ZIP, setUpPlaywright } from "./playwright_demo.ts";
import {
  bridgeAnswers,
  bridgeApproval,
  type CdpFromWorker,
  createCdpRelay,
  extensionRuntime,
} from "./browser_bridge.ts";
import { attachGuestWorkerFactory } from "./page_worker_bridge.ts";
import { installedMarks, type InstalledReport } from "./installed_list.ts";
import {
  hideMemoryRefused,
  MEMORY_REFUSED_RELOAD_ID,
  type MemoryRefusedMessage,
  showMemoryRefused,
} from "./memory_refused.ts";
import { mountNotebook, type NotebookView } from "./notebook.ts";
import { createStatusLine, type StatusLine } from "./status_line.ts";
import {
  fetchSitePins,
  pythonInstallRequest,
  pythonInstallState,
} from "./python_install.ts";
import { mountAgentPane } from "./agent_pane.ts";
import { restoreAfterSignIn } from "./openrouter.ts";
import { mountSidebar } from "./sidebar.ts";
import { mountTabs } from "./tabs.ts";
import { UPLOAD_DIR, uploadFiles } from "./upload.ts";
import {
  captureRefusal,
  finishCapture,
  markBootEnded,
  saveDownload,
} from "./capture_outcome.ts";
import {
  catalogRows,
  clangRefusal,
  formatBytes,
  loadCatalog,
  packagesInImage,
  plannedInstalls,
  relayedInstallPlan,
  sizeRefusal,
  TRUSTED_REPOS_PATH,
} from "./packages.ts";
import {
  groupPackages,
  installedMessage,
  PACKAGE_INFO,
  PANDAS,
} from "./package_info.ts";
import {
  type InstallReply,
  InstallsStopped,
  packageRequests,
} from "./install_request.ts";
import { createPlaygroundTerminal } from "./terminal.ts";
import { MAX_TERMINALS, mountTerminalTabs } from "./terminal_tabs.ts";
import type { TerminalFromWorker } from "./terminals.ts";
import {
  appleMobile,
  chooseEnv,
  choosePlatform,
  deviceClass,
  type Env,
  fullKernelMemory,
  isOldFirefox,
  memoryParam,
  type Platform,
  platformSnapshotKind,
  withEnv,
  withPlatform,
} from "./device.ts";
import {
  captureKindOf,
  goSetRequest,
  playwrightSetRequest,
  rustSetRequest,
  type SnapshotKind,
  tabletPythonRequest,
} from "./sandbox_snapshot.ts";
import type { JupyterReply, JupyterStream } from "./jupyter.ts";
import { SERVER_PAGE } from "./package_repo_url.ts";
import { watchServerSession } from "./server_session.ts";
import { capturePackages, isUploadedSnapshotId } from "./snapshot_source.ts";
import {
  type DesktopInfo,
  desktopInfo,
  nativeYurtTransport,
} from "./native.ts";
import { announceSandbox, watchForAnotherSandbox } from "./tab_presence.ts";
import {
  createYurt,
  type Yurt,
  type YurtStatus,
  type YurtTransport,
} from "./agent_api.ts";
import type { ExecOptions } from "./executions.ts";
import { type SandboxFileMessage, sandboxFileOk } from "./sandbox_file.ts";
import { downloadMB, snapshotIdentity } from "./snapshot_pin.ts";
import {
  answered,
  keepMachine,
  keptMachine,
  machineToOffer,
  sameBuild,
  type SavedMachine,
  savedWhen,
} from "./saved_machine.ts";
import { siteUrl } from "./site_url.ts";
import {
  answerTokenRequest,
  forgetRelayToken,
  loadNetwork,
  type NetworkControls,
  networkWanted,
  pageSessionStorage,
  wireNetworkToggle,
} from "./network_toggle.ts";
import type { NetworkStatus } from "./network.ts";

type FromWorker =
  | { type: "status"; text: string }
  | TerminalFromWorker
  | { type: "terminals-ready"; on: boolean }
  // `endsBoot`: the start's own outcome, not a later error (a cell's).
  | { type: "error"; message: string; endsBoot?: true }
  | { type: "notebook-ready" }
  | { type: "shell-ready" }
  // The image has no python3: the shell runs, Jupyter was not launched.
  | { type: "python-missing"; error?: string }
  | { type: "pkg-progress"; req: number; text: string }
  | InstalledReport
  | { type: "snapshot-captured"; blob: Blob; ms: number }
  | { type: "linux-remark"; remark: string }
  | { type: "suspended"; why?: string }
  | { type: "sandbox-fresh" }
  | SandboxFileMessage
  | {
    type: "yurt-reply";
    req: number;
    ok: boolean;
    value?: unknown;
    error?: string;
  }
  | InstallReply
  | { type: "cell-stream"; id: string; chunk: JupyterStream }
  | { type: "cell-result"; id: string; result: JupyterReply }
  | { type: "cell-error"; id: string; message: string }
  | MemoryRefusedMessage
  | { type: "network-status"; status: NetworkStatus }
  | { type: "network-token"; req: number }
  | CdpFromWorker;

/** The in-tab sandbox seals after each agent run; `?suspend=0` keeps it running,
 * and the desktop app's native sandbox does not seal. */
function agentSeals(desktop: DesktopInfo | undefined): boolean {
  return desktop === undefined &&
    new URL(location.href).searchParams.get("suspend") !== "0";
}

function agentOnlySandbox(desktop: DesktopInfo | undefined): boolean {
  return !SERVER_PAGE && agentSeals(desktop) && location.hash === "#agent";
}

/** Which sandbox this page started: each tab has its own, so going to the other
 * tab loads that one. Unset until a sandbox starts. */
let startedAs: "agent" | "shell" | undefined;

function switchSandboxes(desktop: DesktopInfo | undefined): void {
  if (!agentSeals(desktop)) {
    const card = document.getElementById("example-agent-text");
    if (card) {
      card.textContent = "It works in the terminal's machine, not a new one.";
    }
    return;
  }
  document.querySelector("[data-testid=view-shell]")?.addEventListener(
    "click",
    () => {
      if (startedAs === "agent" && !agentBusy()) reloadOnPurpose();
    },
  );
  document.querySelector("[data-testid=view-agent]")?.addEventListener(
    "click",
    (event) => {
      // A saved chat comes back on a load at the agent.
      if (agentBusy()) return;
      if (startedAs !== "shell" && !savedAgentChat()) return;
      if (
        startedAs === "shell" &&
        !confirm(
          "The agent starts a machine of its own, and the one here ends. " +
            "What you did not save is lost. Go on?",
        )
      ) {
        event.preventDefault();
        return;
      }
      // The link's own way there would cancel the reload.
      event.preventDefault();
      history.replaceState(null, "", "#agent");
      reloadOnPurpose();
    },
  );
}

/** A run, or the seal after it, is in progress (src/agent_pane.ts): a reload
 * now would lose it, or pair a new seal with the old chat. */
function agentBusy(): boolean {
  return document.getElementById("agent")?.hasAttribute("data-agent-busy") ===
    true;
}

/** Whether a sealed agent run's chat is here (src/agent_pane.ts). */
function savedAgentChat(): boolean {
  try {
    return localStorage.getItem(AGENT_CHAT_STORAGE) !== null;
  } catch {
    return false;
  }
}

/** Seal the sandbox after an agent run; resolves to why it could not. Set at
 * boot. */
let suspendSandbox: (() => Promise<string | undefined>) | undefined;

/** Ask the coordinator to save the in-tab sandbox, or load a file into it
 * (src/sandbox_file.ts); set at boot, never for the desktop app's. */
let sandboxFile:
  | ((
    request: { type: "sandbox-save" } | {
      type: "sandbox-load";
      file: Blob;
    },
  ) => void)
  | undefined;
/** What the coordinator says about a save or a load; set once wired. */
let sandboxFileHeard: (message: SandboxFileMessage) => void = () => {};
/** The worker is gone: a Save on its way gets no answer. */
let saveLost: () => void = () => {};
/** The saved machine this page started on (Continue), or last saved. Another
 * one in the browser's storage is not this page's to replace unasked. */
let ownMachine: number | undefined;
/** The saved machine Continue is opening: this page's once it runs. */
let continuing: number | undefined;

/** A package install in the in-tab sandbox, once it boots: the coordinator
 * runs it (src/packages.ts), one install at a time with the automatic Python
 * install. The desktop app's sandbox has a network and installs with `pkg`
 * itself. */
let packageInstall:
  | ((name: string, progress: (text: string) => void) => Promise<string>)
  | undefined;

/** Asks the coordinator to read pkg's installed list again; set at boot. */
let askInstalled = () => {};
/** Show the Packages panel's marks, and its note; set once it is wired. */
let renderInstalled: (known: ReadonlySet<string>) => void = () => {};
/** Whether pandas is installed, told with every report of pkg's list;
 * `gone` when the sandbox was replaced. */
let lookForPandas: (gone: boolean) => void = () => {};
let showInstalledNote: (note: string) => void = () => {};
/** What pkg has installed in this sandbox, as the coordinator reports it
 * (`pkg-installed`), and the panel's own installs (src/installed_list.ts). */
const installedPanel = installedMarks(
  () => askInstalled(),
  (known) => renderInstalled(known),
  (note) => showInstalledNote(note),
);

/** Answers other tabs' "who has a sandbox?" while this one has one. */
let stopAnnouncing: () => void = () => {};
/** What this page runs as (src/device.ts choosePlatform): its device's,
 * or the one `?platform=` asks for. Set first thing by runPage. */
let platform: Platform = "desktop";
/** What a desktop browser's sandbox is set up for (src/device.ts
 * chooseEnv): `?env=go`, or the start screen's choice, restores the Go
 * snapshot instead of the Python one. Python's on every other page. */
let env: Env = "python";

/** What the buttons under the terminal type into it. */
const TRY_PYTHON = `python3 -c 'print("Hello from Linux in your browser")'`;
const TRY_PANDAS = "pip install pandas";
/** pip finds a pandas wheel for this Python. */
const PANDAS_PUBLISHED = true;

/** Rust's snapshot in MB: a local capture's, until the pin says. */
let rustDownloadMB = 178;

/** The start screen's two lines, for a sandbox in this tab: what the
 * machine comes with, and what a first visit downloads. */
function sayWhatStarts(): void {
  const [ready, size] = env === "go"
    ? ["Go and its standard library are ready to use.", 100]
    : env === "rust"
    ? ["Rust is ready to use: rustc main.rs && ./main", rustDownloadMB]
    : env === "playwright"
    ? ["Playwright is ready to drive this browser.", 70]
    : platform === "desktop"
    ? ["Python, NumPy and Jupyter are ready to use.", 70]
    : ["Python is ready to use.", 50];
  byId("start-ready").textContent = ready;
  byId("first-visit-note").textContent =
    `The first visit downloads about ${size} MB. Nothing you do here runs on ` +
    "a server.";
}
/** The site pins a Playwright snapshot (src/snapshot_pin.ts): a Playwright
 * page restores it; without one it boots the desktop's and installs live
 * (src/playwright_demo.ts). */
let playwrightPinned = false;
/** Whether this page's sandbox is the Playwright snapshot's: no Python in
 * it, so no Python install and no Notebook. */
const playwrightSandbox = () => env === "playwright" && playwrightPinned;
/** Whether what this page's sandbox is set up for comes without Python. */
const noPythonEnv = () => env === "go" || env === "rust" || playwrightSandbox();

/**
 * window.yurt (src/agent_api.ts): a driver's view of the sandbox, present
 * from the first script -- idle before Start, failed when the page refuses
 * to boot -- so a driver can always read `status` and wait on `ready`.
 * The transport is wired once the coordinator worker exists.
 */
const yurtState = (() => {
  let status: YurtStatus = "idle";
  let resolveReady: () => void = () => {};
  let rejectReady: (e: Error) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});
  let transport: YurtTransport | undefined;
  const notBooted = () => Promise.reject(new Error(`the sandbox is ${status}`));
  const proxy: YurtTransport = {
    spawn: (cmd, opts) => transport?.spawn(cmd, opts) ?? notBooted(),
    wait: (id) => transport?.wait(id) ?? notBooted(),
    waitRaw: (id) => transport?.waitRaw(id) ?? notBooted(),
    kill: (id, signal) => transport?.kill(id, signal) ?? notBooted(),
    list: () => transport?.list() ?? notBooted(),
    get files() {
      return transport?.files;
    },
  };
  /** Controls that need a running sandbox: each derives its own state
   * from the status (and what it has in flight) when the status changes. */
  const listeners = new Set<() => void>();
  const set = (next: YurtStatus) => {
    status = next;
    document.documentElement.dataset.yurtStatus = next;
    for (const listener of listeners) listener();
  };
  set("idle");
  (globalThis as { yurt?: unknown }).yurt = createYurt(proxy, {
    current: () => status,
    ready,
  });
  return {
    set,
    isRunning: () => status === "running",
    running() {
      set("running");
      byId("export-home").hidden = false;
      byId("upload-files").hidden = false;
      byId("save-sandbox").hidden = sandboxFile === undefined;
      byId("load-sandbox").hidden = sandboxFile === undefined;
      byId("save-machine").hidden = !keepsMachine();
      byId("packages-toggle").hidden = packageInstall === undefined;
      // Go's and Rust's machines have no Python, and an operator's own image may not.
      byId("try").hidden = env === "go" || env === "rust" ||
        "ownImage" in document.documentElement.dataset;
      // Leaving would end this machine: the ways to another one open a tab.
      for (
        const link of document.querySelectorAll<HTMLAnchorElement>(
          "[data-testid=choose-notebook], #examples h3 a:not([href^='#'])",
        )
      ) {
        link.target = "_blank";
      }
      resolveReady();
    },
    failed(message: string) {
      if (status === "failed") return;
      set("failed");
      rejectReady(new Error(message));
    },
    connect(t: YurtTransport) {
      transport = t;
    },
    /** Run `render` now and on every status change. */
    onChange(render: () => void) {
      listeners.add(render);
      render();
    },
  };
})();

function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`missing #${id}`);
  return element;
}

/** The tab's network state, next to the status: the proof that nothing
 * leaves the page is that this can say offline and the cell still answers. */
function watchNetwork(net: HTMLElement): void {
  const show = () => {
    const online = navigator.onLine;
    net.dataset.online = String(online);
    net.textContent = online ? "online" : "offline, still running";
  };
  globalThis.addEventListener("online", show);
  globalThis.addEventListener("offline", show);
  show();
}

/**
 * A browser that runs out of memory mid-boot reloads the tab, and the page
 * that could have said so is gone. The status is kept in sessionStorage
 * from Start until the notebook is ready (or the boot fails in-page), so
 * the reloaded page can tell a cut-off boot from a first visit.
 */
const BOOTING_KEY = "yurt-playground-booting";
let reloading = false;
const OWN_RELOAD_KEY = "yurt-agent-own-reload";
/** Set by forgetChatOnRefresh: this load is one of the page's own reloads. */
let ownReload = false;

/** A refresh is the visitor starting over: the agent's chat goes, and with it
 * its seal (a sandbox resumes only with its chat). The page's own reloads, which
 * resume a sealed sandbox, say so first. */
function forgetChatOnRefresh(): void {
  try {
    const own = sessionStorage.getItem(OWN_RELOAD_KEY) !== null;
    ownReload = own;
    sessionStorage.removeItem(OWN_RELOAD_KEY);
    const entry = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    if (!own && entry?.type === "reload") {
      localStorage.removeItem(AGENT_CHAT_STORAGE);
    }
  } catch {
    // Storage blocked: there is no chat to forget.
  }
}
/** Reload on purpose: not a boot the browser cut off. */
function reloadOnPurpose(): void {
  cutOffBoot();
  reloading = true;
  try {
    sessionStorage.setItem(OWN_RELOAD_KEY, "1");
  } catch {
    // Storage blocked: the load reads as a refresh, and starts over.
  }
  location.reload();
}
/** Leave for another site on purpose (OpenRouter's sign-in), as
 * {@link reloadOnPurpose} reloads: the page that loads on the way back is not
 * a boot the browser cut off. */
function leaveOnPurpose(url: string): void {
  // Only once the page really goes: a navigation that never completes
  // leaves the boot memory as it was, and stops listening after a while.
  const going = () => {
    cutOffBoot();
    reloading = true;
  };
  addEventListener("pagehide", going, { once: true });
  setTimeout(() => removeEventListener("pagehide", going), 15_000);
  // Back from the other site to this very page (the back/forward cache):
  // the page goes on, and so does its boot memory, as it stood.
  addEventListener("pageshow", (event) => {
    if (!(event as PageTransitionEvent).persisted) return;
    reloading = false;
    rememberBooting(bootStatus);
  }, { once: true });
  location.assign(url);
}
/** The boot's last status: what {@link leaveOnPurpose} puts back. */
let bootStatus: string | undefined;
function rememberBooting(status: string | undefined): void {
  bootStatus = status;
  // A status can still arrive between asking for a reload and the page going.
  if (reloading) return;
  try {
    if (status === undefined) sessionStorage.removeItem(BOOTING_KEY);
    else sessionStorage.setItem(BOOTING_KEY, status);
  } catch {
    // Storage blocked: the boot still runs, a cut-off one is just unexplained.
  }
}
/** Leaving or reloading mid-boot is the visitor's doing, and fires `pagehide`;
 * a tab that the browser killed does not. */
addEventListener("pagehide", () => {
  if (bootStatus !== undefined) cutOffBoot();
});
addEventListener("pageshow", (event) => {
  // Back from the back/forward cache: the boot goes on.
  if ((event as PageTransitionEvent).persisted && bootStatus !== undefined) {
    rememberBooting(bootStatus);
  }
});
function cutOffBoot(): string | undefined {
  try {
    const status = sessionStorage.getItem(BOOTING_KEY) ?? undefined;
    sessionStorage.removeItem(BOOTING_KEY);
    return status;
  } catch {
    return undefined;
  }
}

/**
 * The failure pane in the terminal's place: one paragraph for the known
 * cause (`why`), the browser's own words as `reason` when there are any.
 */
function showFailure(
  why: "tablet" | "reloaded" | "error",
  reason?: string,
): void {
  byId("start").hidden = true;
  const failed = byId("failed");
  for (const p of failed.querySelectorAll<HTMLElement>("[data-why]")) {
    p.hidden = p.dataset.why !== why;
  }
  byId("failed-reason").hidden = reason === undefined;
  byId("failed-reason").textContent = reason ?? "";
  failed.hidden = false;
}

/** Boot the sandbox into the page: the terminal pane and the cell. */
function boot(
  notebook: NotebookView,
  execute: { current: (id: string, code: string) => void },
  interruptCell: { current: (id: string) => void },
  desktop: DesktopInfo | undefined,
  stopWatchingForAnotherSandbox: () => void,
  /** The shell alone: no Python install and no Jupyter (a tablet or a
   * phone, which restore the tablet's snapshot with python). */
  noPython: boolean,
  status: StatusLine,
  smallDevice: boolean,
  /** The saved machine to start on (src/saved_machine.ts). */
  saved?: Blob,
): void {
  const kernelPorts = desktop?.kernelPorts;
  // A refusal belongs to the session that had it.
  hideMemoryRefused(byId);
  // Classic worker: Chrome will not start a nested *module* Worker.
  // A classic coordinator can spawn the module guest bootstrap.
  const worker = new Worker(siteUrl("./coordinator.bundle.js"));
  const terminals = mountTerminalTabs({
    host: byId("term"),
    bar: document.querySelector<HTMLElement>("#terminal > .bar")!,
    create: createPlaygroundTerminal,
    post: (message) => worker.postMessage(message),
    max: smallDevice ? MAX_TERMINALS.small : MAX_TERMINALS.desktop,
  });
  const term = terminals.first;
  watchServerSession(worker, forgetRelayToken);
  attachGuestWorkerFactory(worker);
  let suspendAnswer: ((why?: string) => void) | undefined;
  // The in-tab sandbox, and not a capture's, which ends sealed.
  sandboxFile = kernelPorts === undefined && snapshotMode() !== "capture"
    ? (request) => worker.postMessage(request)
    : undefined;
  suspendSandbox = () =>
    new Promise((resolve) => {
      suspendAnswer = resolve;
      worker.postMessage({ type: "suspend" });
    });
  execute.current = (id, code) => {
    worker.postMessage({ type: "cell", id, code });
  };
  interruptCell.current = (id) => {
    worker.postMessage({ type: "cell-interrupt", id });
  };
  // A boot that dies before the shell has shown anything is explained in
  // the terminal's place (a tablet gets its likely cause too); once a shell
  // is on screen the status bar alone carries the message, so the shell
  // stays usable.
  let terminalEmpty = true;
  let notebookReady = false;
  // The cell already says why there is no kernel; an error after that
  // (a restart refused) must not say "Jupyter did not start" over it.
  let pythonMissing = false;
  let installingPython = false;
  // From Start (or an Install after python-missing, which may start a fresh
  // sandbox) until that boot ends: only then is a status worth keeping for
  // a reloaded tab. A later one (a Jupyter restart) is not a boot.
  let booting = true;
  // `?snapshot=capture`: each end of the boot marks its outcome on <html>,
  // where scripts/release-snapshot.ts waits (src/capture_outcome.ts).
  const capturing = snapshotMode() === "capture";
  // The snapshot this start restores (the device's own, or Go's on a
  // desktop that chose it) or captures.
  // Two sandboxes that do not mix. Shell & Python is the default snapshot with
  // Jupyter. The agent needs little: the tablet's snapshot (python alone,
  // without Jupyter) on every platform, and what it installs stays in each
  // seal. Decided here, from the tab that asked.
  const agentOnly = !capturing && agentOnlySandbox(desktop);
  startedAs = agentOnly ? "agent" : "shell";
  const kind: SnapshotKind = agentOnly
    ? "tablet"
    : capturing
    ? captureKindOf(snapshotParam())!
    : platform === "desktop" && env === "go"
    ? "go"
    : platform === "desktop" && env === "rust"
    ? "rust"
    : platform === "desktop" && playwrightSandbox()
    ? "playwright"
    : platformSnapshotKind(platform);
  const endBoot = (why?: string) => {
    booting = false;
    rememberBooting(undefined);
    markBootEnded(document.documentElement.dataset, capturing, why);
  };
  const pinsPromise = fetchSitePins();
  // The desktop app's sandbox has the machine's network; the tab's has
  // one only through a configured relay, and only once the user says so.
  const relayPromise = desktop === undefined
    ? loadNetwork()
    : Promise.resolve(undefined);
  let networkControls: NetworkControls | undefined;
  // The cell's Install: enabled when the pins name a slim image; after a
  // failed install it says why and tries again.
  const showPythonMissing = (error: string | undefined) =>
    void pinsPromise.then((pins) =>
      notebook.pythonMissing(
        pythonInstallState(pins),
        () => {
          // A retry: what comes next (a kernel that fails, say) is this
          // attempt's, not the missing Python's.
          pythonMissing = false;
          booting = true;
          notebook.installing("installing Python");
          worker.postMessage({ type: "python-install" });
        },
        error,
      )
    );
  /** This tab says it runs a sandbox (yurt-playground#84). */
  let announced = desktop === undefined;
  const sandboxGone = () => {
    stopAnnouncing();
    stopAnnouncing = () => {};
    announced = false;
    stopWatchingForAnotherSandbox();
  };
  const fail = (message: string) => {
    if (!terminalEmpty) {
      status.failure(`failed: ${message}`);
      // The shell is up and stays; a Jupyter that did not start leaves
      // the cell with nothing to wait for.
      if (!notebookReady && !noPython && !pythonMissing) {
        notebook.unavailable("Jupyter did not start");
      }
      return;
    }
    status.failure("failed");
    showFailure(platform === "tablet" ? "tablet" : "error", message);
    notebook.unavailable("no machine");
  };
  // window.yurt (src/agent_api.ts): a driver's view of the same sandbox.
  // Requests go to the worker with a number the reply echoes.
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  let nextReq = 1;
  const ask = <T>(message: Record<string, unknown>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const req = nextReq++;
      pending.set(req, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ ...message, req });
    });
  // In the tab, the registry is the worker's; on the desktop it is the
  // launcher's (/api/*, src/desktop_api.ts), shared with any program on
  // the machine, and the token from /desktop.json opens it.
  const transport: YurtTransport = desktop?.apiToken !== undefined
    ? nativeYurtTransport(desktop.apiToken)
    : {
      spawn: (cmd: string, opts: ExecOptions) =>
        ask({ type: "yurt-spawn", cmd, opts }),
      wait: (id: string) => ask({ type: "yurt-wait", id, raw: false }),
      waitRaw: (id: string) => ask({ type: "yurt-wait", id, raw: true }),
      kill: (id: string, signal?: string) =>
        ask({ type: "yurt-kill", id, signal }),
      list: () => ask({ type: "yurt-list" }),
    };
  yurtState.connect(transport);
  askInstalled = () => worker.postMessage({ type: "pkg-read-installed" });
  const installs = desktop === undefined
    ? packageRequests((req, name) =>
      worker.postMessage({
        type: "pkg-install",
        req,
        name,
      })
    )
    : undefined;
  if (installs !== undefined) packageInstall = installs.install;
  yurtState.set("booting");
  // Playwright in the sandbox drives this browser through the bridge
  // extension, when it is installed (src/browser_bridge.ts); the desktop
  // app's guest has its own network instead.
  // Only the sandbox the user set up for Playwright gets the endpoint: a
  // guest that can reach it drives this browser, with its sign-ins.
  const runtime = desktop === undefined && env === "playwright" &&
      !agentOnly
    ? extensionRuntime()
    : undefined;
  const cdpRelay = runtime === undefined
    ? undefined
    : createCdpRelay(runtime, (message) => worker.postMessage(message));
  worker.onmessage = (event: MessageEvent<FromWorker>) => {
    const msg = event.data;
    if (
      msg.type === "cdp-open" || msg.type === "cdp-message" ||
      msg.type === "cdp-close"
    ) {
      cdpRelay?.handle(msg);
      return;
    }
    installs?.heard();
    // The coordinator's empty status is "booted"; say so.
    if (msg.type === "status") {
      // Installing Python, then starting Jupyter on it, is the cell's
      // wait: say so there too.
      if (!notebookReady && /^(installing Python|Python:)/.test(msg.text)) {
        installingPython = true;
      }
      if (!notebookReady && installingPython && msg.text !== "") {
        notebook.installing(msg.text);
      }
      // A Save or Load whose sandbox did not come up: the cell waits for
      // the fresh one now, not for the one it was saving or restoring.
      if (
        !notebookReady && !noPython &&
        msg.text.startsWith("starting a fresh machine")
      ) {
        notebook.installing(msg.text);
      }
      status.progress(msg.text || "running");
      if (booting) rememberBooting(msg.text || "running");
      if (msg.text === "") yurtState.running();
    }
    if (msg.type === "error") {
      if (msg.endsBoot === true) endBoot(msg.message);
      fail(msg.message);
      // Only a boot failure is the sandbox's failure: an error once the
      // shell is up ("Jupyter is not ready", a restart that failed) leaves
      // exec working, and the status says so.
      if (!yurtState.isRunning()) {
        yurtState.failed(msg.message);
        sandboxGone();
      }
    }
    showMemoryRefused(msg, byId);
    if (msg.type === "out") {
      terminalEmpty = false;
    }
    if (msg.type === "out" || msg.type === "terminal-closed") {
      terminals.handle(msg);
    }
    // A capture ends sealed: one shell is all it has.
    if (msg.type === "terminals-ready" && !capturing) terminals.ready(msg.on);
    if (msg.type === "notebook-ready") {
      notebookReady = true;
      notebook.ready();
      status.progress("running", { settled: true });
      endBoot();
    }
    // A tablet's or phone's whole session is the shell; once it runs the
    // boot is over.
    if (msg.type === "shell-ready") {
      status.progress("running", { settled: true });
      endBoot();
    }
    // The slim image: the shell is the session until Python is installed.
    // The boot is over here too, so a later reload is no cut-off boot.
    if (msg.type === "python-missing") {
      pythonMissing = true;
      showPythonMissing(msg.error);
      status.progress("running", { settled: true });
      endBoot();
    }
    if (msg.type === "pkg-progress" || msg.type === "pkg-reply") {
      installs?.answer(msg);
    }
    if (msg.type === "pkg-installed") {
      lookForPandas("reset" in msg);
      installedPanel.report(msg);
    }
    // A capture ends in the sealed sandbox, with no Jupyter to wait for.
    // What this Linux holds, above the terminal (src/linux_remark.ts).
    if (msg.type === "suspended") suspendAnswer?.(msg.why);
    // Save or Load replaces the sandbox: a boot's reports follow, and the
    // cell waits for its Jupyter as at the first boot.
    if (msg.type === "sandbox-replacing") {
      // Not running until the new one says so (its empty status): a
      // driver's exec fails meanwhile ("the sandbox is being sealed", then
      // "the sandbox is not running"; it polls `yurt.status` for the new
      // one), and the controls that need
      // a sandbox are disabled. A reload now is a cut-off boot, as at Start.
      yurtState.set("booting");
      booting = true;
      notebookReady = false;
      pythonMissing = false;
      installingPython = false;
      if (!noPython) {
        notebook.installing(
          msg.action === "save"
            ? "saving the machine"
            : "restoring the machine",
        );
      }
      // A Load after one that left no sandbox: this tab runs one again.
      if (!announced) {
        stopAnnouncing = announceSandbox();
        announced = true;
      }
    }
    // New files: not the saved machine, which a Save would replace unasked.
    if (msg.type === "sandbox-fresh") ownMachine = continuing = undefined;
    if (
      msg.type === "sandbox-waiting" || msg.type === "sandbox-saved" ||
      msg.type === "sandbox-done"
    ) {
      sandboxFileHeard(msg);
    }
    // Neither the seal nor a fresh sandbox came up: the boot is over, and
    // failed.
    if (msg.type === "sandbox-done" && msg.outcome === "none") {
      const why = msg.why ?? "no machine is running";
      endBoot(why);
      notebook.unavailable("no machine");
      yurtState.failed(why);
      // Unlike a failed boot (sandboxGone): Load is still there and may
      // bring one back, so this tab still watches the others; it only
      // stops saying it runs one, until a Load starts.
      stopAnnouncing();
      stopAnnouncing = () => {};
      announced = false;
    }
    if (msg.type === "linux-remark") {
      const note = byId("linux-remark");
      byId("linux-remark-text").textContent = msg.remark;
      note.hidden = false;
    }
    if (msg.type === "snapshot-captured") {
      finishCapture(
        document.documentElement.dataset,
        () => saveSnapshot(msg.blob, msg.ms),
        endBoot,
        fail,
      );
    }
    if (msg.type === "yurt-reply") {
      const waiter = pending.get(msg.req);
      pending.delete(msg.req);
      if (waiter === undefined) return;
      if (msg.ok) waiter.resolve(msg.value);
      else waiter.reject(new Error(msg.error ?? "yurt request failed"));
    }
    if (msg.type === "network-status") networkControls?.show(msg.status);
    if (msg.type === "network-token") {
      networkControls?.asked();
      answerTokenRequest(
        worker,
        relayPromise,
        () => byId("network-human"),
        msg.req,
        (error) => networkControls?.answered(error),
      );
    }
    if (msg.type === "cell-stream") notebook.stream(msg.id, msg.chunk);
    if (msg.type === "cell-result") notebook.result(msg.id, msg.result);
    if (msg.type === "cell-error") notebook.error(msg.id, msg.message);
  };
  worker.onerror = (event) => {
    const message = event.message || "coordinator worker failed";
    endBoot(message);
    fail(message);
    yurtState.failed(message);
    sandboxGone();
    // Nothing will answer them now.
    for (const waiter of pending.values()) waiter.reject(new Error(message));
    pending.clear();
    installs?.failAll(message);
    // A seal in progress ends with it, so the agent's run can finish.
    suspendAnswer?.(message);
    saveLost();
  };
  for (
    const [id, command] of [
      ["try-python", TRY_PYTHON],
      ["try-pandas", TRY_PANDAS],
    ]
  ) {
    byId(id).onclick = () => {
      // What it types shows in the terminal, whichever tab is up.
      byId("tab-terminal").click();
      // pip needs the network; its first lookup waits for the relay.
      const network = byId("network-toggle");
      if (
        command === TRY_PANDAS &&
        network.getAttribute("aria-pressed") !== "true"
      ) network.click();
      terminals.type(`${command}\r`);
    };
  }
  // pip needs the sandbox's own network, which not every page has, and
  // more memory than a phone or a tablet gives a tab.
  void relayPromise.then((relay) =>
    byId("try-pandas").hidden = !PANDAS_PUBLISHED || relay === undefined ||
      smallDevice
  );
  status.progress("booting");
  rememberBooting("booting");
  // On the slim image the coordinator installs the newest complete Python
  // set before Jupyter; a tablet's session, and a phone's, is the shell
  // (with the snapshot's python) alone, and the desktop app's sandbox
  // needs no page to install anything.
  void Promise.all([pinsPromise, relayPromise]).then(([pins, relay]) => {
    const networkOn = relay !== undefined &&
      networkWanted(pageSessionStorage() ?? undefined, ownReload);
    // `?snapshot=capture&packages=a,b` (scripts/snapshot-local.ts): a
    // name pkg would refuse fails the capture before it starts.
    let extra: string[] | undefined;
    try {
      extra = capturing
        ? capturePackages(new URL(location.href).searchParams.get("packages"))
        : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(message);
      endBoot(message);
      return;
    }
    const asked = new URL(location.href).searchParams.get("snapshot");
    if (asked !== null && asked !== "0" && snapshotMode() === undefined) {
      console.warn(
        `[snapshot] ?snapshot=${asked} is not 0, 1, capture, capture-tablet, capture-go, capture-playwright, capture-rust or an uploaded snapshot's 40-digit commit sha; booting the image`,
      );
    }
    // `?snapshot=0` boots the slim image over its chunks when the pins name
    // its index: this page fetches them for the kernel's worker.
    const chunkIndex = pins?.browserImage?.chunkIndex;
    const chunkPort = desktop === undefined && snapshotMode() === undefined &&
        isChunkIndexPin(chunkIndex)
      ? serveImageChunks(chunkIndex, () =>
        status.notice(
          "this site was updated since the page loaded: reload to keep reading the machine's files",
          { error: true },
        ))
      : undefined;
    worker.postMessage({
      type: "start",
      saved,
      chunkPort,
      cdpBridge: cdpRelay !== undefined,
      // Only the agent's sandbox is sealed; the shell's never reads that seal.
      resumeSession: agentOnly && savedAgentChat(),
      dropSession: agentOnly && !savedAgentChat(),
      cols: term.cols,
      rows: term.rows,
      isolated: globalThis.crossOriginIsolated === true,
      kernelPorts,
      desktopToken: desktop?.token,
      apiToken: desktop?.apiToken,
      noJupyter: noPython || agentOnly,
      // A capture installs its kind's Python: the set (desktop), python
      // alone (tablet) -- or Go's go package (go), node (playwright).
      python: desktop !== undefined || pins === undefined
        ? undefined
        : capturing
        ? kind === "desktop"
          ? pythonInstallRequest(pins)
          : kind === "tablet"
          ? tabletPythonRequest(pins)
          : kind === "go"
          ? goSetRequest(pins)
          : kind === "playwright"
          ? playwrightSetRequest(pins)
          : kind === "rust"
          ? rustSetRequest(pins)
          : undefined
        : noPython || agentOnly
        ? undefined
        : pythonInstallRequest(pins),
      // A tablet or phone installs no Python, but its snapshot holds
      // python: the live index is asked about that for the snapshot's
      // check; Go's
      // snapshot likewise holds the go package.
      snapshotPython: capturing || pins === undefined
        ? undefined
        : kind === "tablet"
        ? tabletPythonRequest(pins)
        : kind === "go"
        ? goSetRequest(pins)
        : kind === "playwright"
        ? playwrightSetRequest(pins)
        : kind === "rust"
        ? rustSetRequest(pins)
        : undefined,
      // Go's page (and Rust's) installs it itself when its snapshot cannot be restored
      // (src/go_fallback.ts).
      goFallback: (kind === "go" || kind === "rust") && !capturing &&
          desktop === undefined && pins !== undefined
        ? kind === "go" ? goSetRequest(pins) : rustSetRequest(pins)
        : undefined,
      snapshotKind: kind,
      tablet: smallDevice,
      appleMobile: appleMobile(),
      platform,
      // Every kernel keeps 1 GiB but a phone's on `?memory=512m`.
      fullKernelMemory: fullKernelMemory(platform, memoryParam()),
      snapshot: snapshotMode(),
      snapshotId: uploadedSnapshotId(),
      capturePackages: extra,
      networkRelay: relay?.relay,
      networkPorts: relay?.ports,
      networkPrivateNets: relay?.privateNets,
      networkOn,
    }, chunkPort === undefined ? [] : [chunkPort]);
    if (relay !== undefined) {
      networkControls = wireNetworkToggle(
        {
          toggle: byId("network-toggle") as HTMLButtonElement,
          open: byId("network-open"),
          cut: byId("network-cut") as HTMLButtonElement,
          note: byId("network-note"),
          failure: {
            line: byId("network-failure"),
            text: byId("network-failure-text"),
            retry: byId("network-retry") as HTMLButtonElement,
          },
          offer: {
            line: byId("network-offer"),
            turnOn: byId("network-turn-on") as HTMLButtonElement,
            explain: byId("network-explain") as HTMLButtonElement,
          },
        },
        networkOn,
        (message) => worker.postMessage(message),
      );
    }
  });
}

/** The bar's More: what is needed less often, on a line of its own. */
function wireMore(): void {
  const toggle = byId("more-toggle");
  const tools = byId("more-tools");
  const show = (open: boolean) => {
    tools.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => show(tools.hidden));
  // On the document: opening leaves the focus on More, or on nothing in
  // Safari, which does not focus a clicked button. Escape anywhere else, the
  // terminal's above all, is not More's.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || tools.hidden) return;
    const at = event.target as Node;
    if (at !== document.body && at !== toggle && !tools.contains(at)) return;
    show(false);
    toggle.focus();
  });
}

/** The page restores its device's sealed sandbox by default
 * (src/snapshot_pin.ts SNAPSHOT_KINDS), booting the image when it
 * cannot; `?snapshot=0` boots the image. `?snapshot=<id>` restores an
 * uploaded one (src/snapshot_source.ts); `?snapshot=capture`,
 * `capture-tablet`, `capture-go`, `capture-playwright` and `capture-rust`
 * make one of each kind. */
function snapshotMode(): "restore" | "capture" | undefined {
  const value = snapshotParam();
  if (value === null || value === "1" || isUploadedSnapshotId(value)) {
    return "restore";
  }
  // A server's page ships nothing of Playwright's to capture with.
  const kind = captureKindOf(value);
  if (kind !== undefined && !(SERVER_PAGE && kind === "playwright")) {
    return "capture";
  }
  return undefined;
}

function snapshotParam(): string | null {
  return new URL(location.href).searchParams.get("snapshot");
}

/** `?snapshot=<id>`: the uploaded snapshot to restore instead of the
 * pinned one (src/snapshot_source.ts), a commit sha and nothing else. */
function uploadedSnapshotId(): string | undefined {
  const value = new URL(location.href).searchParams.get("snapshot");
  return isUploadedSnapshotId(value) ? value! : undefined;
}

/** `?snapshot=capture`'s result, saved as a download. */
function saveSnapshot(blob: Blob, ms: number): void {
  console.log(`[snapshot] sealed and encoded in ${ms} ms: ${blob.size} bytes`);
  downloadBlob(blob, "sandbox.seal.zip");
}

/** `blob` handed to the browser as a download named `name`. */
function downloadBlob(blob: Blob, name: string): void {
  saveDownload(
    {
      createObjectURL: (file) => URL.createObjectURL(file),
      revokeObjectURL: (url) => URL.revokeObjectURL(url),
      click(href, name) {
        const link = document.createElement("a");
        link.href = href;
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
      },
      later: (run, ms) => setTimeout(run, ms),
    },
    blob,
    name,
  );
}

/** The "Save sandbox" and "Load sandbox" controls (src/sandbox_file.ts):
 * one at a time, both disabled meanwhile; the outcome lands in the status
 * line, and on `<html>` (`data-sandbox-file`, `data-sandbox-file-done`)
 * for the acceptance test. */
function wireSandboxFile(status: StatusLine): void {
  const save = byId("save-sandbox") as HTMLButtonElement;
  const keep = byId("save-machine") as HTMLButtonElement;
  /** The Save in flight keeps its file in the browser, not in a download. */
  let keeping = false;
  /** Asked before the tab closes or reloads while a Save is on its way: the
   * browser still holds the machine saved before, and Continue would open
   * that one. (iOS never asks; the notice says it there.) */
  const holdTab = (event: BeforeUnloadEvent) => {
    // The page's own reload was asked about already.
    if (!reloading) event.preventDefault();
  };
  /** A Save on its way, on the button too: the status line is easy to miss. */
  const showSaving = (on: boolean) => {
    keep.textContent = on ? "Saving…" : "Save";
    keep.setAttribute("aria-busy", String(on));
    if (on) addEventListener("beforeunload", holdTab);
    else removeEventListener("beforeunload", holdTab);
  };
  /** How that went: why it did not, or undefined. */
  let kept: Promise<string | undefined> | undefined;
  /** The sandbox's worker failed meanwhile: a store that still ends well
   * does not replace what the page says of that. */
  let lost = false;
  saveLost = () => {
    showSaving(false);
    lost = true;
  };
  const load = byId("load-sandbox") as HTMLButtonElement;
  const input = byId("load-input") as HTMLInputElement;
  const mark = document.documentElement.dataset;
  /** A Save or a Load is in flight: one at a time. */
  let inFlight = false;
  // Save needs a running sandbox; Load does not (after a failed one it is
  // the way back).
  const render = () => {
    // Not before Continue is over, either: until then the page does not know
    // whether the saved machine is the one that runs.
    save.disabled = keep.disabled = inFlight || continuing !== undefined ||
      !yurtState.isRunning();
    load.disabled = inFlight;
  };
  yurtState.onChange(render);
  const busy = (on: boolean) => {
    inFlight = on;
    mark.sandboxFile = on ? "busy" : "idle";
    render();
  };
  keep.addEventListener("click", async () => {
    if (sandboxFile === undefined || keep.disabled) return;
    busy(true);
    // Another tab's, or one from before a New machine: not lost unasked.
    let question: string | undefined;
    try {
      const other = await answered(keptMachine(), 5_000);
      if (other !== undefined && other.savedAt !== ownMachine) {
        question =
          `Replace the machine you saved on ${savedWhen(other.savedAt)}? ` +
          "This browser keeps one.";
      }
    } catch {
      question = "This page could not check whether this browser already " +
        "keeps a machine. Save this one, in place of any other?";
    }
    if (question !== undefined && !confirm(question)) {
      busy(false);
      return;
    }
    keeping = true;
    lost = false;
    showSaving(true);
    status.notice("saving this machine: keep this tab open", {
      waiting: true,
    });
    sandboxFile({ type: "sandbox-save" });
  });
  /** Keep a Save's file in the browser; why it could not, or undefined. */
  const keepFile = async (file: Blob): Promise<string | undefined> => {
    try {
      const pins = await fetchSitePins();
      if (pins === undefined) throw new Error("this page's build is unknown");
      const savedAt = Date.now();
      await keepMachine({ file, savedAt, build: snapshotIdentity(pins) });
      ownMachine = savedAt;
      // Asks the browser not to clear it when space runs out.
      void navigator.storage?.persist?.().catch(() => {});
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  save.addEventListener("click", () => {
    if (sandboxFile === undefined || save.disabled) return;
    busy(true);
    status.notice("saving the machine");
    sandboxFile({ type: "sandbox-save" });
  });
  load.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    input.value = "";
    if (file === undefined || sandboxFile === undefined || load.disabled) {
      return;
    }
    busy(true);
    status.notice(`checking ${file.name}`);
    sandboxFile({ type: "sandbox-load", file });
  });
  sandboxFileHeard = (message) => {
    if (message.type === "sandbox-waiting") {
      status.notice(
        "will save once the machine has started: keep this tab open",
        { waiting: true },
      );
      return;
    }
    if (message.type === "sandbox-saved") {
      console.log(
        `[sandbox] saved ${message.name}: ${message.blob.size} bytes`,
      );
      // Signed for this tab alone, it would take the place of one that opens.
      if (keeping && message.keyScope === "session") {
        kept = Promise.resolve("this browser keeps no data for this site");
      } else if (keeping) {
        const storing = kept = keepFile(message.blob);
        // Safe from here on: Jupyter alone takes seconds more to come back.
        void storing.then((unkept) => {
          if (unkept !== undefined || lost || kept !== storing) return;
          showSaving(false);
          status.notice(
            "saved in this browser. Resuming the machine",
            { waiting: true },
          );
        });
      } else downloadBlob(message.blob, message.name);
      return;
    }
    if (message.type !== "sandbox-done") return;
    if (keeping && message.action === "save") {
      keeping = false;
      const stored = kept;
      kept = undefined;
      void (async () => {
        const unkept = await stored;
        // It was kept, but what runs now is a fresh one.
        if (message.outcome === "fresh") ownMachine = undefined;
        const failed = message.saved === true && unkept !== undefined;
        const ok = sandboxFileOk(message) && !failed;
        showSaving(false);
        mark.sandboxFileDone = JSON.stringify({
          ...message,
          kept: message.saved === true && !failed,
        });
        busy(false);
        status.notice(
          failed
            ? `not saved: ${unkept}. More has Save to a file`
            : ok
            ? "saved in this browser: Continue opens it next time"
            : `${message.saved === true ? "save" : "not saved"}: ${
              message.why ?? "failed"
            }`,
          { error: !ok },
        );
      })();
      return;
    }
    if (message.action === "load" && message.outcome !== "refused") {
      ownMachine = message.outcome === "restored" ? continuing : undefined;
    }
    // A refused Load says nothing of a Continue that still runs; one that
    // was itself refused is over at `sandbox-fresh`.
    if (message.outcome !== "refused") continuing = undefined;
    const ok = sandboxFileOk(message);
    console.log(
      `[sandbox] ${message.action} ${message.outcome} in ${message.ms} ms${
        message.why === undefined ? "" : `: ${message.why}`
      }`,
    );
    mark.sandboxFileDone = JSON.stringify(message);
    busy(false);
    const what = message.action === "save"
      ? "save to a file"
      : "open a saved file";
    status.notice(
      ok
        ? message.action === "load"
          ? "saved file opened"
          : message.keyScope === "session"
          ? "machine saved; this browser keeps no data for this site, so the file opens only in this tab, until it is reloaded or closed"
          : "machine saved; the file opens only in this browser, until this site gets a new version of Yurt"
        : `${what}: ${message.why ?? "failed"}${
          message.outcome === "refused" && message.action === "load"
            ? " (nothing changed)"
            : ""
        }`,
      { error: !ok },
    );
  };
}

/** The page's Save keeps the machine in this browser: the in-tab one, with the
 * Python the start screen's Continue starts on. */
const keepsMachine = () => sandboxFile !== undefined && env === "python";

/** The start screen's two ways in, once this browser keeps a machine: Continue
 * it, or start a new one. One that another build of the page saved is named,
 * not offered: this one cannot open it. */
function offerSaved(
  machine: SavedMachine | undefined,
  pins: Awaited<ReturnType<typeof fetchSitePins>>,
  open: (machine: SavedMachine) => void,
): void {
  if (machine === undefined || pins === undefined) return;
  const note = byId("saved-note");
  note.hidden = false;
  const when = savedWhen(machine.savedAt);
  if (!sameBuild(machine.build, snapshotIdentity(pins))) {
    note.textContent =
      `The machine you saved on ${when} was made by another version of this ` +
      "page, which this one can't open.";
    return;
  }
  note.textContent = `Your files and packages, as saved on ${when}.`;
  // Not a first visit, and the machine has what it was saved with.
  byId("start-ready").hidden = true;
  byId("first-visit-note").hidden = true;
  const button = byId("continue-saved") as HTMLButtonElement;
  button.hidden = false;
  byId("start-sandbox").textContent = "New machine";
  button.addEventListener("click", () => open(machine), { once: true });
}

/** The "Download home" control: `yurt.fs.export()` in a process of its
 * own, so a stuck foreground command does not cost the session's files
 * (#81). Shown once the sandbox runs; disabled while an export is in
 * flight; a failure lands in the status line. */
function wireExportHome(status: StatusLine): void {
  const button = byId("export-home") as HTMLButtonElement;
  let exporting = false;
  const render = () => button.disabled = exporting || !yurtState.isRunning();
  yurtState.onChange(render);
  button.addEventListener("click", async () => {
    const yurt = (globalThis as { yurt?: Yurt }).yurt;
    if (yurt === undefined || button.disabled) return;
    exporting = true;
    render();
    try {
      await yurt.fs.export();
    } catch (error) {
      status.notice(
        `download home failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { error: true },
      );
    } finally {
      exporting = false;
      render();
    }
  });
}

/** The "Upload" control and a drop on the terminal: files from this device
 * into /home/user (src/upload.ts). Works once the sandbox runs; progress
 * and failures land in the status line. */
function wireUpload(status: StatusLine): void {
  const button = byId("upload-files") as HTMLButtonElement;
  const input = byId("upload-input") as HTMLInputElement;
  // One upload at a time, from the button or a drop.
  let busy = false;
  const render = () => button.disabled = busy || !yurtState.isRunning();
  yurtState.onChange(render);
  const upload = async (files: FileList | null) => {
    const yurt = (globalThis as { yurt?: Yurt }).yurt;
    if (yurt === undefined || files === null || files.length === 0) return;
    if (yurt.status !== "running") {
      status.notice("upload: the machine is not running", { error: true });
      return;
    }
    if (busy) {
      status.notice("upload: another upload is still running", {
        error: true,
      });
      return;
    }
    busy = true;
    render();
    try {
      const written = await uploadFiles(
        yurt,
        Array.from(files),
        (message) => status.notice(message),
      );
      status.notice(
        written.length === 1
          ? `uploaded ${written[0]}`
          : `uploaded ${written.length} files to ${UPLOAD_DIR}`,
      );
    } catch (error) {
      status.notice(error instanceof Error ? error.message : String(error), {
        error: true,
      });
    } finally {
      busy = false;
      render();
      input.value = "";
    }
  };
  button.addEventListener("click", () => input.click());
  input.addEventListener("change", () => upload(input.files));
  const target = byId("term-wrap");
  target.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  target.addEventListener("drop", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    upload(event.dataTransfer.files);
  });
}

/** Install pandas with pip, over the sandbox's own network. */
async function pipInstallPandas() {
  const { yurt } = globalThis as unknown as { yurt: Yurt };
  // The image's pip asks once, and the relay may not answer at first: the
  // page is still proving that a person uses it, or just changed networks.
  const result = await yurt.exec(`${TRY_PANDAS} --retries 3`, {
    timeoutMs: 5 * 60_000,
  });
  if ("code" in result && result.code === 0) return;
  // What pip says when it could read no index at all.
  if (/\(from versions: none\)/.test(result.stderr)) {
    throw new Error(
      "pandas is not installed: the network did not answer. " +
        "Press Install to try again.",
    );
  }
  const cause = result.stderr.split("\n").find((line) => /^ERROR/.test(line));
  throw new Error(
    `${TRY_PANDAS} failed: ${cause ?? "it did not finish"}`,
  );
}

/** The "Packages" control: the repository's packages, each with an
 * Install (src/packages.ts), and pandas from pip, but not on a `smallDevice`:
 * its install took the page to 2.5 GB, and an iPhone closed the tab. One
 * install at a time; progress and the outcome land in the panel's own status
 * line. */
function wirePackages(smallDevice: boolean): void {
  const toggle = byId("packages-toggle") as HTMLButtonElement;
  const panel = byId("packages");
  const search = byId("packages-search") as HTMLInputElement;
  const state = byId("packages-state");
  const libraries = byId("packages-libraries") as HTMLDetailsElement;
  const network = byId("network-toggle") as HTMLButtonElement;
  // Its own line: the terminal's status is rewritten by the boot (Jupyter
  // starts after the shell), which would bury an install's outcome.
  const status = byId("packages-status");
  // Its own line, so it never replaces an install's outcome; gone with the
  // next read that works.
  const installedError = byId("packages-installed-error");
  // Truly empty (not the markup's whitespace), so they collapse (:empty).
  status.textContent = installedError.textContent = "";
  let catalog: Awaited<ReturnType<typeof loadCatalog>> | undefined;
  // What the image has outside pkg: not listed (the remark above the
  // terminal names the tools, src/linux_remark.ts).
  let inImage: ReadonlySet<string> = new Set();
  const rows = new Map<
    string,
    {
      row: HTMLElement;
      button: HTMLButtonElement;
      done: HTMLElement;
      /** Why this device does not install it. */
      refused: string | undefined;
    }
  >();
  let busy = false;
  /** What this panel is installing, and what it installed: these rows stay
   * where they were pressed. */
  let installing: string | undefined;
  const pressed = new Set<string>();
  // pip's, so not in pkg's list.
  let hasPandas = false;
  // The sandbox stopped answering (src/install_request.ts): the panel
  // keeps that failure, with its reload note, and installs nothing more.
  let stopped = false;
  const networkOff = () => network.getAttribute("aria-pressed") !== "true";
  const fill = (list: Element, names: string[]) => {
    const want = names.map((name) => rows.get(name)!.row);
    // Only on a change: a row put back loses the keyboard's focus.
    if (
      want.length !== list.children.length ||
      want.some((row, at) => row !== list.children[at])
    ) list.replaceChildren(...want);
  };
  renderInstalled = (known) => {
    if (rows.size === 0) return;
    const installed = new Set(known);
    if (hasPandas) installed.add(PANDAS);
    // pandas needs pip, memory, and a page that has a network to turn on.
    const names = [...rows.keys()].filter((name) =>
      name !== PANDAS || hasPandas ||
      (!smallDevice && !network.hidden &&
        (known.has("pip") || inImage.has("pip")))
    );
    const groups = groupPackages(
      names,
      installed,
      inImage,
      search.value,
      pressed,
    );
    fill(byId("packages-programs"), groups.programs);
    fill(libraries.querySelector("ul")!, groups.libraries);
    libraries.hidden = groups.libraries.length === 0;
    fill(byId("packages-installed").querySelector("ul")!, groups.installed);
    byId("packages-installed").hidden = groups.installed.length === 0;
    state.textContent = Object.values(groups).flat().length === 0
      ? "No package matches."
      : "";
    for (const [name, { button, done, refused }] of rows) {
      done.hidden =
        !(button.hidden = installed.has(name) || refused !== undefined);
      done.textContent = installed.has(name) ? "Installed" : refused ?? "";
      button.disabled = busy || stopped;
      button.textContent = name === installing ? "Installing" : "Install";
      button.setAttribute("aria-label", `${button.textContent} ${name}`);
    }
    const note = rows.get(PANDAS)?.row.querySelector<HTMLElement>(".needs");
    if (note) note.hidden = hasPandas || !networkOff();
  };
  showInstalledNote = (note) => installedError.textContent = note;
  search.addEventListener("input", () => {
    libraries.open = search.value.trim() !== "";
    installedPanel.render();
  });
  new MutationObserver(() => installedPanel.render()).observe(network, {
    attributeFilter: ["aria-pressed", "hidden"],
  });
  const install = async (name: string) => {
    if (packageInstall === undefined || busy || stopped) return;
    if (name === PANDAS && networkOff()) network.click();
    busy = true;
    installing = name;
    pressed.add(name);
    panel.dataset.install = "running";
    // The button goes once it is installed; the outcome is told here.
    status.textContent = `Installing ${name}`;
    status.focus({ preventScroll: true });
    installedPanel.render();
    const started = installedPanel.installStarted();
    try {
      if (name === PANDAS) {
        status.textContent = "Installing pandas. It can take a minute or two.";
        await pipInstallPandas();
        hasPandas = true;
      } else {
        const output = await packageInstall(
          name,
          (message) => status.textContent = message,
        );
        // Marked now; the coordinator's read of pkg's installed list, which
        // follows, replaces the guess.
        installedPanel.installed(started, plannedInstalls(output, name));
      }
      status.textContent = installedMessage(name);
      panel.dataset.install = "done";
    } catch (error) {
      status.textContent = error instanceof Error
        ? error.message
        : String(error);
      panel.dataset.install = "failed";
      stopped = error instanceof InstallsStopped;
    } finally {
      busy = false;
      installing = undefined;
      installedPanel.render();
    }
  };
  lookForPandas = (gone) => {
    if (gone) hasPandas = false;
    if (gone || busy || panel.hidden) return;
    const { yurt } = globalThis as unknown as { yurt: Yurt };
    yurt.exec("ls -d /home/user/.local/lib/python3.*/site-packages/pandas")
      .then((found) => {
        hasPandas = "code" in found && found.code === 0;
        installedPanel.render();
      })
      .catch((error) => console.warn(`Packages: ${error}`));
  };
  let loading = false;
  const show = async () => {
    installedPanel.opened();
    if (catalog !== undefined || loading) return;
    loading = true;
    const yurt = (globalThis as unknown as { yurt: Yurt }).yurt;
    try {
      // Images before the modular base image have no `pkg` to install with.
      const image = await yurt.exec(
        `command -v pkg >/dev/null && command -v sudo >/dev/null && test -r ${TRUSTED_REPOS_PATH}`,
      );
      if (!("code" in image) || image.code !== 0) {
        state.textContent =
          "This sandbox's image has no pkg (or no sudo for it), so it cannot install packages.";
        return;
      }
      catalog = await loadCatalog();
    } catch (error) {
      state.textContent = `could not load the package list: ${
        error instanceof Error ? error.message : String(error)
      }`;
      return;
    } finally {
      loading = false;
    }
    const offered: { name: string; version: string; size: number }[] = [
      ...catalogRows(catalog),
      { name: PANDAS, version: "", size: 12_000_000 },
    ];
    try {
      inImage = await packagesInImage(
        [...catalog.metadata.keys()],
        (cmd) => yurt.exec(cmd),
      );
    } catch (error) {
      // Only what is listed depends on it: list everything, and pkg says
      // why an install over the image's own files is refused.
      console.warn(`Packages: every package listed: ${error}`);
    }
    const listed = catalog;
    /** `name` and what it brings along. */
    const brings = (name: string) =>
      relayedInstallPlan(listed, name, new Set()).map((r) => r.name);
    for (const { name, version, size } of offered) {
      const info = PACKAGE_INFO.get(name);
      const row = document.createElement("li");
      row.dataset.package = name;
      const text = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = name;
      text.append(title);
      const say = (words: string) => {
        const small = document.createElement("small");
        small.textContent = words;
        text.append(" ", small);
        return small;
      };
      say(`${version} ${formatBytes(size)}`.trim());
      if (info) text.append(document.createElement("br"), info.about);
      if (info?.command) say(`(type ${info.command})`);
      if (name === PANDAS) {
        const needs = say("Needs the network: Install turns it on.");
        needs.className = "needs";
        needs.prepend(document.createElement("br"));
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = "bar-action";
      button.textContent = "Install";
      button.setAttribute("aria-label", `Install ${name}`);
      button.dataset.package = name;
      button.addEventListener("click", () => install(name));
      const done = document.createElement("span");
      row.append(text, button, done);
      const refused = sizeRefusal(size) !== undefined
        ? `Too big for a ${deviceClass()}`
        : clangRefusal(brings(name), appleMobile()) !== undefined
        ? name === "clang"
          ? "Needs a computer or an Android phone"
          : "Needs a computer"
        : undefined;
      rows.set(name, { row, button, done, refused });
    }
    installedPanel.render();
  };
  toggle.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) void show();
  });
}

async function runPage(): Promise<void> {
  // The platform first, before anything is fetched: a URL without one
  // gains the device's (`?platform=phone|tablet|desktop`), so it says which
  // snapshot this page restores; one written by hand is kept, and run as
  // far as this device can.
  const chosen = choosePlatform(
    deviceClass(),
    new URL(location.href).searchParams.get("platform"),
  );
  platform = chosen.platform;
  document.documentElement.dataset.platform = platform;
  if (chosen.redirect) {
    history.replaceState(
      history.state,
      "",
      withPlatform(location.href, platform),
    );
  }
  const notes: string[] = [];
  if (chosen.note !== undefined) notes.push(chosen.note);
  const showNotes = () => {
    if (notes.length === 0) return;
    // Text nodes only; the one name a note may carry as a link is the
    // extension's zip (src/playwright_demo.ts BRIDGE_ZIP), made here.
    const text = byId("platform-note-text");
    text.replaceChildren();
    notes.join(". ").split(BRIDGE_ZIP).forEach((part, at) => {
      if (at > 0) {
        const link = document.createElement("a");
        link.href = `./${BRIDGE_ZIP}`;
        link.download = "";
        link.textContent = BRIDGE_ZIP;
        text.append(link);
      }
      text.append(document.createTextNode(part));
    });
    byId("platform-note").hidden = false;
  };
  showNotes();
  watchNetwork(byId("net"));
  // One writer for #status: the boot's progress must not bury the outcome
  // of a Download home or an Upload (src/status_line.ts).
  const status = createStatusLine(byId("status"));
  wireExportHome(status);
  wireUpload(status);
  wireSandboxFile(status);
  // The desktop app runs the sandbox natively; only the in-tab kernel needs
  // cross-origin isolation, and a page served without it cannot boot at all
  // and goes to the explanation.
  const desktop = await desktopInfo();
  switchSandboxes(desktop);
  // The page's own claim is about the tab; the desktop app's sandbox is on
  // this machine and on the network, and the header should say which.
  if (desktop !== undefined) {
    byId("lead").textContent =
      "A Linux machine running natively on this computer, shown in this tab, " +
      "with network access.";
    byId("privacy-short").textContent =
      "The machine runs on this computer, in the Yurt app, not on a server. " +
      "It has the network, so a program in it can reach other sites " +
      "directly. If you choose an OpenRouter model for the agent, your task " +
      "and what the agent sees go to OpenRouter. The app counts no page views.";
    byId("start-ready").textContent = "Python and Jupyter are ready to use.";
    byId("first-visit-note").textContent =
      "It runs on this computer, in the Yurt app.";
  }
  // Go or Python (`?env=`), once it is known whether this is the desktop
  // app: a desktop browser's choice only, on a site that pins Go's
  // snapshot, and never a capture's (each makes its own kind).
  const askedEnv = new URL(location.href).searchParams.get("env");
  const chosenEnv = chooseEnv(platform, askedEnv, {
    nativeApp: desktop !== undefined,
    goPinned: askedEnv?.toLowerCase() !== "go" ||
      (await fetchSitePins())?.goSnapshot !== undefined,
    rustPinned: askedEnv?.toLowerCase() !== "rust" ||
      (await fetchSitePins())?.rustSnapshot !== undefined,
    capturing: snapshotMode() === "capture",
    server: SERVER_PAGE,
  });
  env = chosenEnv.env;
  if (env === "rust") {
    rustDownloadMB = downloadMB(
      (await fetchSitePins())?.rustSnapshot,
      rustDownloadMB,
    );
  }
  // Whether the site pins Playwright's snapshot: asked now without waiting,
  // and waited for at the start, so choosing Playwright on the start screen
  // (after this load) restores it too.
  const playwrightPin: Promise<boolean> =
    desktop === undefined && platform === "desktop"
      ? fetchSitePins().then(
        (pins) => pins?.playwrightSnapshot !== undefined,
        () => false,
      )
      : Promise.resolve(false);
  if (env === "playwright") playwrightPinned = await playwrightPin;
  if (chosenEnv.note !== undefined) {
    notes.push(chosenEnv.note);
    showNotes();
  }
  if (desktop === undefined && isOldFirefox(navigator.userAgent)) {
    status.failure("this Firefox is too old");
    yurtState.failed("Firefox older than 150 is not supported");
    globalThis.location.replace("./unsupported.html#firefox");
    throw new Error("Firefox older than 150 is not supported");
  }
  if (desktop === undefined && globalThis.crossOriginIsolated !== true) {
    status.failure("need COOP/COEP");
    yurtState.failed("the page is not cross-origin isolated");
    globalThis.location.replace("./unsupported.html");
    throw new Error("not crossOriginIsolated");
  }
  // The cell is part of the workspace from the first screen, waiting for
  // the sandbox; its Run reaches the coordinator once there is one.
  const execute = { current: (_id: string, _code: string) => {} };
  const interruptCell = { current: (_id: string) => {} };
  const notebook = mountNotebook(
    byId("notebook"),
    (id, code) => execute.current(id, code),
    (id) => interruptCell.current(id),
  );
  // A tablet's home page gets the Linux shell, and an agent whose model
  // runs outside the tab (OpenRouter). Its sandbox restores the tablet's
  // snapshot, which holds no Jupyter: this cell would need ipykernel beside
  // the shell, and iPadOS refused new processes after ~13 while ipykernel
  // started. An in-tab model beside the sandbox crashed the iPad. Jupyter
  // runs on the Notebook and JupyterLab pages instead, each restoring the
  // desktop's snapshot in a sandbox of its own (src/lite_bridge.ts), as
  // do a phone's. The desktop app runs natively and
  // keeps everything.
  const device = platform;
  const shellOnly = desktop === undefined && device === "tablet";
  wirePackages(device !== "desktop");
  // Only the in-tab kernel has the memory problem; the desktop app's page
  // runs the sandbox natively. A tab the browser reloaded mid-boot gets no
  // sandbox unless `?start-anyway`. (A phone gets one: it restores the
  // tablet's snapshot.) Read (and clear) the boot memory
  // either way, so `?start-anyway` does not leave it for the next load.
  const cutOff = desktop === undefined ? cutOffBoot() : undefined;
  const refused = desktop === undefined &&
    !new URL(location.href).searchParams.has("start-anyway") &&
    cutOff !== undefined;
  // A capture in the tab on a phone or tablet page would never start its
  // install (shell-only, below) and wait forever (#356). The desktop app's
  // sandbox is native and has no such limit.
  const captureRefused = desktop === undefined &&
      snapshotMode() === "capture"
    ? captureRefusal(platform)
    : undefined;
  const phone = device === "phone";
  // A phone, like a tablet, restores the tablet's snapshot (python alone)
  // and starts no Jupyter: the page installs no Python set there. Its cell
  // is hidden, as a tablet's is; the phone note says python3 runs in the
  // terminal.
  const noPython = shellOnly || (desktop === undefined && phone);
  // Go's sandbox holds no Python: no Notebook or JupyterLab there.
  if (SERVER_PAGE) {
    // The operator's own image: no slim image beside it, and no snapshot.
    void fetchSitePins().then((pins) => {
      if (pins === undefined || pins.browserImage !== undefined) return;
      document.documentElement.dataset.ownImage = "";
      byId("start-ready").textContent = "Your own image, ready to use.";
      for (
        const part of document.querySelectorAll<HTMLElement>(
          "[data-stock-image]",
        )
      ) {
        part.hidden = true;
      }
    });
  }
  const applyEnv = () => {
    // The agent is off in the Playwright machine (it would drive the
    // browser): hidden too when the start screen switches to it. Only this
    // hide is undone on a switch back; the pane's own (no model on offer)
    // stays.
    const agent = byId("agent");
    if (env === "playwright" && !agent.hidden) {
      agent.hidden = true;
      agent.dataset.hiddenForPlaywright = "";
    } else if (env !== "playwright" && "hiddenForPlaywright" in agent.dataset) {
      agent.hidden = false;
      delete agent.dataset.hiddenForPlaywright;
    }
    if (!noPython) {
      byId("notebook").hidden = noPythonEnv();
    }
    for (const testid of ["choose-notebook", "choose-lab"]) {
      const link = document.querySelector<HTMLElement>(
        `[data-testid=${testid}]`,
      );
      if (link === null) continue;
      // An example goes whole, not its link alone.
      (link.closest<HTMLElement>("article") ?? link).hidden = noPythonEnv();
    }
  };
  applyEnv();
  if (noPython) byId("notebook").hidden = true;
  // The local agent (#140) drives the same sandbox through window.yurt; its
  // Run starts the sandbox the way the Start button does, and only then.
  // With the boot refused there is no sandbox to start, so the pane says
  // so instead of offering a Run that does nothing (#197).
  // Not on a self-hosted server's page: every model is on another host.
  // Asked before the page can start one, a start waits for that.
  let startAsked = false;
  let startNew = () => {
    startAsked = true;
  };
  if (!SERVER_PAGE) {
    void mountAgentPane(byId("agent"), {
      // The agent never drives a sandbox that can drive this browser.
      yurt: () => {
        if (env === "playwright") {
          throw new Error("the agent is off in the Playwright machine");
        }
        return (globalThis as unknown as { yurt: Yurt }).yurt;
      },
      start: () => startNew(),
      // Playwright's sandbox hides the pane (applyEnv) and its yurt() refuses;
      // no fixed note, so switching back to Python leaves a working pane.
      unavailable: refused || captureRefused !== undefined
        ? "no machine"
        : undefined,
      // Only the in-tab sandbox seals; `?suspend=0` keeps it running.
      reload: reloadOnPurpose,
      resumeRun: () => ownReload,
      suspend: !agentSeals(desktop)
        ? undefined
        : () => suspendSandbox?.() ?? Promise.resolve("no machine is running"),
      // A tablet or a phone: only models outside the tab (OpenRouter).
      remoteOnly: shellOnly || (desktop === undefined && phone),
      platform,
      leave: leaveOnPurpose,
    });
  }
  const start = document.getElementById("start");
  let playwrightNote: string | undefined;
  const begin = async (saved?: Blob) => {
    // The env the start uses: its snapshot pin, settled now.
    playwrightPinned = env === "playwright" && await playwrightPin;
    if (start) start.hidden = true;
    // Two sandboxes in one browser share the CPU (yurt-playground#84): say
    // so before this one boots, and answer the next tab that asks. The
    // desktop app's sandbox is native and one per launcher, so neither
    // applies there.
    let stopWatchingForAnotherSandbox = () => {};
    if (desktop === undefined) {
      const note = byId("another-tab-note");
      stopWatchingForAnotherSandbox = watchForAnotherSandbox(
        () => note.hidden = false,
        () => note.hidden = true,
      );
      stopAnnouncing = announceSandbox();
    }
    boot(
      notebook,
      execute,
      interruptCell,
      desktop,
      stopWatchingForAnotherSandbox,
      noPython || noPythonEnv(),
      status,
      device !== "desktop",
      saved,
    );
    // The agent's own tab gets no endpoint (boot), so no setup either.
    if (env === "playwright" && !agentOnlySandbox(desktop)) {
      const runtime = extensionRuntime();
      void setUpPlaywright(
        (globalThis as unknown as { yurt: Yurt }).yurt,
        {
          // A page another page opened can be scripted by it: never asks.
          openedByAnother: globalThis.opener !== null &&
            globalThis.opener !== undefined,
          extension: runtime !== undefined && bridgeAnswers(runtime),
          approval: runtime === undefined
            ? undefined
            : () => bridgeApproval(runtime),
          // One note, replaced as the setup goes.
          say: (text) => {
            const at = notes.indexOf(playwrightNote ?? "");
            if (at >= 0) notes[at] = text;
            else notes.push(text);
            playwrightNote = text;
            showNotes();
          },
        },
      );
    }
  };
  // What the examples offer here: Go and Rust once the site pins their
  // snapshots, and
  // Playwright in a Chromium browser, which its extension needs.
  if (desktop === undefined) sayWhatStarts();
  if (desktop === undefined && platform === "desktop") {
    for (const other of ["go", "rust", "playwright"] as const) {
      const link = document.querySelector<HTMLAnchorElement>(
        `[data-testid=env-${other}]`,
      );
      // The other settings of this URL stay; its section does not.
      if (link) link.href = withEnv(location.href.split("#")[0], other);
    }
    const playwright = document.getElementById("env-playwright");
    if (playwright) playwright.hidden = !/Chrome\//.test(navigator.userAgent);
    void fetchSitePins().then((pins) => {
      byId("env-go").hidden = pins?.goSnapshot === undefined;
      byId("env-rust").hidden = pins?.rustSnapshot === undefined;
    }).catch(() => {});
  }
  if (desktop === undefined) {
    if (device === "tablet") byId("mobile-note").hidden = false;
    if (refused) {
      status.failure("failed");
      showFailure("reloaded", cutOff);
      notebook.unavailable("no machine");
      yurtState.failed(`a previous boot was cut off at ${cutOff}`);
      return;
    }
    if (phone) byId("phone-note").hidden = false;
  }
  // The boot memory has been read (and cleared) by now; a test that plants
  // one for the next load must wait for this, or this load consumes it.
  document.documentElement.dataset.settled = "";
  // Only a reload frees what the browser refused (yurtos-kernel#2996).
  byId(MEMORY_REFUSED_RELOAD_ID).addEventListener(
    "click",
    () => location.reload(),
  );
  // A refused capture boots nothing; say why where
  // scripts/release-snapshot.ts and the reader look.
  if (captureRefused !== undefined) {
    markBootEnded(document.documentElement.dataset, true, captureRefused);
    status.failure("failed");
    showFailure("error", captureRefused);
    notebook.unavailable("no machine");
    yurtState.failed(captureRefused);
    return;
  }
  // The workspace opens with one action; `?start` (the old terminal page's
  // redirect, and the acceptance tests) skips it.
  if (start === null || new URL(location.href).searchParams.has("start")) {
    void begin();
    return;
  }
  const startButton = byId("start-sandbox") as HTMLButtonElement;
  let started = false;
  if (desktop === undefined && env === "python") {
    offerSaved(await machineToOffer(), await fetchSitePins(), (machine) => {
      if (started) return;
      started = true;
      continuing = machine.savedAt;
      void begin(machine.file);
    });
  }
  startNew = () => {
    if (started) return;
    started = true;
    void begin();
  };
  startButton.addEventListener("click", startNew);
  startButton.disabled = false;
  if (startAsked) startNew();
}

forgetChatOnRefresh();
// Back from OpenRouter's sign-in: its `#agent` first, before the sidebar
// reads the fragment to choose its tab.
restoreAfterSignIn();
mountSidebar();
mountTabs();
wireMore();
void runPage();
