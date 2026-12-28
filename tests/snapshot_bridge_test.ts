import { assertEquals, assertRejects } from "@std/assert";
import {
  type SnapshotKernelBridge,
  startSnapshotKernel,
} from "../src/snapshot_bridge.ts";
import type { JupyterMessage } from "../src/jupyter_protocol.ts";
import { claims, maybeFrom, renameIn } from "../src/notebook_claim.ts";

function request(code: string, yurt_notebook?: string): JupyterMessage {
  return {
    header: {
      msg_id: "m",
      username: "",
      session: "s",
      msg_type: "execute_request",
      version: "5.3",
      date: "",
    },
    parent_header: {},
    metadata: { yurt_notebook },
    content: { code },
  };
}

/** The page's side of a worker that the test plays. */
class FakeWorker extends EventTarget {
  static last: FakeWorker;
  onmessage: (event: MessageEvent) => void = () => {};
  sent: string[] = [];
  constructor() {
    super();
    FakeWorker.last = this;
  }
  postMessage(message: { type: string }) {
    this.sent.push(message.type);
  }
  say(data: unknown) {
    this.onmessage(new MessageEvent("message", { data }));
  }
}

const turn = () => new Promise((resolve) => setTimeout(resolve));

/** Plays the page around the module's one bridge. */
async function withBridge(
  scene: (bridge: SnapshotKernelBridge, worker: FakeWorker) => unknown,
): Promise<void> {
  const real = globalThis.Worker;
  Object.assign(globalThis, {
    Worker: FakeWorker,
    document: {},
    location: { search: "?path=a.ipynb" },
    matchMedia: () => ({ matches: false }),
  });
  try {
    const bridge = startSnapshotKernel("worker.js");
    await scene(bridge, FakeWorker.last);
  } finally {
    globalThis.Worker = real;
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "matchMedia");
  }
}

Deno.test("after a failed start, two notebooks' restarts start the kernel once", () =>
  withBridge(async (bridge, worker) => {
    const restarts = () =>
      worker.sent.filter((type) => type === "jupyter-restart").length;
    worker.say({ type: "error", message: "HTTP 503" });
    await assertRejects(() => bridge.ready, Error, "HTTP 503");

    // Both kernels saw the start fail. The second restart must not replace
    // the guest the first one brought back: it holds the stored notebook.
    const first = bridge.retry();
    const second = bridge.retry();
    await turn();
    worker.say({ type: "notebook-ready" });
    await Promise.all([first, second]);
    await bridge.retry();
    assertEquals(restarts(), 1);

    // One that fails again can be tried again.
    const failing = bridge.restart();
    await turn();
    worker.say({ type: "error", message: "restart failed" });
    await assertRejects(() => failing, Error, "restart failed");
    const again = bridge.retry();
    await turn();
    worker.say({ type: "jupyter-restarted" });
    await again;
    assertEquals(restarts(), 3);
  }));

Deno.test("a cell of one notebook leaves another's running cell to be taken", () =>
  withBridge((bridge, worker) => {
    const pending = {
      code: "loop()",
      executionCount: 2,
      notebook: "a.ipynb",
      cellId: "id-a",
    };
    const run = (code: string, yurt_notebook?: string) =>
      bridge.send(request(code, yurt_notebook), "shell");
    worker.say({ type: "pending-cell", ...pending });
    run("loop()", "b.ipynb");
    assertEquals(bridge.pendingCell, pending);
    run("1", "a.ipynb");
    assertEquals(bridge.pendingCell, undefined);
  }));

Deno.test("only its own notebook claims a running cell, by its text", () => {
  const cell = { code: "loop()", notebook: "a.ipynb" };
  assertEquals(claims(request("loop()", "a.ipynb"), cell), true);
  assertEquals(claims(request("loop()", "b.ipynb"), cell), false);
  assertEquals(claims(request("1", "a.ipynb"), cell), false);
  // A console names no notebook; nor does a cell an older page stored.
  assertEquals(maybeFrom(request("loop()"), "a.ipynb"), true);
  assertEquals(claims(request("loop()", "a.ipynb"), { code: "loop()" }), true);
});

Deno.test("a cell that ended while reopening is not run again after a restart", () =>
  withBridge(async (bridge, worker) => {
    const cell = { code: "loop()", executionCount: 2, notebook: "a.ipynb" };
    worker.say({ type: "pending-cell", ...cell });
    worker.say({ type: "notebook-ready" });
    worker.say({ type: "pending-cell-cleared", answerable: true });
    bridge.send(request("1", "b.ipynb"), "shell");
    assertEquals(bridge.pendingCell?.code, "loop()");
    const restarted = bridge.restart();
    await new Promise((resolve) => setTimeout(resolve));
    worker.say({ type: "jupyter-restarted" });
    await restarted;
    assertEquals(bridge.pendingCell, undefined);
    assertEquals(bridge.claimPendingCell("a.ipynb"), false);
  }));

Deno.test("a renamed notebook keeps its running cell", () => {
  const cell = { code: "loop()", notebook: "a.ipynb" };
  renameIn(cell, "b.ipynb", "c.ipynb");
  assertEquals(cell.notebook, "a.ipynb");
  renameIn(cell, "a.ipynb", "new.ipynb");
  assertEquals(claims(request("loop()", "new.ipynb"), cell), true);
  // Another notebook has the old name now.
  assertEquals(claims(request("loop()", "a.ipynb"), cell), false);
});

Deno.test("the page hears that a cell others wait for has ended", () =>
  withBridge((bridge, worker) => {
    worker.say({
      type: "pending-cell",
      code: "x",
      executionCount: 1,
      notebook: "b.ipynb",
    });
    let ended: true | undefined;
    bridge.onSnapshot(() => ended = bridge.pendingCell?.ended);
    worker.say({ type: "pending-cell-cleared", answerable: true });
    assertEquals(ended, true);
  }));

Deno.test("a rename moves the cell to be taken, here and in the worker", () =>
  withBridge((bridge, worker) => {
    const cell = { code: "loop()", executionCount: 2, notebook: "a.ipynb" };
    worker.say({ type: "pending-cell", ...cell });
    bridge.renameNotebook("a.ipynb", "new.ipynb");
    assertEquals(worker.sent.at(-1), "notebook-renamed");
    assertEquals(bridge.claimPendingCell("a.ipynb"), false);
    assertEquals(bridge.claimPendingCell("new.ipynb"), true);
  }));

Deno.test("a cell that names no notebook goes to the first one to ask", () =>
  withBridge((bridge, worker) => {
    worker.say({ type: "pending-cell", code: "loop()", executionCount: 2 });
    // Neither has sent it yet.
    assertEquals(bridge.claimPendingCell("b.ipynb"), true);
    assertEquals(bridge.claimPendingCell("a.ipynb"), false);
  }));
