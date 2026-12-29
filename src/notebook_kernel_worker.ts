/// <reference lib="deno.worker" />
/**
 * Coordinator for the suspend/resume notebook kernel (`yurt-snapshot` in
 * jupyterlite/yurt-kernel): one sealable CPython in the kernel, driven as a
 * Jupyter kernel from here.
 *
 * The guest is `python3-seal.wasm` — CPython relinked with Asyncify on
 * `yurt.syscall` (scripts/build-python-seal.sh) — running
 * `public/demo/cell_server.py`: it reads cells off its stdin and answers on
 * its stdout, one JSON frame per line, over a host pty in raw mode. This
 * worker speaks the Jupyter messaging protocol to the page (kernel_info,
 * execute_request → status/stream/execute_result/error/execute_reply) and
 * turns each execute_request into a frame for the guest. No ipykernel, no
 * ZMQ: the guest is one thread that is parked in read(2) between cells and
 * in write(2) whenever a cell prints, and either is a syscall the sandbox
 * seal can unwind it at.
 *
 * Suspend = `KernelHostInterface.sealSandbox` (the kernel's memory, with the
 * ramfs holding the staged Python stdlib, plus the guest's memory and its
 * unwound stack) written to IndexedDB, then the sandbox torn down. Resume =
 * `KernelHostInterface.restore` from that record: the guest re-issues the
 * syscall it was unwound at and carries on — mid-cell, into the same cell
 * output, because the cell's request header rides in the record too.
 *
 * Only what a cell needs is staged: python-seal's own library and NumPy, or
 * without a slim image the full image's stdlib (`stagedPath`). The ramfs lives
 * in the kernel's memory and every staged byte is copied on every seal. A
 * classic Worker like the playground's coordinator: `WorkerHost` parks on
 * `Atomics.wait`, which the window thread may not do.
 */
import {
  KernelHostInterface,
  pumpPtyMaster,
  type UserProcess,
} from "@yurt/kernel-host-interface-js";
import {
  bootPlayground,
  fetchPlaygroundBytes,
  loadPlaygroundKernel,
  playgroundPins,
  restorePlaygroundKernel,
  SLIM_IMAGE_PATH,
} from "./boot.ts";
import {
  browserArchiveCache,
  type Catalog,
  fetchRelease,
  installPackage,
  loadCatalog,
  PACKAGE_REPO_URL,
  packageRepoId,
  type PinnedRelease,
  resolveSet,
  TRUSTED_REPOS_PATH,
} from "./packages.ts";
import {
  recordedSeal,
  SEAL_PACKAGE,
  SEAL_WASM_PATH,
  sealId,
} from "./python_install.ts";
import { partsFetch, PYTHON_SEAL_NAME } from "./image_parts.ts";
import type { JupyterHeader, JupyterMessage } from "./jupyter_protocol.ts";
import type {
  JupyterChannel,
  JupyterRequestChannel,
} from "./jupyter_transport.ts";
import {
  isGuestMemoryRefusal,
  type MemoryRefusedMessage,
  memoryRefusedMessage,
  watchGuestMemoryRefusals,
} from "./memory_refused.ts";
import { installCoordinatorWorkerProxy } from "./page_worker_bridge.ts";
import { playgroundGuestPortIsDirect } from "./guest_port_policy.ts";
import {
  clearSnapshot,
  leaderOf,
  loadSnapshot,
  notebookKey,
  recordVerified,
  sealedUnderNewerIndex,
  sha256Hex,
  type StoredSnapshot,
  storeSnapshot,
  verifiedSetKey,
  verifiedUnder,
} from "./snapshot_store.ts";
import { splitGuestLine, takeLines } from "./notebook_frames.ts";
import {
  emptyTail,
  type OutputTail,
  rememberOutput,
  savedTail,
  tailToShow,
} from "./notebook_output_tail.ts";
import {
  cellIdOf,
  claims,
  maybeFrom,
  notebookOf,
  renameIn,
} from "./notebook_claim.ts";
import { interruptGroup } from "./notebook_interrupt.ts";
import { FrameSender } from "./notebook_send.ts";
import {
  sealNotebook,
  spawnNotebook,
  stageNotebook,
} from "./notebook_guest.ts";
import { decodeNotebookImage, usableNotebookImage } from "./notebook_image.ts";
import { posixTimeZone } from "./notebook_stage.ts";
import { fetchVerifiedSnapshot } from "./sandbox_snapshot.ts";
import { NOTEBOOK_IMAGE_NAME, pinnedPartDigests } from "./snapshot_pin.ts";
import type { Platform } from "./device.ts";
import { readYurtimgFile } from "./stage.ts";
import { workerPackageHost } from "./session_packages.ts";
import { sealBytes } from "./seal_bytes.ts";
import { claimSandbox } from "./tab_presence.ts";

installCoordinatorWorkerProxy(() => playgroundGuestPortIsDirect());

const GUEST_PATH = `./${PYTHON_SEAL_NAME}`;
const CELL_SERVER_PATH = "./demo/cell_server.py";
const SIGKILL = 9;
/** A cell that makes no syscall for this long cannot be sealed: the seal
 *  lands at the guest's next syscall, and a pure compute loop never makes
 *  one. Printing progress is what makes a long cell suspendable. */
const SEAL_DEADLINE_MS = 15_000;
/** While a cell runs the sandbox is sealed into IndexedDB this often, and
 *  once more when the cell finishes, so closing the tab loses at most this
 *  much of the cell (#109). The seal does not stop the cell: the leaders
 *  unwind at their next syscall and carry on. */
const DEFAULT_SEAL_EVERY_MS = 10_000;
const PROTOCOL_VERSION = "5.3";
/** Its own presence channel: the home page's sandbox may run alongside. */
const PRESENCE_CHANNEL = "yurt-notebook-snapshot";

export type NotebookKernelToWorker =
  | {
    type: "start";
    isolated: boolean;
    /** Seal this often while a cell runs; 0 disables. */
    sealEveryMs?: number;
    /** Give the kernel at least the default 1 GiB even under a small cap
     * (src/snapshot_bridge.ts asks for it on every device). */
    fullKernelMemory?: boolean;
    /** The path of the notebook the page shows: whose record this is. */
    notebook: string;
    /** What the kernel plans its memory as (src/device.ts
     * notebookPlanPlatform): a desktop's, or none. */
    platform?: Platform;
  }
  | {
    type: "jupyter-send";
    message: JupyterMessage;
    channel: JupyterRequestChannel;
  }
  | { type: "jupyter-restart" }
  /** The page renamed a notebook. */
  | { type: "notebook-renamed"; from: string; to: string }
  /** Seal, store, and tear the sandbox down. */
  | { type: "suspend" }
  /** Bring the stored sandbox back. */
  | { type: "resume" }
  /** Drop the stored image (the next start boots fresh). */
  | { type: "forget" };

export type SnapshotState =
  | { state: "booting" }
  /** The start or restart failed (the "error" message says why). A restart
   *  tries again, unless only a `reload` can help. */
  | { state: "failed"; reload: boolean }
  /** `notSuspended`: why the Suspend just asked for was refused. */
  | {
    state: "running";
    restoredFrom?: number;
    sealedAt?: number;
    notSuspended?: string;
  }
  /** A Suspend: waiting for the `cell` in progress to make a syscall, taking
   *  the `image` of an idle guest, or in the `store`. */
  | { state: "sealing"; step: "cell" | "image" | "store" }
  /** `notResumed`: why the Resume just asked for failed. */
  | {
    state: "suspended";
    sealedAt: number;
    bytes: number;
    ms: number;
    notResumed?: string;
  }
  | { state: "resuming" };

export type NotebookKernelFromWorker =
  | { type: "status"; text: string }
  | { type: "error"; message: string }
  | { type: "notebook-ready" }
  | { type: "jupyter-restarted" }
  | {
    type: "jupyter-message";
    message: JupyterMessage;
    channel: JupyterChannel;
  }
  | { type: "snapshot"; snapshot: SnapshotState }
  /** A restored sandbox is mid-cell: the notebook can re-run that cell to
   *  take the continuation (see `rebind`). */
  | {
    type: "pending-cell";
    code: string;
    executionCount: number;
    /** The path of the notebook the cell is in, if known. */
    notebook?: string;
    cellId?: string;
  }
  /** That cell finished (or died) before anyone re-ran it. `answerable`:
   *  a re-run of it is answered from the record (its output and count)
   *  rather than executed again -- the notebook should still run it to
   *  show that; not answerable (the guest died): re-running it would
   *  execute it, so the notebook must not. */
  | { type: "pending-cell-cleared"; answerable: boolean }
  /** The browser refused a process its memory: only a reload helps. */
  | MemoryRefusedMessage;

function post(message: NotebookKernelFromWorker): void {
  self.postMessage(message);
}

function status(text: string): void {
  post({ type: "status", text });
}

// ── The Jupyter side ────────────────────────────────────────────────────

type ExecuteRequest = {
  header: JupyterHeader;
  code: string;
  silent: boolean;
  storeHistory: boolean;
  /** The path of the notebook it is in, if it said. */
  notebook?: string;
  cellId?: string;
};

/** What a seal has to carry for the cells to continue where they were. */
type CellState = {
  executionCount: number;
  /** The cell the guest is running, if any. */
  current: ExecuteRequest | undefined;
  /** Cells queued behind it, in order. */
  queued: ExecuteRequest[];
  /** The tail of the guest's output that has no newline yet. */
  partial: Uint8Array[];
  /** The guest's cell server marks its frames (src/notebook_frames.ts). */
  marksFrames: boolean;
  /** The guest's cell server says when it has a cell, and whether it has said
   *  so of the current one: only then does it heed an interrupt. */
  tellsStart: boolean;
  started: boolean;
  /** What the current cell has produced so far (bounded), replayed into the
   *  cell a reopened notebook re-runs to take the continuation. */
  outputTail: OutputTail;
  /** The error the cell raised, if any: what its execute_reply reports. */
  error: { ename: string; evalue: string; traceback: string[] } | undefined;
};

const cells: CellState = {
  executionCount: 0,
  current: undefined,
  queued: [],
  partial: [],
  marksFrames: false,
  tellsStart: false,
  started: false,
  outputTail: emptyTail(),
  error: undefined,
};

/** Set when a restore brought back a cell in progress whose notebook is
 *  gone (a reopened page): the next execute_request for the same code from
 *  the same notebook is bound to that cell rather than run again. */
let rebindPending = false;

/** The pending cell finished before anyone re-ran it. The plugin is told,
 *  but its re-run may already be on the way: an execute_request for this
 *  code that arrives next is answered from the record -- what the cell
 *  printed and its count -- rather than run a second time. */
let completedPending:
  | {
    code: string;
    notebook?: string;
    executionCount: number;
    outputTail: OutputTail;
    error: { ename: string; evalue: string; traceback: string[] } | undefined;
  }
  | undefined;

/** The claim a reopened notebook could still take is gone. */
function clearRebind(
  finished?: {
    executionCount: number;
    error: { ename: string; evalue: string; traceback: string[] } | undefined;
  },
): void {
  if (!rebindPending) return;
  rebindPending = false;
  if (finished !== undefined && cells.current !== undefined) {
    completedPending = {
      code: cells.current.code,
      notebook: cells.current.notebook,
      executionCount: finished.executionCount,
      outputTail: cells.outputTail,
      error: finished.error,
    };
  }
  post({
    type: "pending-cell-cleared",
    answerable: completedPending !== undefined,
  });
}

/** Send the recorded frames of a cell to `parent`, in order. */
function replay(
  parent: JupyterHeader,
  output: OutputTail,
  executionCount: number,
): void {
  for (const chunk of tailToShow(output)) {
    switch (chunk.kind) {
      case "stream":
        send(parent, "iopub", "stream", { name: chunk.name, text: chunk.text });
        break;
      case "result":
        send(parent, "iopub", "execute_result", {
          execution_count: executionCount,
          data: { "text/plain": chunk.text },
          metadata: {},
        });
        break;
      case "rich":
        send(
          parent,
          "iopub",
          chunk.type,
          chunk.type === "execute_result"
            ? { ...chunk.content, execution_count: executionCount }
            : chunk.content,
        );
        break;
      case "error":
        send(parent, "iopub", "error", {
          ename: chunk.ename,
          evalue: chunk.evalue,
          traceback: chunk.traceback,
        });
        break;
    }
  }
}

/** Answer the crossed re-run of a cell that has already finished. */
function answerCompleted(message: JupyterMessage): boolean {
  const done = completedPending;
  // Another notebook's cell leaves the record for the one it belongs to.
  if (done === undefined || !maybeFrom(message, done.notebook)) return false;
  completedPending = undefined;
  if (!claims(message, done)) return false;
  const parent = message.header;
  const silent = message.content.silent === true;
  publishStatus(parent, "busy");
  if (!silent) {
    if (message.content.store_history !== false) {
      send(parent, "iopub", "execute_input", {
        code: done.code,
        execution_count: done.executionCount,
      });
    }
    replay(parent, done.outputTail, done.executionCount);
  }
  send(parent, "shell", "execute_reply", {
    status: done.error === undefined ? "ok" : "error",
    execution_count: done.executionCount,
    user_expressions: {},
    payload: [],
    ...(done.error ?? {}),
  });
  publishStatus(parent, "idle");
  return true;
}

/** A reopened notebook re-runs the cell the guest never stopped running:
 *  the new request takes over as the parent of everything the cell still
 *  produces, and what it printed before the seal is shown again first. */
function rebind(message: JupyterMessage): boolean {
  const current = cells.current;
  if (
    !rebindPending || current === undefined || !claims(message, current)
  ) {
    return false;
  }
  rebindPending = false;
  current.header = message.header;
  // An older page stored no notebook, and one without cell ids gets new ones.
  current.notebook = notebookOf(message) ?? current.notebook;
  current.cellId = cellIdOf(message) ?? current.cellId;
  current.silent = message.content.silent === true;
  current.storeHistory = message.content.store_history !== false;
  publishStatus(current.header, "busy");
  if (!current.silent && current.storeHistory) {
    send(current.header, "iopub", "execute_input", {
      code: current.code,
      execution_count: cells.executionCount + 1,
    });
  }
  if (!current.silent) {
    replay(current.header, cells.outputTail, cells.executionCount + 1);
  }
  return true;
}

function header(parent: JupyterHeader, msgType: string): JupyterHeader {
  return {
    msg_id: crypto.randomUUID(),
    username: "kernel",
    session: parent.session,
    msg_type: msgType,
    version: PROTOCOL_VERSION,
    date: new Date().toISOString(),
  };
}

function send(
  parent: JupyterHeader,
  channel: JupyterChannel,
  msgType: string,
  content: Record<string, unknown>,
): void {
  post({
    type: "jupyter-message",
    channel,
    message: {
      header: header(parent, msgType),
      parent_header: parent,
      metadata: {},
      content,
    },
  });
}

function publishStatus(parent: JupyterHeader, state: "busy" | "idle"): void {
  send(parent, "iopub", "status", { execution_state: state });
}

const KERNEL_INFO = {
  status: "ok",
  protocol_version: PROTOCOL_VERSION,
  implementation: "yurt-snapshot",
  implementation_version: "0.1.0",
  language_info: {
    name: "python",
    version: "3.14",
    mimetype: "text/x-python",
    file_extension: ".py",
    pygments_lexer: "ipython3",
    codemirror_mode: { name: "python", version: 3 },
    nbconvert_exporter: "python",
  },
  banner: "Python 3 in a Yurt sandbox that can be suspended and resumed",
  help_links: [],
};

/** Answer a shell/control request the guest is not involved in. */
function answerLocally(
  message: JupyterMessage,
  channel: JupyterRequestChannel,
): boolean {
  const parent = message.header;
  const type = parent.msg_type;
  const reply = (content: Record<string, unknown>) => {
    publishStatus(parent, "busy");
    send(parent, channel, type.replace(/_request$/, "_reply"), content);
    publishStatus(parent, "idle");
  };
  switch (type) {
    case "kernel_info_request":
      reply(KERNEL_INFO);
      return true;
    case "comm_info_request":
      reply({ status: "ok", comms: {} });
      return true;
    case "history_request":
      reply({ status: "ok", history: [] });
      return true;
    case "is_complete_request":
      reply({ status: "complete" });
      return true;
    case "complete_request": {
      const cursor = Number(message.content.cursor_pos ?? 0);
      reply({
        status: "ok",
        matches: [],
        cursor_start: cursor,
        cursor_end: cursor,
        metadata: {},
      });
      return true;
    }
    case "inspect_request":
      reply({ status: "ok", found: false, data: {}, metadata: {} });
      return true;
    case "shutdown_request":
      reply({ status: "ok", restart: message.content.restart === true });
      return true;
    case "interrupt_request":
      // SIGINT raises KeyboardInterrupt in the cell, which answers with an
      // error frame like any other.
      if (live === undefined || live === leaving) {
        // Cells waiting for the Resume: interrupted, they must not run then.
        const interrupted = cells.queued.splice(0);
        for (const cell of interrupted) {
          if (cell.silent) continue;
          send(cell.header, "iopub", "error", {
            ename: "KeyboardInterrupt",
            evalue: "",
            traceback: ["KeyboardInterrupt"],
          });
        }
        failCells(interrupted, "KeyboardInterrupt", "");
      }
      interruptHeld = cells.current !== undefined;
      sendInterrupt();
      reply({ status: "ok" });
      return true;
    case "execute_request":
      return false;
    default:
      if (type.endsWith("_request")) {
        reply({ status: "ok" });
        return true;
      }
      return true;
  }
}

/** An interrupt the cell in progress has not got yet: with no guest, or one
 *  being suspended (its image may be taken already), it waits for the Resume. */
let interruptHeld = false;

/** Send it, if a guest can take it now: one whose Python has the cell. It
 *  ignores one that comes earlier. An image from an earlier build does not say
 *  when it has the cell, and one sent between cells would end its Python. */
function sendInterrupt(): void {
  if (live === undefined || live === leaving || !interruptHeld) return;
  if (sender.busy || cells.tellsStart && !cells.started) return;
  interruptHeld = false;
  if (cells.current === undefined) return;
  try {
    interruptGroup(live.mk, live.process.pid);
  } catch { /* the guest is gone; its exit is reported elsewhere */ }
}

function enqueueExecute(message: JupyterMessage): void {
  if (rebind(message) || answerCompleted(message)) return;
  // Any other cell of its notebook means the notebook moved on; the
  // continuation stays orphaned rather than hijacking an unrelated request.
  if (maybeFrom(message, cells.current?.notebook)) rebindPending = false;
  cells.queued.push({
    header: message.header,
    code: String(message.content.code ?? ""),
    silent: message.content.silent === true,
    storeHistory: message.content.store_history !== false,
    notebook: notebookOf(message),
    cellId: cellIdOf(message),
  });
  runNextCell();
}

/** Hand the guest the next queued cell, when it is idle and we are live. Not
 *  a guest being suspended: its image may be taken already, and the cell would
 *  go with the guest. It waits for the Resume. */
/** Guests that are gone: a write to their terminal does not fail. */
const exited = new WeakSet<UserProcess>();

function runNextCell(): void {
  if (live === undefined || live === leaving || cells.current !== undefined) {
    return;
  }
  const next = cells.queued.shift();
  if (next === undefined) return;
  cells.current = next;
  cells.started = false;
  cells.outputTail = emptyTail();
  cells.error = undefined;
  startSealTicks();
  publishStatus(next.header, "busy");
  if (!next.silent && next.storeHistory) {
    send(next.header, "iopub", "execute_input", {
      code: next.code,
      execution_count: cells.executionCount + 1,
    });
  }
  const guest = live;
  const gone = () => live !== guest || exited.has(guest.process);
  const failed = (error: unknown) => {
    if (cells.current !== next) return; // failed already, with its guest
    finishCell({
      t: "error",
      ename: "KernelGone",
      evalue: `the guest could not be reached: ${
        error instanceof Error ? error.message : String(error)
      }`,
      traceback: [],
    });
    finishCell({ t: "done", count: cells.executionCount + 1 });
  };
  try {
    if (gone()) throw new Error("Python has exited; restart the kernel");
    sender.send(guest.mk, guest.pty, { t: "exec", code: next.code }, gone)
      ?.then(sendInterrupt, failed);
  } catch (error) {
    failed(error);
  }
}

const sender = new FrameSender();

type GuestFrame =
  | { t: "ready"; starts?: boolean }
  | { t: "started" }
  | { t: "stream"; name: "stdout" | "stderr"; text: string }
  /** `text`: from an earlier build's cell server, in a suspended notebook. */
  | {
    t: "result";
    text?: string;
    data?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }
  | { t: "display"; type: string; content: Record<string, unknown> }
  | { t: "error"; ename: string; evalue: string; traceback: string[] }
  | { t: "done"; count: number };

/** One frame from the guest: `ready` is the sandbox side's, the rest belong
 *  to the cell in progress. */
function handleFrame(frame: GuestFrame): void {
  if (frame.t === "ready") {
    cells.tellsStart = frame.starts === true;
    // A fresh guest (boot or restart); a restored one never says it again.
    for (const waiter of [...readyWaiters]) waiter();
    return;
  }
  if (frame.t === "started") {
    cells.started = true;
    sendInterrupt();
    return;
  }
  finishCell(frame);
}

function showRich(
  cell: ExecuteRequest,
  type: string,
  content: Record<string, unknown>,
): void {
  const size = JSON.stringify(content).length;
  rememberOutput(cells.outputTail, { kind: "rich", type, content, size });
  if (!cell.silent) send(cell.header, "iopub", type, content);
}

function finishCell(
  frame: Exclude<GuestFrame, { t: "ready" | "started" }>,
): void {
  const current = cells.current;
  if (current === undefined) return;
  const parent = current.header;
  switch (frame.t) {
    case "stream":
      rememberOutput(cells.outputTail, {
        kind: "stream",
        name: frame.name,
        text: frame.text,
      });
      if (!current.silent) {
        send(parent, "iopub", "stream", { name: frame.name, text: frame.text });
      }
      return;
    case "result":
      showRich(current, "execute_result", {
        execution_count: cells.executionCount + 1,
        data: frame.data ?? { "text/plain": frame.text ?? "" },
        metadata: frame.metadata ?? {},
      });
      return;
    case "display":
      showRich(current, frame.type, frame.content);
      return;
    case "error":
      cells.error = {
        ename: frame.ename,
        evalue: frame.evalue,
        traceback: frame.traceback,
      };
      rememberOutput(cells.outputTail, { kind: "error", ...cells.error });
      if (!current.silent) {
        send(parent, "iopub", "error", {
          ename: frame.ename,
          evalue: frame.evalue,
          traceback: frame.traceback,
        });
      }
      return;
    case "done": {
      cells.executionCount = frame.count;
      const error = cells.error;
      cells.error = undefined;
      send(parent, "shell", "execute_reply", {
        status: error === undefined ? "ok" : "error",
        execution_count: frame.count,
        user_expressions: {},
        payload: [],
        ...(error ?? {}),
      });
      publishStatus(parent, "idle");
      clearRebind({ executionCount: frame.count, error });
      cells.current = undefined;
      cells.outputTail = emptyTail();
      // The state after the cell -- its variables -- is worth keeping too.
      stopSealTicks();
      void sealTick();
      runNextCell();
      return;
    }
  }
}

// ── Periodic seals ──────────────────────────────────────────────────────

let sealEveryMs = DEFAULT_SEAL_EVERY_MS;
/** The start message's `fullKernelMemory`: every boot and restore takes it. */
let fullKernelMemoryAsked = false;
/** The start message's `platform`: every boot and restore takes it. */
let platformAsked: Platform | undefined;
let sealTimer: number | undefined;
/** The tick in flight: a Suspend click waits for it. */
let tickInFlight: Promise<void> | undefined;
/** A Suspend is under way, from its click to its end: no new tick starts
 *  (one would take the sandbox from under it, and the click would be lost). */
let suspending = false;
/** The guest that Suspend is for. */
let leaving: Live | undefined;
/** Bumped by restart: a tick whose seal was taken of the guest just
 *  killed must not store it. Only the store half of a tick is awaited
 *  there; the seal half can be waiting on a compute-bound cell's next
 *  syscall for up to the deadline. */
let sealGeneration = 0;
let storeInFlight: Promise<void> | undefined;
/** `forget` holds until a Suspend stores again: the ticks would otherwise
 *  write the image right back (as `snapshot_worker.ts` guards too). */
let forgotten = false;
/** When this sandbox came from a stored image: kept on every later state
 *  post, so the panel keeps saying so. */
let restoredFrom: number | undefined;

function startSealTicks(): void {
  if (sealEveryMs <= 0 || sealTimer !== undefined) return;
  sealTimer = setInterval(() => void sealTick(), sealEveryMs);
}

function stopSealTicks(): void {
  if (sealTimer === undefined) return;
  clearInterval(sealTimer);
  sealTimer = undefined;
}

/** Seal the running sandbox into IndexedDB and keep it running. A cell
 *  that makes no syscall within the deadline cannot be sealed this time;
 *  the next tick tries again. */
/** A seal asked for while one was in flight (cells finishing during a
 *  seal) runs once it settles, so the store never stays one cell behind
 *  what the panel says was sealed. */
let sealRequested = false;

function sealTick(): Promise<void> {
  if (tickInFlight !== undefined || suspending) {
    sealRequested = true;
    return tickInFlight ?? Promise.resolve();
  }
  tickInFlight = sealOnce().finally(() => {
    tickInFlight = undefined;
    runRequestedSeal();
  });
  return tickInFlight;
}

function runRequestedSeal(): void {
  if (!sealRequested || suspending) return;
  sealRequested = false;
  void sealTick();
}

async function sealOnce(): Promise<void> {
  const current = live;
  if (current === undefined || sealing || forgotten || sealEveryMs <= 0) return;
  sealing = true;
  const generation = sealGeneration;
  try {
    while (sender.busy) await sender.idle(SEAL_DEADLINE_MS);
    const sends = sender.longSends;
    const image = await sealNotebook(
      current.mk,
      current.process.pid,
      SEAL_DEADLINE_MS,
    );
    if (live !== current || forgotten || generation !== sealGeneration) {
      return;
    }
    if (sends !== sender.longSends) { // may have half a cell
      sealRequested = true;
      return;
    }
    const sealedAt = Date.now();
    storeInFlight = storeSnapshot({
      image,
      pty: current.pty,
      pid: current.process.pid,
      sealedAt,
      kernelSha256: current.kernelSha256,
      pythonSet: seal && sealId(seal),
      indexVersion: setIndexVersion,
      attachments: { cells: structuredClone(cells) },
    }, recordKey);
    await storeInFlight;
    // A Suspend waiting for this seal, or a restart that took its guest, has
    // the panel say so.
    if (!suspending && live === current) {
      post({
        type: "snapshot",
        snapshot: { state: "running", restoredFrom, sealedAt },
      });
    }
  } catch (error) {
    // Not under a waiting Suspend, which says itself how it ends, nor of a
    // guest a restart has killed.
    if (!suspending && live === current) {
      status(
        `seal skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  } finally {
    storeInFlight = undefined;
    sealing = false;
  }
}

/** The last line outside a cell: why Python did not start, if it did not. */
let lastGuestText = "";

/** Guest output arrives as pty bytes; frames are whole lines. */
function onGuestOutput(bytes: Uint8Array): void {
  for (const line of takeLines(cells.partial, bytes)) {
    const { text, frame, marked } = splitGuestLine(line, cells.marksFrames);
    if (marked) cells.marksFrames = true;
    if (text !== "") {
      // Written to the pty around the protocol: a command the cell started,
      // or a Python warning at startup.
      if (cells.current !== undefined) {
        finishCell({ t: "stream", name: "stdout", text });
      } else if (text.trim() !== "") {
        lastGuestText = text.trim();
        status(lastGuestText);
      }
    }
    if (frame !== undefined) handleFrame(frame as GuestFrame);
  }
}

/** Every cell in flight fails: the guest is being replaced. */
function failAllCells(reason: string): void {
  const inFlight = cells.current === undefined
    ? cells.queued
    : [cells.current, ...cells.queued];
  cells.current = undefined;
  cells.queued = [];
  cells.partial = [];
  cells.outputTail = emptyTail();
  cells.error = undefined;
  interruptHeld = false;
  clearRebind();
  stopSealTicks();
  failCells(inFlight, "KernelRestarted", reason);
}

function failCells(
  failed: ExecuteRequest[],
  ename: string,
  evalue: string,
): void {
  for (const cell of failed) {
    send(cell.header, "shell", "execute_reply", {
      status: "error",
      execution_count: cells.executionCount,
      ename,
      evalue,
      traceback: [],
      user_expressions: {},
      payload: [],
    });
    publishStatus(cell.header, "idle");
  }
}

// ── The sandbox side ────────────────────────────────────────────────────

type Live = {
  mk: KernelHostInterface;
  pty: number;
  process: UserProcess;
  stopPump: () => void;
  kernelSha256: string;
};

let live: Live | undefined;
let kernelBytes: Uint8Array | undefined;
let guestBytes: Uint8Array | undefined;

/**
 * On the slim image, the python-seal release this kernel runs: the newest in
 * the live index, which holds all it needs of Python (the interpreter, the
 * standard library, NumPy). The catalog is loaded checked (metadata against the
 * index, the index not expired); the index's signature is verified only by the
 * guest's `pkg` (verifySeal). A snapshot records it (`sealId`) and resumes only
 * on the same one. Undefined on the full image, whose pinned seal and standard
 * library are used.
 */
let seal: PinnedRelease & { url: string } | undefined;
/** The checked catalog `seal` was resolved from. */
let sealCatalog: Catalog | undefined;
/** The index_version the running guest's release was verified under, stored with
 * its seals. Not `sealCatalog`'s: this page cannot check the index's signature,
 * and a forged number would make later starts wait for an index that new. */
let setIndexVersion: number | undefined;
/** How the last start or restart failed. A restart starts again, unless only a
 * `reload` helps; not from the stored notebook (`dropStored`) after a failed
 * restart, or when that could not be read. */
let startFailure:
  | { message: string; reload: boolean; dropStored: boolean }
  | undefined;

/** The python-seal release for this kernel, or `undefined` on the full image.
 * Throws when the repository has none: the panel says so and the kernel does
 * not start.
 *
 * `recorded` is a suspended notebook's: used, however much newer one is live,
 * while the repository still offers it. Its image is that very interpreter's
 * memory, so no newer one can run it. */
async function resolveSeal(recorded?: string): Promise<typeof seal> {
  if ((await playgroundPins()).browserImage === undefined) return undefined;
  status("reading the package index");
  const catalog = sealCatalog ?? await loadCatalog(undefined, undefined, true);
  sealCatalog = catalog;
  const own = recordedSeal(catalog, recorded);
  if (own !== undefined) return own;
  try {
    return resolveSet(catalog, [SEAL_PACKAGE])[0];
  } catch {
    throw new Error(
      `Suspend/Resume is not available: the repository has no ${SEAL_PACKAGE}`,
    );
  }
}

function label(release: PinnedRelease): string {
  return `${release.version}-${release.build}`;
}

/** This kernel's archives: a cache of its own, so the coordinator's
 * install (which keeps only the archives it installed) never drops the
 * seal. The verifying install prunes it to the entries it used. */
function sealCache() {
  return browserArchiveCache("yurt-python-seal-v1");
}

/**
 * Have the guest's own `pkg` verify the release before this kernel runs it: a
 * short-lived sandbox on the slim image runs `sudo pkg install
 * python-seal@V-B` -- the index's and the archive's Sigstore signatures, its
 * sha256, its files -- and is then disposed of. The archive it verified is the
 * bytes this kernel then reads, from the same cache by the same sha256. A
 * refusal is the boot's failure, named, and so is an image that already has the
 * package, for which pkg would fetch nothing. Returns the number of the index
 * pkg checked: not the one the page read before, which nobody did.
 */
async function verifySeal(
  release: PinnedRelease,
  isolated: boolean,
): Promise<number> {
  status(`verifying Python ${label(release)} (pkg install)`);
  const session = await bootPlayground({
    isolated,
    fetchBytes: (path) => fetchPlaygroundBytes(path),
    imagePath: SLIM_IMAGE_PATH,
    show: () => {},
    // No one watches this sandbox's shell.
    term: {
      cols: 80,
      rows: 24,
      write: () => {},
      onData: () => {},
      onResize: () => {},
    },
  });
  try {
    let indexVersion: number | undefined;
    await installPackage(
      {
        label: "Suspend/Resume",
        releases: [release],
        othersAllowed: true,
        verifyAll: true,
      },
      {
        host: workerPackageHost(session),
        tablet: false,
        progress: (text) => status(text),
        cache: await sealCache(),
        // Booted above without a relay, so with the image's own file alone.
        trustedReposPath: TRUSTED_REPOS_PATH,
        // This sandbox goes when the check ends: nothing to recover.
        recoverAfterStall: false,
        resolved: (_, version) => indexVersion = version,
      },
    );
    return indexVersion!;
  } catch (error) {
    throw new Error(
      `Suspend/Resume is not available: Python ${
        label(release)
      } did not verify: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  } finally {
    (session.dispose ?? session.stop)();
  }
}

/** How a stored image's python-seal is named to the user. */
function setLabel(id: string | undefined): string {
  if (id === undefined) return "the full image's pinned interpreter";
  const python = /^python-seal@([^:]+)/.exec(id)?.[1];
  return python === undefined ? id : `Python ${python}`;
}

/** Why `stored` cannot resume here, or `undefined` when it can: it was
 * sealed with another Python than this page runs. */
function setMismatch(stored: StoredSnapshot): string | undefined {
  const now = seal && sealId(seal);
  if (stored.pythonSet === now) return undefined;
  // One this page can use is the one it runs (resolveSeal).
  // Why it cannot is not known here: withdrawn, changed, or not in an older
  // index.
  return `it was suspended with ${setLabel(stored.pythonSet)}` +
    (stored.pythonSet !== undefined && now !== undefined
      ? ", which this page cannot use,"
      : "") +
    ` and this page now runs ${setLabel(now)}`;
}
let cellServer: Uint8Array | undefined;
let sealing = false;
let started = false;
/** Where this page's notebook is stored: set by `start`. */
let recordKey: string;
/** Why the stored notebook was dropped, until a start succeeds and says so. */
let discarded: string | undefined;
/** The kernel in `kernelBytes`, and whether the page is isolated: what a boot
 *  after the first needs. */
let kernelSha: string | undefined;
let isolatedPage = false;

async function fetchDemoFile(
  path: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const response = await fetchImpl(path);
  if (!response.ok) {
    throw new Error(`fetch ${path} failed: ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

function attachGuest(
  mk: KernelHostInterface,
  pty: number,
  process: UserProcess,
): () => void {
  const stopPump = pumpPtyMaster(mk, pty, onGuestOutput);
  process.runStartAsync().then(
    (code) => {
      exited.add(process);
      if (live?.process !== process) return;
      status(`the Python process exited with ${code}`);
      failAllCells(`the kernel's Python process exited with ${code}`);
    },
    (error) => {
      exited.add(process);
      if (live?.process !== process) return;
      const reason = error instanceof Error ? error.message : String(error);
      status(`the Python process failed: ${reason}`);
      failAllCells(`the kernel's Python process failed: ${reason}`);
    },
  );
  return stopPump;
}

/** The reader's clock, as in the panel's times. */
function readerTimeZone(): string {
  return posixTimeZone(new Date().getTimezoneOffset());
}

/** Spawn the cell server in `mk`; resolves once it has said `ready`. */
async function spawnCellServer(
  mk: KernelHostInterface,
): Promise<{ process: UserProcess; pty: number; stopPump: () => void }> {
  if (guestBytes === undefined) {
    status("loading Python");
    guestBytes = seal === undefined
      // Published in parts like the image (Cloudflare Pages' 25 MiB cap).
      ? await fetchDemoFile(GUEST_PATH, partsFetch())
      : await readYurtimgFile(
        await fetchRelease(seal, { cache: await sealCache() }),
        SEAL_WASM_PATH,
      );
  }
  status("starting Python");
  const process = await spawnNotebook(
    mk,
    guestBytes,
    seal !== undefined,
    readerTimeZone(),
  );
  const pty = mk.attachHostPty(process.pid);
  const ready = new Promise<void>((resolve, reject) => {
    const seen = () => {
      readyWaiters.delete(seen);
      resolve();
    };
    readyWaiters.add(seen);
    lastGuestText = "";
    process.runStartAsync().then(
      // Its last words may still be in the pty.
      (code) =>
        setTimeout(() =>
          reject(
            new Error(
              `Python exited ${code} before it was ready` +
                (lastGuestText && `: ${lastGuestText}`),
            ),
          ), 200),
      (error) => reject(error),
    );
  });
  const stopPump = attachGuest(mk, pty, process);
  await ready;
  return { process, pty, stopPump };
}

/** Resolved by the guest's `ready` frame (`spawnCellServer`). */
const readyWaiters = new Set<() => void>();

async function bootFresh(
  kernel: Uint8Array,
  kernelSha256: string,
): Promise<Live> {
  status("booting the kernel");
  const mk = await loadPlaygroundKernel(
    kernel,
    platformAsked,
    fullKernelMemoryAsked,
    undefined,
    undefined,
    true,
  );
  // A suspended kernel is disposed with its guests, so a watch never
  // outlives the kernel it watches.
  watchGuestMemoryRefusals(mk, () => post(memoryRefusedMessage()));
  try {
    return await stageAndSpawn(mk, kernelSha256);
  } catch (error) {
    // A restart may try again: do not keep a kernel per attempt.
    mk.dispose();
    throw error;
  }
}

async function stageAndSpawn(
  mk: KernelHostInterface,
  kernelSha256: string,
): Promise<Live> {
  cellServer ??= await fetchDemoFile(CELL_SERVER_PATH);
  status("loading the image");
  const image = await fetchPlaygroundBytes(
    seal === undefined ? "./playground.yurtimg" : SLIM_IMAGE_PATH,
  );
  let archive: Uint8Array | undefined;
  if (seal !== undefined) {
    status(`staging Python ${label(seal)}`);
    archive = await fetchRelease(seal, { cache: await sealCache() });
  }
  try {
    await stageNotebook(mk, image, archive, cellServer);
  } catch (error) {
    if (seal === undefined) throw error;
    throw new Error(`python-seal ${label(seal)}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const { process, pty, stopPump } = await spawnCellServer(mk);
  return { mk, pty, process, stopPump, kernelSha256 };
}

async function restoreStored(
  kernel: Uint8Array,
  stored: StoredSnapshot,
  /** The cells the image was sealed with, for a page that just loaded. The
   *  page that suspended has them, as changed since (sent, interrupted). */
  saved?: CellState & { partialLine?: string },
): Promise<Live> {
  const restored = await restorePlaygroundKernel(
    kernel,
    stored.image,
    undefined,
    platformAsked,
    fullKernelMemoryAsked,
    undefined,
    true,
  ).catch(
    (error) => {
      // Refused before there was a host to watch: say so here.
      if (isGuestMemoryRefusal(error)) post(memoryRefusedMessage());
      throw error;
    },
  );
  watchGuestMemoryRefusals(restored.host, () => post(memoryRefusedMessage()));
  try {
    const process = leaderOf(restored.processes, stored.pid);
    if (saved !== undefined) {
      cells.executionCount = saved.executionCount;
      cells.current = saved.current;
      cells.queued = saved.queued ?? [];
      cells.partial = saved.partial ??
        // From an earlier build, which kept it as text.
        [new TextEncoder().encode(saved.partialLine ?? "")];
      cells.marksFrames = saved.marksFrames === true;
      cells.tellsStart = saved.tellsStart === true;
      cells.started = saved.started === true;
      cells.outputTail = savedTail(saved.outputTail);
      cells.error = saved.error;
    }
    const stopPump = attachGuest(restored.host, stored.pty, process);
    if (cells.current !== undefined) startSealTicks();
    return {
      mk: restored.host,
      pty: stored.pty,
      process,
      stopPump,
      kernelSha256: stored.kernelSha256,
    };
  } catch (error) {
    for (const process of restored.processes) {
      try {
        restored.host.killProcess(process.pid, SIGKILL);
      } catch { /* already gone */ }
    }
    restored.host.dispose();
    throw error;
  }
}

/** How long the ready image's Python may take to greet its reader. */
const GREETING_MS = 15_000;

/** Start from the ready notebook image the site pins, or return `undefined` for
 * a cold boot: there is none, it is of another build or a Python the index no
 * longer offers, or it did not come up. */
async function startReady(
  kernel: Uint8Array,
  kernelSha256: string,
): Promise<Live | undefined> {
  const pins = await playgroundPins();
  if (pins.notebookSnapshot === undefined) return undefined;
  let restored: Live | undefined;
  let greeted: (() => void) | undefined;
  try {
    const offered = (id: string) => recordedSeal(sealCatalog!, id);
    const pin = usableNotebookImage(
      pins,
      seal !== undefined,
      (id) => offered(id) !== undefined,
    );
    status("loading the ready notebook");
    const ready = await decodeNotebookImage(
      await fetchVerifiedSnapshot(
        `./${NOTEBOOK_IMAGE_NAME}`,
        pin,
        undefined,
        undefined,
        undefined,
        pinnedPartDigests(pins),
      ),
      pin,
    );
    status("starting Python");
    restored = await restoreStored(kernel, {
      ...ready,
      sealedAt: 0,
      kernelSha256,
    });
    // Every reader starts from the same image: this one's clock and random
    // numbers are their own.
    await new Promise<void>((resolve, reject) => {
      readyWaiters.add(greeted = resolve);
      setTimeout(() => reject(new Error("Python did not answer")), GREETING_MS);
      restored!.mk.ptyMasterWrite(
        restored!.pty,
        new TextEncoder().encode(
          JSON.stringify({ t: "visitor", tz: readerTimeZone() }) + "\n",
        ),
      );
    });
    // A restart verifies and starts this same release.
    if (seal !== undefined) {
      seal = offered(pin.builtFrom.pythonSet!);
      setIndexVersion = pin.builtFrom.indexVersion;
    }
    return restored;
  } catch (error) {
    if (restored !== undefined) teardown(restored);
    cells.partial = [];
    // The browser's refusal, which a cold boot would get too.
    if (isGuestMemoryRefusal(error)) throw error;
    console.warn(
      `[notebook] not started from the ready image: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  } finally {
    if (greeted !== undefined) readyWaiters.delete(greeted);
  }
}

function teardown(current: Live): void {
  current.stopPump();
  try {
    current.mk.killProcess(current.process.pid, SIGKILL);
  } catch { /* already gone */ }
  current.mk.dispose();
}

async function suspend(): Promise<void> {
  if (live === undefined || suspending) return;
  suspending = true;
  leaving = live;
  post({
    type: "snapshot",
    snapshot: {
      state: "sealing",
      step: cells.current === undefined ? "image" : "cell",
    },
  });
  try {
    if (tickInFlight !== undefined) await tickInFlight;
    // A restart during the wait took the guest this was for; the new one is
    // not suspended.
    if (live !== undefined && live === leaving) await sealAndTearDown(live);
  } finally {
    suspending = false;
    leaving = undefined;
    if (live === undefined) sealRequested = false;
    else runRequestedSeal();
    // Not suspended after all: what was held back for it goes on now.
    sendInterrupt();
    runNextCell();
  }
}

async function sealAndTearDown(current: Live): Promise<void> {
  sealing = true;
  const startedAt = performance.now();
  try {
    // No cell starts now, so none is on its way after this.
    if (sender.busy) await sender.idle(SEAL_DEADLINE_MS);
    if (live !== current) return;
    // Nothing the guest writes from here reaches the page: what is unread
    // stays in the pty and goes into the image, and Resume delivers it. Read
    // while the store below is awaited (the guest runs on until teardown), a
    // line would show now and again from the resumed guest.
    current.stopPump();
    const image = await sealNotebook(
      current.mk,
      current.process.pid,
      SEAL_DEADLINE_MS,
    );
    // A restart took this guest: its image is not kept, and what the panel
    // shows is the restart's.
    if (live !== current) return;
    post({ type: "snapshot", snapshot: { state: "sealing", step: "store" } });
    const sealedAt = Date.now();
    storeInFlight = storeSnapshot({
      image,
      pty: current.pty,
      pid: current.process.pid,
      sealedAt,
      kernelSha256: current.kernelSha256,
      pythonSet: seal && sealId(seal),
      indexVersion: setIndexVersion,
      attachments: { cells: structuredClone(cells) },
    }, recordKey);
    await storeInFlight;
    if (live !== current) return;
    forgotten = false;
    live = undefined;
    stopSealTicks();
    // Before the teardown: should that throw, Resume and Restart still work.
    suspended = {
      state: "suspended",
      sealedAt,
      bytes: sealBytes(image),
      ms: Math.round(performance.now() - startedAt),
    };
    post({ type: "snapshot", snapshot: suspended });
    teardown(current);
  } catch (error) {
    if (live !== current) return;
    // Still live: read its pty again.
    current.stopPump();
    current.stopPump = pumpPtyMaster(current.mk, current.pty, onGuestOutput);
    const reason = error instanceof Error ? error.message : String(error);
    // In the state, not as an "error" message: that one says the kernel
    // failed, and the page would give up on it.
    post({
      type: "snapshot",
      snapshot: {
        state: "running",
        restoredFrom,
        notSuspended: `not suspended: ${reason}` +
          (/timed out/.test(reason)
            ? ". A cell can be suspended when it prints, sleeps or ends; " +
              "try again then."
            : ""),
      },
    });
  } finally {
    storeInFlight = undefined;
    sealing = false;
  }
}

/** What the panel shows while the notebook is suspended: no guest runs, and
 *  Resume or a restart brings one. */
let suspended: Extract<SnapshotState, { state: "suspended" }> | undefined;
/** The Resume under way: another click does nothing, a restart waits. */
let resumeInFlight: Promise<void> | undefined;

function resume(): Promise<void> {
  if (suspended === undefined) return Promise.resolve();
  resumeInFlight ??= resumeSuspended(suspended).finally(() => {
    resumeInFlight = undefined;
  });
  return resumeInFlight;
}

async function resumeSuspended(
  from: NonNullable<typeof suspended>,
): Promise<void> {
  post({ type: "snapshot", snapshot: { state: "resuming" } });
  try {
    const stored = await loadSnapshot(recordKey);
    if (stored === undefined) throw new Error("there is no stored image");
    // The tabs share one record, and this page's cells are not in that guest.
    if (stored.sealedAt !== from.sealedAt) {
      throw new Error(
        "another tab has stored its own notebook in this one's place. " +
          "Restarting the kernel here discards it",
      );
    }
    // Only on the Python it was suspended with.
    const mismatch = setMismatch(stored);
    if (mismatch !== undefined) {
      throw new Error(
        `${mismatch}. Reload the page to continue on this Python`,
      );
    }
    live = await restoreStored(kernelBytes!, stored);
    suspended = undefined;
    restoredFrom = stored.sealedAt;
    post({
      type: "snapshot",
      snapshot: { state: "running", restoredFrom },
    });
    sendInterrupt();
    // A cell queued while the guest was mid-cell waits for that cell; one
    // queued while the guest was idle starts now.
    runNextCell();
  } catch (error) {
    // In the state, as for a refused Suspend: still suspended, so Resume can
    // be tried again, and a restart waiting for this is not failed by it.
    post({
      type: "snapshot",
      snapshot: {
        ...from,
        notResumed: `not resumed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
    });
  }
}

async function restart(): Promise<void> {
  if (resumeInFlight !== undefined) await resumeInFlight;
  const current = live;
  if (current === undefined && suspended === undefined) {
    // The kernel failed to start, or to restart: start it, which resumes a
    // stored notebook. (While it is still starting, its own ready
    // answers.)
    if (startFailure === undefined) return;
    if (startFailure.reload) throw new Error(startFailure.message);
    // A restart that failed dropped it, unless that is what failed; or it could
    // not be read.
    if (startFailure.dropStored) await clearSnapshot(recordKey);
    // Cells sent since it failed.
    failAllCells("Kernel restarted before the request completed");
    cells.executionCount = 0;
    await start();
    return;
  }
  suspended = undefined;
  failAllCells("Kernel restarted before the request completed");
  // No seal or Suspend takes this guest from here on, and one under way
  // drops its image; cells sent meanwhile wait for the new guest.
  live = undefined;
  post({ type: "snapshot", snapshot: { state: "booting" } });
  if (current !== undefined) {
    current.stopPump();
    try {
      current.mk.killProcess(current.process.pid, SIGKILL);
    } catch { /* already gone */ }
  }
  // The stored image is of the guest just killed, mid-cell as likely as
  // not; a reopened tab must not bring it back and re-run that cell. A
  // tick still sealing is told to drop its image (the generation); one
  // already storing is waited for, so the clear lands after it.
  sealGeneration++;
  if (storeInFlight !== undefined) await storeInFlight.catch(() => {});
  restoredFrom = undefined;
  completedPending = undefined;
  try {
    await clearSnapshot(recordKey);
    // Before a new guest in the old kernel too: the page may have resumed a
    // notebook, which verifies nothing (#549).
    await ensureVerified();
    live = current === undefined
      ? await bootFresh(kernelBytes!, kernelSha!)
      : { ...current, ...await spawnCellServer(current.mk) };
    cells.executionCount = 0;
    post({ type: "snapshot", snapshot: { state: "running" } });
    post({ type: "jupyter-restarted" });
    runNextCell();
  } catch (error) {
    // The next one is a start from scratch: this release may have been withdrawn,
    // and the old kernel's memory is needed.
    startFailure = {
      message: `restart failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      reload: isGuestMemoryRefusal(error),
      dropStored: true,
    };
    post({
      type: "snapshot",
      snapshot: { state: "failed", reload: startFailure.reload },
    });
    post({ type: "error", message: startFailure.message });
    current?.mk.dispose();
  }
}

/** Whatever starts the interpreter calls this first. (A resume runs
 * what its snapshot holds, sealed from verified bytes.) Most of a
 * start's time, so once a week per release (VERIFIED_FOR_MS): its archive is
 * still checked against the sha256 that was verified, wherever it is read. */
async function ensureVerified(): Promise<void> {
  if (seal !== undefined) {
    const key = verifiedSetKey({
      seal: sealId(seal),
      // One is only resolved on a site that pins one.
      slimImage: (await playgroundPins()).browserImage!.sha256,
      repoUrl: PACKAGE_REPO_URL,
      repoId: await packageRepoId(),
    });
    setIndexVersion = await verifiedUnder(key);
    if (setIndexVersion === undefined) {
      setIndexVersion = await verifySeal(seal, isolatedPage);
      await recordVerified(key, setIndexVersion);
    }
  }
}

async function start(): Promise<void> {
  startFailure = undefined;
  // A start that is tried again reads the index again: the last one may have
  // failed for an index that was too old.
  sealCatalog = undefined;
  // And may resolve a newer release, whose interpreter is another one.
  guestBytes = undefined;
  try {
    await startOnce();
  } catch (error) {
    // Refused memory: this page still holds what the start took, so another
    // try is refused too, maybe for the kernel's own memory. That error looks
    // like a broken image, and the stored notebook would be dropped for it.
    const reload = isGuestMemoryRefusal(error) || !isolatedPage;
    // With the notebook it dropped, if it did: after a reload nothing knows.
    const message = (discarded === undefined ? "" : `${discarded}; then: `) +
      (error instanceof Error ? error.message : String(error));
    startFailure = { message, reload, dropStored: unreadable };
    post({ type: "snapshot", snapshot: { state: "failed", reload } });
    throw new Error(message, { cause: error });
  }
}

/** Whether the stored notebook is this page's: no other tab can start. */
let claimed = false;

/** The start failed at reading the stored notebook: a Restart drops it. */
let unreadable = false;

async function startOnce(): Promise<void> {
  unreadable = false;
  if (!isolatedPage) throw new Error("not crossOriginIsolated");
  if (!claimed) {
    if (await claimSandbox(PRESENCE_CHANNEL) === undefined) {
      throw new Error("this notebook kernel is already running in another tab");
    }
    claimed = true;
  }
  post({ type: "snapshot", snapshot: { state: "booting" } });
  status("loading kernel");
  kernelBytes = await fetchPlaygroundBytes("./yurt_kernel.wasm");
  const kernelSha256 = await sha256Hex(kernelBytes);
  kernelSha = kernelSha256;
  let stored = await loadSnapshot(recordKey).catch((error) => {
    unreadable = true;
    throw new Error(
      "the suspended notebook could not be read; reload to try again, or " +
        `restart the kernel to discard it (${
          error instanceof Error ? error.message : String(error)
        })`,
      { cause: error },
    );
  });
  // An image of another kernel build is dropped below, so it is no reason to
  // stay on an older python-seal.
  seal = await resolveSeal(
    stored?.kernelSha256 === kernelSha256 ? stored.pythonSet : undefined,
  );
  const discard = async (why: string) => {
    await clearSnapshot(recordKey);
    stored = undefined;
    discarded = `the suspended notebook was discarded: ${why}`;
    status(discarded);
  };
  if (stored !== undefined && stored.kernelSha256 !== kernelSha256) {
    await discard(
      "it was suspended before an update of this site; run its cells again",
    );
  }
  // A suspend resumes only on its own python-seal, which `seal` now is while
  // the repository offers it. One sealed with a release withdrawn or changed
  // since is invalid here.
  const mismatch = stored === undefined ? undefined : setMismatch(stored);
  if (
    mismatch !== undefined &&
    sealedUnderNewerIndex(stored!, sealCatalog?.index.index_version)
  ) {
    // Kept: a fresh boot would seal over it. A reload once the index
    // catches up resumes it.
    throw new Error(
      `the suspended notebook cannot be resumed yet: ${mismatch}; the ` +
        "package index this page read is older than the one it was " +
        "suspended under; reload in a few minutes",
    );
  }
  if (mismatch !== undefined) await discard(mismatch);
  if (stored !== undefined) {
    status("restoring the suspended kernel");
    try {
      live = await restoreStored(
        kernelBytes,
        stored,
        stored.attachments?.cells as CellState | undefined,
      );
      restoredFrom = stored.sealedAt;
      setIndexVersion = stored.indexVersion;
      post({
        type: "snapshot",
        snapshot: { state: "running", restoredFrom },
      });
      // Cells queued behind the running one belong to a notebook that is
      // gone: run now, their output would go to a client that no longer
      // exists and a re-run would execute them twice. They are dropped;
      // the user runs them again.
      if (cells.queued.length > 0) {
        status(
          `${cells.queued.length} cell(s) queued when the tab closed were ` +
            "not run; run them again",
        );
        cells.queued = [];
      }
      if (cells.current !== undefined) {
        // This page has no future for the cell's request: whoever re-runs
        // that cell takes it (`rebind`). Announced BEFORE ready, which is
        // what the plugin acts on.
        rebindPending = true;
        post({
          type: "pending-cell",
          code: cells.current.code,
          notebook: cells.current.notebook,
          cellId: cells.current.cellId,
          executionCount: cells.executionCount + 1,
        });
      }
      post({ type: "notebook-ready" });
      return;
    } catch (error) {
      // A refused memory is the browser's, not the image's: a reload
      // restores it, so it is kept, and a fresh boot would be refused too.
      if (isGuestMemoryRefusal(error)) throw error;
      await discard(
        `it could not be restored (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
      // Nothing holds this page to the image's own release any more.
      seal = await resolveSeal();
    }
  }
  live = await startReady(kernelBytes, kernelSha256);
  if (live === undefined) {
    await ensureVerified();
    live = await bootFresh(kernelBytes, kernelSha256);
  }
  post({ type: "snapshot", snapshot: { state: "running" } });
  post({ type: "notebook-ready" });
  // Said last, so the panel's line keeps it once the boot's own progress
  // is done.
  if (discarded !== undefined) status(discarded);
  discarded = undefined;
}

self.onmessage = async (event: MessageEvent<NotebookKernelToWorker>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case "start":
        if (msg.sealEveryMs !== undefined) sealEveryMs = msg.sealEveryMs;
        fullKernelMemoryAsked = msg.fullKernelMemory === true;
        recordKey = notebookKey(msg.notebook);
        platformAsked = msg.platform === "desktop" ? "desktop" : undefined;
        if (started) return;
        started = true;
        isolatedPage = msg.isolated;
        await start();
        return;
      case "jupyter-send":
        if (!answerLocally(msg.message, msg.channel)) {
          enqueueExecute(msg.message);
        }
        return;
      case "jupyter-restart":
        await restart();
        return;
      case "notebook-renamed":
        for (const cell of [cells.current, ...cells.queued, completedPending]) {
          renameIn(cell, msg.from, msg.to);
        }
        return;
      case "suspend":
        await suspend();
        return;
      case "resume":
        await resume();
        return;
      case "forget":
        forgotten = true;
        if (tickInFlight !== undefined) await tickInFlight;
        await clearSnapshot(recordKey);
        status("stored image dropped");
        return;
    }
  } catch (error) {
    post({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
