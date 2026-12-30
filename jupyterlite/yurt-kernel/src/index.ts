/**
 * JupyterLite kernel plugin for the Yurt playground.
 *
 * JupyterLite supplies the JupyterLab / Notebook frontend and a browser-side
 * Jupyter Server API; this plugin registers two kernelspecs:
 *
 * - `yurt`: the unmodified ipykernel running inside the Yurt sandbox on
 *   this page. Messages are relayed verbatim to the guest's ZMQ sockets
 *   through the playground's coordinator Worker (`playground-bridge.js`);
 *   nothing executes in the browser.
 * - `yurt-snapshot`: one CPython process in a sandbox that can be suspended
 *   (sealed into IndexedDB) and resumed, mid-cell, through
 *   `snapshot-bridge.js`. A floating panel carries the two buttons.
 *
 * Both bridges present the same send/receive pair, so one kernel class
 * serves both specs.
 */
import {
  JupyterFrontEnd,
  JupyterFrontEndPlugin,
} from "@jupyterlab/application";
import { INotebookTracker, NotebookActions } from "@jupyterlab/notebook";
import type { KernelMessage } from "@jupyterlab/services";
import { IKernel, IKernelClient, IKernelSpecs } from "@jupyterlite/services";
import { ISignal, Signal } from "@lumino/signaling";
import { outputFramePlugin } from "./output_frame";

type RequestChannel = "shell" | "control" | "stdin";
type Channel = RequestChannel | "iopub";
type PendingRequest = {
  message: KernelMessage.IMessage;
  internal: boolean;
  resolve: () => void;
};

/** Shape of `playground-bridge.js` (see `src/lite_bridge.ts`). */
type PlaygroundKernelBridge = {
  /** The first boot, then the latest restart. */
  readonly ready: Promise<void>;
  /** Replace the guest ipykernel with a fresh process. */
  restart(): Promise<void>;
  send(message: KernelMessage.IMessage, channel: RequestChannel): void;
  onMessage(
    listener: (message: KernelMessage.IMessage, channel: Channel) => void,
  ): () => void;
  onStatus(listener: (text: string) => void): () => void;
};

type SnapshotState =
  | { state: "booting" }
  /** The start or restart failed. A restart tries again, unless only a
   *  `reload` can help. */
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

/** Shape of `snapshot-bridge.js` (see `src/snapshot_bridge.ts`). */
type SnapshotKernelBridge = PlaygroundKernelBridge & {
  /** The worker's failures; absent from a bridge older than it. */
  onError?(listener: (text: string) => void): () => void;
  suspend(): void;
  resume(): void;
  /** `restart`, unless the kernel runs again since it failed. */
  retry(): Promise<void>;
  forget(): void;
  onSnapshot(listener: (state: SnapshotState) => void): () => void;
  readonly snapshot: SnapshotState;
  readonly pendingCell:
    | {
      code: string;
      executionCount: number;
      notebook?: string;
      cellId?: string;
      ended?: true;
    }
    | undefined;
  /** Whether the notebook at `path` may take that cell. */
  claimPendingCell(path: string): boolean;
  renameNotebook(from: string, to: string): void;
};

type BridgeModule = {
  startPlaygroundKernel(coordinatorUrl?: string): PlaygroundKernelBridge;
};

type SnapshotBridgeModule = {
  startSnapshotKernel(workerUrl?: string): SnapshotKernelBridge;
};

/** The playground's site root: the JupyterLite site is its `jupyter/`, so
 * one level above the lite base URL. The same build serves `/` in
 * production and a path on a GitHub Pages preview; set at activation. */
let siteRoot: URL | undefined;

function siteFile(name: string): string {
  if (siteRoot === undefined) throw new Error("the plugin is not active");
  return new URL(name, siteRoot).href;
}

const SNAPSHOT_KERNEL = "yurt-snapshot";
const BRIDGE_FILE = "playground-bridge.js";
const SNAPSHOT_BRIDGE_FILE = "snapshot-bridge.js";
const MAX_TRACKED_REQUESTS = 4096;
/** ipykernel answers interrupt_request from its control thread even while
 * a cell runs, so a missing reply means a wedged kernel; do not hang the
 * frontend on it. */
const INTERRUPT_REPLY_TIMEOUT_MS = 10_000;
/** JupyterLite hands a message to the notebook a few ms late, from a timer. */
const HANDED_ON_MS = 50;

/** Live kernels by id, so the client's interrupt can reach the right one. */
const kernels = new Map<string, YurtKernel>();

let bridgePromise: Promise<PlaygroundKernelBridge> | undefined;
let snapshotBridgePromise: Promise<SnapshotKernelBridge> | undefined;

/** One sandbox per page, booted on first use and shared by every kernel. */
function bridge(): Promise<PlaygroundKernelBridge> {
  if (bridgePromise === undefined) {
    // Same-origin runtime import: the bridge is built by the playground's
    // deno bundle, not by this extension's webpack.
    bridgePromise = import(/* webpackIgnore: true */ siteFile(BRIDGE_FILE)).then(
      (module: BridgeModule) => module.startPlaygroundKernel(),
    );
  }
  return bridgePromise;
}

/** The suspend/resume sandbox: its own worker, and the panel with it. */
function snapshotBridge(
  tracker: INotebookTracker | null,
): Promise<SnapshotKernelBridge> {
  if (snapshotBridgePromise === undefined) {
    snapshotBridgePromise = import(
      /* webpackIgnore: true */ siteFile(SNAPSHOT_BRIDGE_FILE)
    ).then((module: SnapshotBridgeModule) => {
      const b = module.startSnapshotKernel();
      mountSnapshotPanel(b, tracker);
      return b;
    });
  }
  return snapshotBridgePromise;
}

// ── The suspend/resume panel ──────────────────────────────────────────────

function formatBytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

function describeSnapshot(state: SnapshotState): string {
  switch (state.state) {
    case "booting":
      return "booting the sandbox…";
    case "failed":
      return `not started; ${
        state.reload ? "reload the page" : "restart the kernel"
      } to try again`;
    case "running": {
      // Both can hold: a resumed kernel keeps sealing while cells run, and
      // the line must say so, or the tab looks unsafe to close.
      const at = (t: number) => new Date(t).toLocaleTimeString();
      const resumed = state.restoredFrom === undefined
        ? undefined
        : `resumed from the image sealed at ${at(state.restoredFrom)}`;
      const sealed = state.sealedAt === undefined
        ? undefined
        : `sealed ${resumed === undefined ? "" : "again "}at ${
          at(state.sealedAt)
        } (every 10 s while a cell runs; press Suspend, or save the notebook, before you close the tab)`;
      const parts = [resumed, sealed].filter((p) => p !== undefined);
      return parts.length === 0 ? "running" : `running — ${parts.join("; ")}`;
    }
    case "sealing":
      return {
        cell: "suspending: waiting for the cell to print, sleep or end…",
        image: "suspending: taking the image…",
        store: "suspending: storing the image…",
      }[state.step];
    case "suspended":
      return `suspended: ${
        formatBytes(state.bytes)
      } sealed in ${state.ms} ms, in IndexedDB`;
    case "resuming":
      return "resuming…";
  }
}

/** What became of the notebooks a Suspend saves. */
type SaveOutcome = { saved: number; unsaved: string[] };

/**
 * Save the notebooks that run on this sandbox: its image holds Python, not
 * the outputs on the page. Never throws. JupyterLab shows why a save failed.
 */
async function saveNotebooks(
  tracker: INotebookTracker | null,
  /** Not these: they were just refused, and JupyterLab said so. */
  refused: string[] = [],
): Promise<SaveOutcome> {
  const unsaved = [...refused];
  const saves: Promise<void>[] = [];
  let saved = 0;
  tracker?.forEach((panel) => {
    if (panel.sessionContext.session?.kernel?.name !== SNAPSHOT_KERNEL) return;
    const { context } = panel;
    if (refused.includes(context.path)) return;
    if (!context.canSave) {
      // Read-only.
      if (context.model.dirty) unsaved.push(context.path);
      return;
    }
    saves.push(context.save().then(() => {
      saved++;
    }, () => {
      unsaved.push(context.path);
    }));
  });
  await Promise.all(saves);
  return { saved, unsaved };
}

function describeSave(saved: SaveOutcome | undefined): string {
  if (saved === undefined) return "; saving the notebook…";
  if (saved.unsaved.length === 0) {
    // Not for a console, nor a notebook that was closed.
    return saved.saved === 0
      ? ""
      : "; the notebook was saved with it (save it again if you edit it)";
  }
  return `; ${saved.unsaved.join(", ")} was not saved: closing the tab loses ` +
    "its new outputs and edits";
}

/**
 * A small fixed panel on the page: the sandbox's state, Suspend, Resume,
 * and a status line. Plain DOM rather than a JupyterLab toolbar item so it
 * is the same in the Notebook and Lab interfaces and needs no settings
 * schema.
 */
function mountSnapshotPanel(
  b: SnapshotKernelBridge,
  tracker: INotebookTracker | null,
): void {
  const panel = document.createElement("div");
  panel.className = "yurt-snapshot-panel";
  panel.innerHTML = `
    <div class="yurt-snapshot-title">Yurt sandbox</div>
    <div class="yurt-snapshot-state"></div>
    <div class="yurt-snapshot-status"></div>
    <div class="yurt-snapshot-buttons">
      <button class="yurt-snapshot-suspend" type="button">Suspend</button>
      <button class="yurt-snapshot-resume" type="button">Resume</button>
    </div>`;
  const stateLine = panel.querySelector(".yurt-snapshot-state")!;
  const statusLine = panel.querySelector(".yurt-snapshot-status")!;
  const suspend = panel.querySelector<HTMLButtonElement>(
    ".yurt-snapshot-suspend",
  )!;
  const resume = panel.querySelector<HTMLButtonElement>(
    ".yurt-snapshot-resume",
  )!;
  /** The saves of the last Suspend, one after the other: JupyterLab takes
   *  two at once for a change by someone else, and asks about it. */
  let saving: Promise<SaveOutcome> | undefined;
  /** Their outcome, once the last one is over. */
  let saved: SaveOutcome | undefined;
  /** Again once suspended: a cell may have printed or ended since the click. */
  const saveSuspended = async () => {
    const mine = saving = (saving ?? saveNotebooks(tracker)).then(
      async (first) => {
        await new Promise((resolve) => setTimeout(resolve, HANDED_ON_MS));
        return saveNotebooks(tracker, first.unsaved);
      },
    );
    const outcome = await mine;
    if (saving !== mine) return;
    saved = outcome;
    if (b.snapshot.state === "suspended") showState(b.snapshot);
  };
  const showState = (state: SnapshotState) => {
    stateLine.textContent = describeSnapshot(state) +
      (state.state === "suspended" ? describeSave(saved) : "");
  };
  const render = (state: SnapshotState) => {
    // A Resume that failed is the same Suspend.
    if (state.state === "suspended" && shown?.state === "sealing") {
      void saveSuspended();
    }
    showState(state);
    panel.dataset.state = state.state;
    // The last periodic seal, for whoever wants to know the tab is safe to
    // close (the acceptance test does).
    if (state.state === "running" && state.sealedAt !== undefined) {
      panel.dataset.sealedAt = String(state.sealedAt);
    } else {
      delete panel.dataset.sealedAt;
    }
    suspend.disabled = state.state !== "running";
    resume.disabled = state.state !== "suspended";
    // A boot-time progress line ("starting Python") is stale once the
    // state moved on; only a message after that is worth keeping. A
    // failure is kept: clearing it left a sandbox that did not boot (an
    // image without python3) with an empty line and no word of why.
    if (state.state === "booting") clearError(); // a restart
    const refused = state.state === "running"
      ? state.notSuspended
      : state.state === "suspended"
      ? state.notResumed
      : undefined;
    if (refused !== undefined) {
      error = refused;
      statusLine.textContent = error;
    }
    if (b.pendingCell === undefined || b.pendingCell.ended) setNote("");
    // The same state again says only that a cell ended: a message that came
    // with it, such as why Python exited, stays.
    if (error === undefined && state !== shown) statusLine.textContent = note;
    shown = state;
  };
  let shown: SnapshotState | undefined;
  /** What cells wait for, shown until that cell ends or is taken. */
  let note = "";
  /** Changes the note alone: another message on the line stays. */
  const setNote = (text: string) => {
    const other = statusLine.textContent!.replace(note, "").trim();
    note = text;
    if (error !== undefined) return;
    statusLine.textContent = [other, note].filter(Boolean).join(" ");
  };
  /** The last failure, shown until the reader acts again. */
  let error: string | undefined;
  const clearError = () => {
    error = undefined;
    delete panel.dataset.error;
  };
  panelStatus = setNote;
  render(b.snapshot);
  b.onSnapshot(render);
  b.onStatus((text) => {
    if (error === undefined) statusLine.textContent = text;
  });
  b.onError?.((text) => {
    error = text;
    panel.dataset.error = text;
    statusLine.textContent = text;
  });
  suspend.addEventListener("click", () => {
    clearError();
    b.suspend();
    // Now, for a tab closed while the Suspend waits for the cell.
    saved = undefined;
    const before = saving;
    saving = before === undefined
      ? saveNotebooks(tracker)
      : before.then(() => saveNotebooks(tracker));
  });
  resume.addEventListener("click", () => {
    clearError();
    b.resume();
  });
  document.body.appendChild(panel);
}

class YurtKernel implements IKernel {
  constructor(
    options: IKernel.IOptions,
    start: () => Promise<PlaygroundKernelBridge | SnapshotKernelBridge>,
    /** Adds to a request which notebook it is from. */
    private _address: (
      msg: KernelMessage.IMessage,
    ) => KernelMessage.IMessage = (msg) => msg,
  ) {
    this._id = options.id;
    this._name = options.name;
    this._location = options.location;
    this._sendMessage = options.sendMessage;
    this.ready = start().then(async (b) => {
      this._unsubscribe = b.onMessage((message, channel) =>
        this._fromKernel(message, channel)
      );
      try {
        await b.ready;
      } catch (error) {
        // Restarting this kernel must reach the worker, or a failed start or
        // restart could not be tried again. The coordinator cannot be asked:
        // it answers with a line that would hide why its boot failed.
        if ("retry" in b && !this._isDisposed) this._failed = b;
        throw error;
      }
      if (this._isDisposed) {
        this._unsubscribe?.();
        this._unsubscribe = undefined;
        return;
      }
      this._bridge = b;
    });
  }

  get id(): string {
    return this._id;
  }

  get name(): string {
    return this._name;
  }

  get location(): string {
    return this._location;
  }

  readonly ready: Promise<void>;

  get disposed(): ISignal<this, void> {
    return this._disposed;
  }

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  /**
   * JupyterLite disposes a kernel for both restart and shutdown, and starts
   * a new one afterwards on restart. Either way the guest process this
   * kernel talked to is finished: it is replaced by a fresh one, which kills
   * a running cell and drops every variable, and the next kernel's `ready`
   * waits for the replacement.
   */
  dispose(): void {
    if (this._isDisposed) return;
    this._isDisposed = true;
    kernels.delete(this._id);
    this._unsubscribe?.();
    for (const pending of this._pending.values()) pending.resolve();
    this._pending.clear();
    // The bridge is shared by every JupyterLite kernel on this page. A
    // restart replaces the guest for all clients, so release every other
    // client's old request state before replacing the process.
    if (this._failed !== undefined) {
      this._failed.retry().catch(() => {
        // The next kernel's `ready` reports the failure.
      });
    } else if (this._bridge !== undefined) {
      for (const kernel of kernels.values()) {
        kernel._prepareForGuestRestart();
      }
      this._bridge.restart().catch(() => {
        // The next kernel's `ready` reports the failure.
      });
    }
    this._disposed.emit(void 0);
  }

  /**
   * Interrupt the running cell: an `interrupt_request` on the control
   * channel, which ipykernel answers by sending itself SIGINT, raising
   * KeyboardInterrupt in the cell. Resolves on the reply or after a bound.
   */
  async interrupt(): Promise<void> {
    await this.ready;
    if (this._isDisposed) return;
    const msgId = crypto.randomUUID();
    this._internal.add(msgId);
    const request = {
      channel: "control",
      header: {
        msg_id: msgId,
        session: this._lastSession ?? this._id,
        username: "yurt",
        msg_type: "interrupt_request",
        version: "5.3",
        date: new Date().toISOString(),
      },
      parent_header: {},
      metadata: {},
      content: {},
      buffers: [],
    } as unknown as KernelMessage.IMessage;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        this.handleMessage(request),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            this._cancelled.add(msgId);
            this._pending.get(msgId)?.resolve();
            resolve();
          }, INTERRUPT_REPLY_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      this._internal.delete(msgId);
      this._sessions.delete(msgId);
      if (!timedOut) this._cancelled.delete(msgId);
      this._pending.delete(msgId);
    }
  }

  /**
   * Forward a client request to the guest kernel. A shell or control request
   * resolves when its reply arrives, which is what lets JupyterLite serialise
   * cell execution and stop on an error the way JupyterLab does; a stdin
   * reply has no reply of its own.
   */
  async handleMessage(msg: KernelMessage.IMessage): Promise<void> {
    await this.ready;
    if (this._isDisposed) return;
    const b = this._bridge!;
    const generation = this._generation;
    await b.ready;
    msg = this._address(msg);
    if (this._isDisposed) return;
    if (generation !== this._generation) {
      if (!this._internal.has(msg.header.msg_id)) {
        this._sendRestartMessages(msg);
      }
      return;
    }
    const channel = msg.channel as RequestChannel;
    const msgId = msg.header.msg_id;
    if (this._cancelled.delete(msgId)) return;
    this._sessions.set(msgId, msg.header.session);
    this._lastSession = msg.header.session;
    // The mapping outlives the reply: ipykernel publishes the request's
    // trailing `status: idle` on iopub after the shell reply. Bound it.
    if (this._sessions.size > MAX_TRACKED_REQUESTS) {
      this._sessions.delete(this._sessions.keys().next().value!);
    }
    if (channel === "stdin") {
      b.send(msg, channel);
      return;
    }
    const replied = new Promise<void>((resolve) => {
      this._pending.set(msgId, {
        message: msg,
        internal: this._internal.has(msgId),
        resolve,
      });
    });
    b.send(msg, channel);
    await replied;
  }

  /** Route a message the guest kernel emitted back to the frontend. */
  private _fromKernel(message: KernelMessage.IMessage, channel: Channel): void {
    if (this._isDisposed) return;
    const parentId = (message.parent_header as { msg_id?: string }).msg_id;
    const clientSession = parentId === undefined
      ? undefined
      : this._sessions.get(parentId);
    // ipykernel stamps everything it emits with its own session id, while
    // JupyterLite routes by the client session named in the header: shell
    // and control replies go to that one client, and an iopub message is
    // broadcast only after that lookup succeeds. So every message is
    // re-stamped with the session of the request it answers.
    if (channel === "iopub") {
      // Every kernel on this page shares one ipykernel; forward the output
      // of requests this kernel sent, plus kernel-wide status with no parent
      // (attributed to whichever client last spoke).
      if (parentId !== undefined && clientSession === undefined) return;
      const session = clientSession ?? this._lastSession;
      if (session === undefined) return;
      this._sendMessage({
        ...message,
        channel,
        header: { ...message.header, session },
      } as KernelMessage.IMessage);
      if (
        parentId !== undefined &&
        message.header.msg_type === "status" &&
        (message.content as { execution_state?: string }).execution_state ===
          "idle"
      ) {
        if (this._awaitingIdle.delete(parentId)) {
          this._sessions.delete(parentId);
        } else {
          const pending = this._pending.get(parentId);
          if (
            pending?.message.channel === "shell" &&
            pending.message.header.msg_type === "execute_request"
          ) {
            this._idleBeforeReply.add(parentId);
          }
        }
      }
      return;
    }
    if (clientSession === undefined) return;
    if (!this._internal.has(parentId!)) {
      // A reply to something this plugin sent on its own (interrupt) has no
      // frontend future waiting for it; only the pending resolve below.
      const routed = {
        ...message,
        channel,
        header: { ...message.header, session: clientSession },
      };
      this._sendMessage(routed as KernelMessage.IMessage);
    }
    const pending = this._pending.get(parentId!);
    if (pending !== undefined) {
      this._pending.delete(parentId!);
      if (
        pending.message.channel === "shell" &&
        pending.message.header.msg_type === "execute_request"
      ) {
        if (this._idleBeforeReply.delete(parentId!)) {
          this._sessions.delete(parentId!);
        } else {
          this._awaitingIdle.set(parentId!, pending.message);
        }
      }
      pending.resolve();
    }
  }

  /** Drop requests and session mappings that belong to a guest being replaced. */
  private _prepareForGuestRestart(): void {
    this._generation++;
    for (const pending of this._pending.values()) {
      if (!pending.internal) this._sendRestartMessages(pending.message);
      pending.resolve();
    }
    this._pending.clear();
    for (const message of this._awaitingIdle.values()) {
      this._sendIdleMessage(message);
    }
    this._awaitingIdle.clear();
    this._idleBeforeReply.clear();
    this._sessions.clear();
    this._internal.clear();
    this._lastSession = undefined;
  }

  private _sendRestartMessages(message: KernelMessage.IMessage): void {
    const parent = message.header;
    const reply = {
      channel: message.channel,
      header: {
        ...parent,
        msg_id: crypto.randomUUID(),
        msg_type: parent.msg_type === "execute_request"
          ? "execute_reply"
          : `${parent.msg_type.replace(/_request$/, "")}_reply`,
        date: new Date().toISOString(),
      },
      parent_header: parent,
      metadata: {},
      content: {
        status: "error",
        ename: "KernelRestarted",
        evalue: "Kernel restarted before the request completed",
        traceback: [],
      },
      buffers: [],
    } as unknown as KernelMessage.IMessage;
    this._sendMessage(reply);
    this._sendIdleMessage(message);
  }

  private _sendIdleMessage(message: KernelMessage.IMessage): void {
    const parent = message.header;
    const idle = {
      channel: "iopub",
      header: {
        ...parent,
        msg_id: crypto.randomUUID(),
        msg_type: "status",
        session: parent.session,
        date: new Date().toISOString(),
      },
      parent_header: parent,
      metadata: {},
      content: { execution_state: "idle" },
      buffers: [],
    } as unknown as KernelMessage.IMessage;
    this._sendMessage(idle);
  }

  private _id: string;
  private _name: string;
  private _location: string;
  private _sendMessage: IKernel.SendMessage;
  private _bridge: PlaygroundKernelBridge | undefined;
  /** The bridge of a kernel that did not start: it never had the guest. */
  private _failed: SnapshotKernelBridge | undefined;
  private _unsubscribe: (() => void) | undefined;
  private _pending = new Map<string, PendingRequest>();
  private _awaitingIdle = new Map<string, KernelMessage.IMessage>();
  private _idleBeforeReply = new Set<string>();
  private _sessions = new Map<string, string>();
  private _internal = new Set<string>();
  private _lastSession: string | undefined;
  private _isDisposed = false;
  private _generation = 0;
  private _cancelled = new Set<string>();
  private _disposed = new Signal<this, void>(this);
}

/** The open notebook whose session owns this kernel: with `cellId`, the one
 * with that cell, as two notebooks can be on one kernel. */
function notebookPanel(
  tracker: INotebookTracker | null,
  kernelId: string,
  cellId?: string,
) {
  return tracker?.find((widget) =>
    widget.sessionContext.session?.kernel?.id === kernelId &&
    (cellId === undefined ||
      widget.content.widgets.some((cell) => cell.model.id === cellId))
  );
}

/** The cell in progress a reopened notebook takes, if its text was changed
 * since it started: the worker knows it by the text it runs. */
let taken: { cellId: string; code: string } | undefined;

/** `msg` with the path of the notebook that has the cell it runs. A console's
 * has no cell. */
function addressed(
  msg: KernelMessage.IMessage,
  tracker: INotebookTracker | null,
  kernelId: string,
): KernelMessage.IMessage {
  const cellId = msg.metadata.cellId;
  if (typeof cellId !== "string") return msg;
  if (msg.header.msg_type === "execute_request" && taken?.cellId === cellId) {
    msg = { ...msg, content: { ...msg.content, code: taken.code } };
    taken = undefined;
  }
  const yurt_notebook = notebookPanel(tracker, kernelId, cellId)?.context.path;
  if (yurt_notebook === undefined) return msg;
  return { ...msg, metadata: { ...msg.metadata, yurt_notebook } };
}

/**
 * A reopened notebook whose sandbox came back mid-cell (#109): find that
 * cell -- the one with its id, or else with the source the guest is still
 * running, in the notebook it was running in: others on the page may hold the
 * same text -- and run it, so its request becomes the parent of the
 * continuation (the worker binds the request rather than running the code
 * again, and replays what the cell had printed). The notebook attaches to its
 * kernel a little after the kernel is ready, so this looks for it for a while.
 */
async function takePendingCell(
  b: SnapshotKernelBridge,
  tracker: INotebookTracker | null,
  kernelId: string,
): Promise<void> {
  if (tracker === null) return;
  for (let attempt = 0; attempt < 100; attempt++) {
    const pending = b.pendingCell;
    if (pending === undefined) return;
    // Only the notebook whose session owns this kernel: a fallback to the
    // current notebook would run the cell in the wrong one, or run it
    // against no kernel (a silent no-op) and end the wait for good.
    const panel = notebookPanel(tracker, kernelId);
    // Another notebook's cell waits for that one to be opened.
    if (
      panel !== undefined && pending.notebook !== undefined &&
      panel.context.path !== pending.notebook
    ) {
      if (!pending.ended) {
        panelStatus?.(
          `A cell of ${pending.notebook} is still running; new cells wait ` +
            "until it ends -- open that notebook to see it, or Interrupt " +
            "the kernel to stop it.",
        );
      }
      return;
    }
    const code = panel?.content.widgets.filter((cell) =>
      cell.model.type === "code"
    ) ?? [];
    // By its id if its text was changed since; JupyterLab runs no empty cell.
    const cell = code.find((cell) =>
      cell.model.id === pending.cellId &&
      cell.model.sharedModel.getSource().trim() !== ""
    ) ?? code.find((cell) =>
      cell.model.sharedModel.getSource() === pending.code
    );
    if (panel !== undefined && cell !== undefined) {
      if (!b.claimPendingCell(panel.context.path)) return;
      panelStatus?.("");
      taken = cell.model.sharedModel.getSource() === pending.code
        ? undefined
        : { cellId: cell.model.id, code: pending.code };
      panel.content.activeCellIndex = panel.content.widgets.indexOf(cell);
      await NotebookActions.run(panel.content, panel.sessionContext);
      return;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, 100)
    );
  }
  // The saved notebook has neither that cell nor one with its source, so the
  // continuation has no cell to land in; the guest keeps running it and the
  // next cell queues behind it.
  const line = "the restored sandbox is still running a cell this notebook " +
    "does not contain; its output cannot be shown -- Interrupt the " +
    "kernel to free it";
  console.warn(`yurt-snapshot: ${line}`);
  panelStatus?.(line);
}

/** The panel's status line, once mounted. */
let panelStatus: ((text: string) => void) | undefined;

const plugin: JupyterFrontEndPlugin<void> = {
  id: "@yurt/jupyterlite-yurt-kernel:plugin",
  autoStart: true,
  requires: [IKernelSpecs, IKernelClient],
  // INotebookTracker is NOT declared here, not even as optional: that
  // would order this plugin's activation after the notebook tracker's,
  // and by then the kernel-spec manager has fetched its list in some
  // browsers (Chrome 153, not Playwright's Chromium) -- the specs
  // registered below never showed up and the notebook offered "No
  // Kernel". The tracker is resolved when a kernel is created instead.
  activate: (
    app: JupyterFrontEnd,
    kernelspecs: IKernelSpecs,
    client: IKernelClient,
  ) => {
    siteRoot = new URL(
      "../",
      new URL(app.serviceManager.serverSettings.baseUrl, location.href),
    );
    app.serviceManager.contents.fileChanged.connect((_, change) => {
      const from = change.oldValue?.path;
      const to = change.newValue?.path;
      if (change.type !== "rename" || !from || !to) return;
      snapshotBridgePromise?.then((b) => b.renameNotebook(from, to), () => {});
    });
    // JupyterLite's kernel client implements interrupt by cancelling the
    // cells it has queued; the kernel itself is never told. The frontend's
    // KernelConnection calls this method, so wrap it: the guest kernel
    // gets its interrupt_request first, then the queue is cancelled.
    const cancelQueued = client.interrupt.bind(client);
    client.interrupt = async (kernelId: string): Promise<void> => {
      await kernels.get(kernelId)?.interrupt();
      await cancelQueued(kernelId);
    };
    kernelspecs.register({
      spec: {
        name: "yurt",
        display_name: "Python 3 (Yurt sandbox)",
        language: "python",
        argv: [],
        resources: {
          "logo-32x32": "",
          "logo-64x64": "",
        },
      },
      create: async (options: IKernel.IOptions): Promise<IKernel> => {
        const kernel = new YurtKernel(options, bridge);
        kernels.set(options.id, kernel);
        return kernel;
      },
    });
    kernelspecs.register({
      spec: {
        name: SNAPSHOT_KERNEL,
        display_name: "Python 3 (Yurt, suspend/resume)",
        language: "python",
        argv: [],
        resources: {
          "logo-32x32": "",
          "logo-64x64": "",
        },
      },
      create: async (options: IKernel.IOptions): Promise<IKernel> => {
        const tracker = await app.resolveOptionalService(INotebookTracker);
        const kernel = new YurtKernel(
          options,
          () => snapshotBridge(tracker),
          (msg) => addressed(msg, tracker, options.id),
        );
        kernels.set(options.id, kernel);
        // A failed boot is reported through `ready` itself; nothing to add.
        kernel.ready.then(async () => {
          await takePendingCell(
            await snapshotBridge(tracker),
            tracker,
            options.id,
          );
        }).catch(() => {});
        return kernel;
      },
    });
  },
};

/**
 * A code cell whose `metadata.trusted` is true renders its stored outputs
 * unsanitized: raw HTML, and script for any renderer that runs it
 * (@jupyterlab/cells CellModel). Jupyter Server keeps the flag only when the
 * notebook's signature verifies; JupyterLite's in-browser drive has no
 * signatures and keeps whatever the file says, so a notebook someone hands the
 * visitor would render its outputs raw on open (yurt-sandbox#382). Every
 * document load goes through the contents manager's `get`, so the flag is
 * dropped there, from any JSON content with cells: stored outputs render
 * sanitized, and outputs of cells run in this session are trusted as usual.
 */
const untrustOnLoad: JupyterFrontEndPlugin<void> = {
  id: "@yurt/jupyterlite-yurt-kernel:untrust-on-load",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const contents = app.serviceManager.contents;
    const get = contents.get.bind(contents);
    contents.get = async (path, options) => {
      const model = await get(path, options);
      // By the content, not the stored type: the drive keeps an uploaded
      // file's type `file` when it is renamed to .ipynb, and the notebook
      // factory parses it all the same.
      const content = model.content;
      const cells = content !== null && typeof content === "object"
        ? content.cells
        : null;
      if (Array.isArray(cells)) {
        for (const cell of cells) delete cell?.metadata?.trusted;
      }
      return model;
    };
  },
};

export default [plugin, untrustOnLoad, outputFramePlugin];
