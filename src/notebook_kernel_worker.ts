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
 * Only the Python stdlib is staged from the playground image (`stagedPath`):
 * the ramfs lives in the kernel's memory and every staged byte is copied on
 * every seal. A classic Worker like the playground's coordinator: `WorkerHost`
 * parks on `Atomics.wait`, which the window thread may not do.
 */
import {
  KernelHostInterface,
  pumpPtyMaster,
  s,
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
  PYTHON_SET,
  pythonInstallRequest,
  recordedSealSet,
  SEAL_PACKAGE,
  SEAL_WASM_PATH,
  sealSetId,
  sealVerification,
} from "./python_install.ts";
import { type InstalledRelease, installedReleases } from "./installed_list.ts";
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
import { interruptGroup } from "./notebook_interrupt.ts";
import {
  posixTimeZone,
  stagedPath,
  stagedSystemPath,
} from "./notebook_stage.ts";
import type { Platform } from "./device.ts";
import { readYurtimgFile, stageYurtimg, writeRamfsFile } from "./stage.ts";
import { workerPackageHost } from "./session_packages.ts";
import { sealBytes } from "./seal_bytes.ts";
import { claimSandbox } from "./tab_presence.ts";

installCoordinatorWorkerProxy(() => playgroundGuestPortIsDirect());

const GUEST_PATH = `./${PYTHON_SEAL_NAME}`;
const CELL_SERVER_PATH = "./demo/cell_server.py";
const CELL_SERVER_GUEST_PATH = "/usr/local/yurt/cell_server.py";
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
/** How much of the running cell's output rides in the seal, so a reopened
 *  notebook can show what the cell had printed before it continues. */
const OUTPUT_TAIL_LIMIT = 256 * 1024;
const PROTOCOL_VERSION = "5.3";
/** Its own presence channel: the home page's sandbox may run alongside. */
const PRESENCE_CHANNEL = "yurt-notebook-snapshot";

export type NotebookKernelToWorker =
  | {
    type: "start";
    isolated: boolean;
    /** Seal this often while a cell runs; 0 disables. */
    sealEveryMs?: number;
    /** Give the kernel at least the default 1 GiB even under a small cap: a
     * tablet, or a phone on `?memory=1g` (src/device.ts fullKernelMemory). */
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
  | { type: "pending-cell"; code: string; executionCount: number }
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
  /** What the current cell has produced so far (bounded; streams, results
   *  and errors, in order), replayed into the cell a reopened notebook
   *  re-runs to take the continuation. */
  outputTail: OutputChunk[];
  /** The error the cell raised, if any: what its execute_reply reports. */
  error: { ename: string; evalue: string; traceback: string[] } | undefined;
};

type OutputChunk =
  | { kind: "stream"; name: "stdout" | "stderr"; text: string }
  | { kind: "result"; text: string }
  | { kind: "error"; ename: string; evalue: string; traceback: string[] };

const cells: CellState = {
  executionCount: 0,
  current: undefined,
  queued: [],
  partial: [],
  marksFrames: false,
  outputTail: [],
  error: undefined,
};

/** Set when a restore brought back a cell in progress whose notebook is
 *  gone (a reopened page): the next execute_request for the same code is
 *  bound to that cell rather than run again. */
let rebindPending = false;

/** The pending cell finished before anyone re-ran it. The plugin is told,
 *  but its re-run may already be on the way: an execute_request for this
 *  code that arrives next is answered from the record -- what the cell
 *  printed and its count -- rather than run a second time. */
let completedPending:
  | {
    code: string;
    executionCount: number;
    outputTail: OutputChunk[];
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
  chunks: OutputChunk[],
  executionCount: number,
): void {
  for (const chunk of chunks) {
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
  completedPending = undefined;
  if (done === undefined || String(message.content.code ?? "") !== done.code) {
    return false;
  }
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

function chunkSize(chunk: OutputChunk): number {
  return chunk.kind === "error"
    ? chunk.traceback.join("").length
    : chunk.text.length;
}

function rememberOutput(chunk: OutputChunk): void {
  const tail = cells.outputTail;
  const last = tail.at(-1);
  if (
    chunk.kind === "stream" && last?.kind === "stream" &&
    last.name === chunk.name
  ) {
    last.text += chunk.text;
  } else {
    tail.push(chunk);
  }
  let total = tail.reduce((sum, item) => sum + chunkSize(item), 0);
  while (total > OUTPUT_TAIL_LIMIT && tail.length > 0) {
    const excess = total - OUTPUT_TAIL_LIMIT;
    const first = tail[0];
    if (first.kind !== "stream" || first.text.length <= excess) {
      tail.shift();
      total -= chunkSize(first);
    } else {
      first.text = first.text.slice(excess);
      total -= excess;
    }
  }
}

/** A reopened notebook re-runs the cell the guest never stopped running:
 *  the new request takes over as the parent of everything the cell still
 *  produces, and what it printed before the seal is shown again first. */
function rebind(message: JupyterMessage): boolean {
  const current = cells.current;
  if (
    !rebindPending || current === undefined ||
    String(message.content.code ?? "") !== current.code
  ) {
    return false;
  }
  rebindPending = false;
  current.header = message.header;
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

/** Send it, if a guest can take it now. The guest ignores one between cells,
 *  but an image from an earlier build has a guest that it would end. */
function sendInterrupt(): void {
  if (live === undefined || live === leaving || !interruptHeld) return;
  interruptHeld = false;
  if (cells.current === undefined) return;
  try {
    interruptGroup(live.mk, live.process.pid);
  } catch { /* the guest is gone; its exit is reported elsewhere */ }
}

function enqueueExecute(message: JupyterMessage): void {
  if (rebind(message) || answerCompleted(message)) return;
  // Any other cell means the notebook moved on; the continuation stays
  // orphaned as before rather than hijacking an unrelated request.
  rebindPending = false;
  cells.queued.push({
    header: message.header,
    code: String(message.content.code ?? ""),
    silent: message.content.silent === true,
    storeHistory: message.content.store_history !== false,
  });
  runNextCell();
}

/** Hand the guest the next queued cell, when it is idle and we are live. Not
 *  a guest being suspended: its image may be taken already, and the cell would
 *  go with the guest. It waits for the Resume. */
function runNextCell(): void {
  if (live === undefined || live === leaving || cells.current !== undefined) {
    return;
  }
  const next = cells.queued.shift();
  if (next === undefined) return;
  cells.current = next;
  cells.outputTail = [];
  cells.error = undefined;
  startSealTicks();
  publishStatus(next.header, "busy");
  if (!next.silent && next.storeHistory) {
    send(next.header, "iopub", "execute_input", {
      code: next.code,
      execution_count: cells.executionCount + 1,
    });
  }
  const frame = JSON.stringify({ t: "exec", code: next.code }) + "\n";
  try {
    live.mk.ptyMasterWrite(live.pty, new TextEncoder().encode(frame));
  } catch (error) {
    finishCell({
      t: "error",
      ename: "KernelGone",
      evalue: `the guest could not be reached: ${
        error instanceof Error ? error.message : String(error)
      }`,
      traceback: [],
    });
    finishCell({ t: "done", count: cells.executionCount + 1 });
  }
}

type GuestFrame =
  | { t: "ready" }
  | { t: "stream"; name: "stdout" | "stderr"; text: string }
  | { t: "result"; text: string }
  | { t: "error"; ename: string; evalue: string; traceback: string[] }
  | { t: "done"; count: number };

/** One frame from the guest: `ready` is the sandbox side's, the rest belong
 *  to the cell in progress. */
function handleFrame(frame: GuestFrame): void {
  if (frame.t === "ready") {
    // A fresh guest (boot or restart); a restored one never says it again.
    for (const waiter of [...readyWaiters]) waiter();
    return;
  }
  finishCell(frame);
}

function finishCell(frame: Exclude<GuestFrame, { t: "ready" }>): void {
  const current = cells.current;
  if (current === undefined) return;
  const parent = current.header;
  switch (frame.t) {
    case "stream":
      rememberOutput({ kind: "stream", name: frame.name, text: frame.text });
      if (!current.silent) {
        send(parent, "iopub", "stream", { name: frame.name, text: frame.text });
      }
      return;
    case "result":
      rememberOutput({ kind: "result", text: frame.text });
      if (!current.silent) {
        send(parent, "iopub", "execute_result", {
          execution_count: cells.executionCount + 1,
          data: { "text/plain": frame.text },
          metadata: {},
        });
      }
      return;
    case "error":
      cells.error = {
        ename: frame.ename,
        evalue: frame.evalue,
        traceback: frame.traceback,
      };
      rememberOutput({ kind: "error", ...cells.error });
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
      cells.outputTail = [];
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
    const image = await current.mk.sealSandbox({
      deadlineMs: SEAL_DEADLINE_MS,
    });
    if (live !== current || forgotten || generation !== sealGeneration) {
      return;
    }
    const sealedAt = Date.now();
    storeInFlight = storeSnapshot({
      image,
      pty: current.pty,
      pid: current.process.pid,
      sealedAt,
      kernelSha256: current.kernelSha256,
      pythonSet: sealSet?.id,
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
        status(text.trimEnd());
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
  cells.outputTail = [];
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
 * On the slim image, the Python set this kernel runs: the newest one in the
 * live index complete with its `python-seal` (the guest) -- or, when the
 * image ships python itself, the one at that python's build -- whose
 * `python` holds the standard library. The catalog is loaded checked (metadata
 * against the index, the index not expired); the index's signature is
 * verified only by the guest's `pkg`, which this kernel does not run. `id` names both releases exactly
 * (`name@version-build:sha256`); a snapshot records it and resumes only
 * under the same id. Undefined on the full image, whose pinned seal and
 * staged standard library are as before.
 */
type SealSet = {
  id: string;
  label: string;
  python: PinnedRelease & { url: string };
  seal: PinnedRelease & { url: string };
  /** The slim image ships this python itself (its pin's `python`): the
   * standard library is staged from the image, not from the archive. */
  stdlibFromImage: boolean;
};
let sealSet: SealSet | undefined;
/** The checked catalog `sealSet` was resolved from. */
let sealCatalog: Catalog | undefined;
/** The index_version the running guest's set was verified under, stored with
 * its seals. Not `sealCatalog`'s: this page cannot check the index's signature,
 * and a forged number would make later starts wait for an index that new. */
let setIndexVersion: number | undefined;
/** How the last start or restart failed. A restart starts again, unless only a
 * `reload` helps; after a failed restart, never from the stored notebook. */
let startFailure:
  | { message: string; reload: boolean; restarting: boolean }
  | undefined;

/** The slim image's Python set for this kernel, or `undefined` on the full
 * image. Throws, naming the set, when the set has no python-seal: the
 * panel says so and the kernel does not start.
 *
 * `recorded` is a suspended notebook's set: used, however much newer a set
 * is live, while the repository still offers its releases. Its image is that
 * very interpreter's memory, so no newer one can run it. */
async function resolveSealSet(
  recorded?: string,
): Promise<SealSet | undefined> {
  const pins = await playgroundPins();
  if (pins.browserImage === undefined) return undefined;
  // The python the slim image ships pins the set to its build, as for the
  // coordinator's install (src/packages.ts resolveSet).
  const installed = pythonInstallRequest(pins)?.installed ?? [];
  status("reading the Python set");
  const catalog = sealCatalog ?? await loadCatalog(undefined, undefined, true);
  sealCatalog = catalog;
  const own = recorded === undefined
    ? undefined
    : recordedSealSet(catalog, recorded, installed);
  if (own !== undefined) return asSealSet(own[0], own[1], installed);
  // Complete with its seal: the newest set this kernel can run, which may
  // be older than the newest the coordinator installs while a seal is
  // still to be published.
  let resolved: (PinnedRelease & { url: string })[];
  try {
    resolved = resolveSet(catalog, [...PYTHON_SET, SEAL_PACKAGE], installed);
  } catch {
    throw new Error(
      `Suspend/Resume is not available: no Python set in the repository has a ${SEAL_PACKAGE}${
        installed.length === 0
          ? ""
          : ` at the slim image's python ${installed[0].version}-${
            installed[0].build
          }`
      }`,
    );
  }
  // The set's own members, by name (each with its own build spelling).
  return asSealSet(
    resolved[PYTHON_SET.indexOf("python")],
    resolved[resolved.length - 1],
    installed,
  );
}

function asSealSet(
  python: SealSet["python"],
  seal: SealSet["seal"],
  installed: readonly InstalledRelease[],
): SealSet {
  return {
    id: sealSetId([python, seal]),
    label: `${python.version}-${python.build}`,
    python,
    seal,
    stdlibFromImage: installed.length > 0,
  };
}

/** This kernel's archives: a cache of its own, so the coordinator's
 * install (which keeps only the archives it installed) never drops the
 * seal. The set's verifying install prunes it to the entries it used: the
 * set's two archives, their signatures, and any dependency pkg added. */
function sealCache() {
  return browserArchiveCache("yurt-python-seal-v1");
}

/**
 * Have the guest's own `pkg` verify the set before this kernel runs it: a
 * short-lived sandbox on the slim image runs `sudo pkg install python@V-B
 * python-seal@V-B` -- the index's and both archives' Sigstore signatures,
 * their sha256s, their files -- and is then disposed of. A python the image
 * already ships is not fetched, so not named: its standard library is
 * staged from the image (src/python_install.ts `sealVerification`). The archives it
 * verified are the bytes this kernel then reads, from the same cache by the
 * same sha256. A refusal is the boot's failure, named. Returns the number of
 * the index pkg checked: not the one the page read before, which nobody did.
 */
async function verifySealSet(
  set: SealSet,
  isolated: boolean,
): Promise<number> {
  status(`verifying the Python ${set.label} set (pkg install)`);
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
    // pkg verifies what it fetches: not a python the image already has
    // (whose standard library then comes from the image, by its sha256).
    const { verify } = sealVerification(
      [set.python, set.seal],
      await installedReleases(session.files) ?? [],
      set.stdlibFromImage,
    );
    let indexVersion: number | undefined;
    await installPackage(
      {
        label: "Suspend/Resume",
        releases: verify,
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
      `Suspend/Resume is not available: the Python ${set.label} set did not verify: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  } finally {
    (session.dispose ?? session.stop)();
  }
}

/** How a stored image's set is named to the user. */
function setLabel(id: string | undefined): string {
  if (id === undefined) return "the full image's pinned interpreter";
  const python = /python@([^:;]+)/.exec(id)?.[1];
  return python === undefined ? id : `Python set ${python}`;
}

/** Why `stored` cannot resume here, or `undefined` when it can: it was
 * sealed with another Python set (or before sets) than this page runs. */
function setMismatch(stored: StoredSnapshot): string | undefined {
  const now = sealSet?.id;
  if (stored.pythonSet === now) return undefined;
  // On a page with sets, one it can use is the one it runs (resolveSealSet).
  // Why it cannot is not known here: withdrawn, changed, not in an older
  // index, or not the slim image's python.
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
      if (live?.process !== process) return;
      status(`the Python process exited with ${code}`);
      failAllCells(`the kernel's Python process exited with ${code}`);
    },
    (error) => {
      if (live?.process !== process) return;
      const reason = error instanceof Error ? error.message : String(error);
      status(`the Python process failed: ${reason}`);
      failAllCells(`the kernel's Python process failed: ${reason}`);
    },
  );
  return stopPump;
}

/** Spawn the cell server in `mk`; resolves once it has said `ready`. */
async function spawnCellServer(
  mk: KernelHostInterface,
): Promise<{ process: UserProcess; pty: number; stopPump: () => void }> {
  if (guestBytes === undefined) {
    status("loading Python");
    guestBytes = sealSet === undefined
      // Published in parts like the image (Cloudflare Pages' 25 MiB cap).
      ? await fetchDemoFile(GUEST_PATH, partsFetch())
      // The set's interpreter, read out of its python-seal archive.
      : await readYurtimgFile(
        await fetchRelease(sealSet.seal, { cache: await sealCache() }),
        SEAL_WASM_PATH,
      );
  }
  status("starting Python");
  const process = await mk.spawnUserProcessWithArgsAsync(guestBytes, [
    s("python3"),
    s(CELL_SERVER_GUEST_PATH),
  ], {
    PYTHONHOME: "/usr/local",
    // The staged stdlib has no __pycache__ and the ramfs is imaged on every
    // seal; compile at import rather than grow the image with .pyc files.
    PYTHONDONTWRITEBYTECODE: "1",
    HOME: "/root",
    PATH: "/usr/local/bin:/bin",
    TERM: "dumb",
    // The reader's clock, as in the panel's times.
    TZ: posixTimeZone(new Date().getTimezoneOffset()),
  });
  const pty = mk.attachHostPty(process.pid);
  const ready = new Promise<void>((resolve, reject) => {
    const seen = () => {
      readyWaiters.delete(seen);
      resolve();
    };
    readyWaiters.add(seen);
    process.runStartAsync().then(
      (code) => reject(new Error(`Python exited ${code} before it was ready`)),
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
  if (sealSet === undefined) {
    status("loading the image");
    const image = await fetchPlaygroundBytes("./playground.yurtimg");
    status("staging the Python stdlib");
    await stageYurtimg(mk, image, new Map(), stagedPath);
  } else {
    // The slim image's /etc and shell commands, and the standard library of the set's own
    // python package: the one this interpreter was built with -- the
    // image's own when it ships that python, else the package archive's.
    status("loading the image");
    const image = await fetchPlaygroundBytes(SLIM_IMAGE_PATH);
    await stageYurtimg(
      mk,
      image,
      new Map(),
      sealSet.stdlibFromImage ? stagedPath : stagedSystemPath,
    );
    if (!sealSet.stdlibFromImage) {
      status(`staging the Python ${sealSet.label} stdlib`);
      const python = await fetchRelease(sealSet.python, {
        cache: await sealCache(),
      });
      await stageYurtimg(mk, python, new Map(), stagedPath);
    }
  }
  if (cellServer === undefined) {
    cellServer = await fetchDemoFile(CELL_SERVER_PATH);
  }
  writeRamfsFile(mk, CELL_SERVER_GUEST_PATH, cellServer);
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
      // A record from an earlier build (the tail was a string once) is
      // restored without its tail rather than trusted: a wrong shape here
      // throws inside the pty pump and silences the cell for good.
      cells.outputTail = Array.isArray(saved.outputTail)
        ? saved.outputTail.filter((chunk) =>
          chunk !== null && typeof chunk === "object" && "kind" in chunk
        )
        : [];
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
  // Nothing the guest writes from here reaches the page: what is unread
  // stays in the pty and goes into the image, and Resume delivers it. Read
  // while the store below is awaited (the guest runs on until teardown), a
  // line would show now and again from the resumed guest.
  current.stopPump();
  try {
    const image = await current.mk.sealSandbox({
      deadlineMs: SEAL_DEADLINE_MS,
    });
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
      pythonSet: sealSet?.id,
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
    // Only on the set it was suspended with.
    const mismatch = setMismatch(stored);
    if (mismatch !== undefined) {
      throw new Error(
        `${mismatch}. Reload the page to continue on this set`,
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
    // Dropped by the restart that failed, unless that is what failed.
    if (startFailure.restarting) await clearSnapshot(recordKey);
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
    // The next one is a start from scratch: this set may have been withdrawn,
    // and the old kernel's memory is needed.
    startFailure = {
      message: `restart failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      reload: isGuestMemoryRefusal(error),
      restarting: true,
    };
    post({
      type: "snapshot",
      snapshot: { state: "failed", reload: startFailure.reload },
    });
    post({ type: "error", message: startFailure.message });
    current?.mk.dispose();
  }
}

/** Whatever starts the set's interpreter calls this first. (A resume runs
 * what its snapshot holds, sealed from verified bytes.) Most of a
 * start's time, so once a week per set (VERIFIED_FOR_MS): its archives are
 * still checked against the sha256s that were verified, wherever they are
 * read. */
async function ensureVerified(): Promise<void> {
  if (sealSet !== undefined) {
    const key = verifiedSetKey({
      pythonSet: sealSet.id,
      // A set is only resolved on a site that pins one.
      slimImage: (await playgroundPins()).browserImage!.sha256,
      stdlibFromImage: sealSet.stdlibFromImage,
      repoUrl: PACKAGE_REPO_URL,
      repoId: await packageRepoId(),
    });
    setIndexVersion = await verifiedUnder(key);
    if (setIndexVersion === undefined) {
      setIndexVersion = await verifySealSet(sealSet, isolatedPage);
      await recordVerified(key, setIndexVersion);
    }
  }
}

async function start(): Promise<void> {
  startFailure = undefined;
  // A start that is tried again reads the index again: the last one may have
  // failed for an index that was too old.
  sealCatalog = undefined;
  // And may resolve a newer set, whose interpreter is another one.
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
    startFailure = { message, reload, restarting: false };
    post({ type: "snapshot", snapshot: { state: "failed", reload } });
    throw new Error(message, { cause: error });
  }
}

/** Whether the stored notebook is this page's: no other tab can start. */
let claimed = false;

async function startOnce(): Promise<void> {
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
  let stored = await loadSnapshot(recordKey);
  // An image of another kernel build is dropped below, so its set is no
  // reason to stay on an older one.
  sealSet = await resolveSealSet(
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
  // A suspend resumes only on its own Python set, which `sealSet` now is
  // while the repository offers it. One sealed with a set withdrawn or
  // changed since (or the pinned seal before sets) is invalid here.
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
      // Nothing holds this page to the image's own set any more.
      sealSet = await resolveSealSet();
    }
  }
  await ensureVerified();
  live = await bootFresh(kernelBytes!, kernelSha!);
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
