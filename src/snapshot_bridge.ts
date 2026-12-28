/**
 * The page-side half of the suspend/resume notebook kernel: the same
 * send/receive pair as `lite_bridge.ts` gives the JupyterLite Yurt kernel,
 * over `src/notebook_kernel_worker.ts` instead of the ipykernel coordinator,
 * plus the suspend/resume controls the kernel plugin's panel drives.
 * Bundled to `public/snapshot-bridge.js` and imported by the `jupyterlite/`
 * extension at runtime for the `yurt-snapshot` kernelspec.
 */
import { guardPhoneBoot } from "./bridge_status.ts";
import { deviceClass, notebookPlanPlatform } from "./device.ts";
import { mountMemoryRefusedBanner } from "./memory_refused.ts";
import { attachGuestWorkerFactory } from "./page_worker_bridge.ts";
import { maybeFrom, renameIn } from "./notebook_claim.ts";
import type { JupyterMessage } from "./jupyter_protocol.ts";
import type {
  JupyterChannel,
  JupyterRequestChannel,
} from "./jupyter_transport.ts";
import type {
  NotebookKernelFromWorker,
  SnapshotState,
} from "./notebook_kernel_worker.ts";
import { watchServerSession } from "./server_session.ts";
import { siteUrl } from "./site_url.ts";
import { paceStreams } from "./stream_pace.ts";

export type { SnapshotState };

export type SnapshotKernelBridge = {
  /** Resolves once the kernel is running: the first boot, or the latest
   * restart. */
  readonly ready: Promise<void>;
  /** Replace the guest Python with a fresh process; `ready` follows it. */
  restart(): Promise<void>;
  /** `restart`, but only if the kernel is not running: its last start or
   * restart failed. Every notebook that saw it fail asks for this, and only
   * the first may start it: another would replace the guest that came back,
   * and drop the stored notebook in it. */
  retry(): Promise<void>;
  send(message: JupyterMessage, channel: JupyterRequestChannel): void;
  onMessage(
    listener: (message: JupyterMessage, channel: JupyterChannel) => void,
  ): () => void;
  onStatus(listener: (text: string) => void): () => void;
  /** The worker's failures alone (they reach `onStatus` too): what the
   * panel keeps on screen instead of clearing it at the next state. */
  onError(listener: (text: string) => void): () => void;
  /** Seal the sandbox into the browser's IndexedDB and tear it down. */
  suspend(): void;
  /** Bring the sealed sandbox back; a running cell continues. */
  resume(): void;
  /** Drop the stored image; the next boot starts fresh. */
  forget(): void;
  onSnapshot(listener: (state: SnapshotState) => void): () => void;
  /** The last snapshot state announced. */
  readonly snapshot: SnapshotState;
  /** After a restore on a fresh page, the cell the guest is still running:
   * re-running it in the notebook takes its continuation (#109). Cleared
   * once its notebook sends any cell. */
  readonly pendingCell: PendingCell | undefined;
  /** Whether the notebook at `path`, which has a cell with that text, may take
   * it. A cell that names no notebook goes to the first one to ask. */
  claimPendingCell(path: string): boolean;
  /** The page renamed a notebook: its running cell stays its own. */
  renameNotebook(from: string, to: string): void;
};

export type PendingCell = {
  /** It finished: no cell waits for it any more. */
  ended?: true;
  code: string;
  executionCount: number;
  /** The path of the notebook the cell is in, if known. */
  notebook?: string;
  cellId?: string;
};

let bridge: SnapshotKernelBridge | undefined;

/** One sandbox per page: every kernel the frontend starts shares it. */
export function startSnapshotKernel(
  workerUrl = siteUrl("./notebook_kernel.bundle.js"),
): SnapshotKernelBridge {
  if (bridge !== undefined) return bridge;
  const bootOver = guardPhoneBoot(document, "snapshot");
  const worker = new Worker(workerUrl);
  watchServerSession(worker);
  attachGuestWorkerFactory(worker);
  const messageListeners = new Set<
    (message: JupyterMessage, channel: JupyterChannel) => void
  >();
  const statusListeners = new Set<(text: string) => void>();
  const errorListeners = new Set<(text: string) => void>();
  const snapshotListeners = new Set<(state: SnapshotState) => void>();
  let snapshot: SnapshotState = { state: "booting" };
  let pendingCell: PendingCell | undefined;
  let resolveReady: () => void = () => {};
  let rejectReady: (error: Error) => void = () => {};
  const arm = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
  let ready = arm();
  const askRestart = (): Promise<void> => {
    const next = arm();
    // The page may stop listening for the cell once it restarts.
    output.flush();
    worker.postMessage({ type: "jupyter-restart" });
    return next;
  };
  const output = paceStreams((message, channel) => {
    for (const listener of messageListeners) listener(message, channel);
  });
  worker.onmessage = (event: MessageEvent<NotebookKernelFromWorker>) => {
    const msg = event.data;
    if (msg.type !== "jupyter-message") output.flush();
    switch (msg.type) {
      case "status":
        for (const listener of statusListeners) listener(msg.text);
        return;
      case "error":
        for (const listener of statusListeners) listener(msg.message);
        for (const listener of errorListeners) listener(msg.message);
        bootOver();
        rejectReady(new Error(msg.message));
        return;
      case "notebook-ready":
      case "jupyter-restarted":
        // A cell died with its guest; taken now, it would run again.
        if (msg.type === "jupyter-restarted") pendingCell = undefined;
        bootOver();
        resolveReady();
        return;
      case "jupyter-message":
        output.add(msg.message, msg.channel);
        return;
      case "snapshot":
        snapshot = msg.snapshot;
        for (const listener of snapshotListeners) listener(msg.snapshot);
        return;
      case "pending-cell":
        pendingCell = {
          code: msg.code,
          executionCount: msg.executionCount,
          notebook: msg.notebook,
          cellId: msg.cellId,
        };
        return;
      case "pending-cell-cleared":
        // Still worth re-running when the worker can answer from its
        // record (the cell finished during the reopen: its output shows
        // up, nothing executes twice); not when the guest died.
        if (!msg.answerable) pendingCell = undefined;
        else if (pendingCell !== undefined) pendingCell.ended = true;
        // The panel may have said that cells wait for it.
        for (const listener of snapshotListeners) listener(snapshot);
        return;
      case "memory-refused":
        mountMemoryRefusedBanner(document);
        return;
    }
  };
  worker.onerror = (event) => {
    const message = event.message || "notebook kernel worker failed";
    for (const listener of errorListeners) listener(message);
    bootOver();
    rejectReady(new Error(message));
  };
  worker.postMessage({
    type: "start",
    isolated: globalThis.crossOriginIsolated === true,
    // 1 GiB on every device, a phone included: this sandbox is one Python
    // process, restored from the ready image, and an iPhone ran, suspended
    // and resumed it so (#572).
    fullKernelMemory: true,
    platform: notebookPlanPlatform(deviceClass()),
    notebook: new URLSearchParams(location.search).get("path") ?? "",
  });
  bridge = {
    get ready() {
      return ready;
    },
    get snapshot() {
      return snapshot;
    },
    restart() {
      ready = ready.catch(() => {}).then(askRestart);
      return ready;
    },
    retry() {
      ready = ready.catch(askRestart);
      return ready;
    },
    send(message, channel) {
      if (
        message.header.msg_type === "execute_request" &&
        maybeFrom(message, pendingCell?.notebook)
      ) {
        pendingCell = undefined;
      }
      worker.postMessage({ type: "jupyter-send", message, channel });
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    suspend() {
      worker.postMessage({ type: "suspend" });
    },
    resume() {
      worker.postMessage({ type: "resume" });
    },
    forget() {
      worker.postMessage({ type: "forget" });
    },
    onSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => snapshotListeners.delete(listener);
    },
    get pendingCell() {
      return pendingCell;
    },
    claimPendingCell(path) {
      if (pendingCell === undefined) return false;
      pendingCell.notebook ??= path;
      return pendingCell.notebook === path;
    },
    renameNotebook(from, to) {
      renameIn(pendingCell, from, to);
      worker.postMessage({ type: "notebook-renamed", from, to });
    },
  };
  return bridge;
}
