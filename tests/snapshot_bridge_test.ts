import { assertEquals, assertRejects } from "@std/assert";
import { startSnapshotKernel } from "../src/snapshot_bridge.ts";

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

Deno.test("after a failed start, two notebooks' restarts start the kernel once", async () => {
  const real = globalThis.Worker;
  Object.assign(globalThis, {
    Worker: FakeWorker,
    document: {},
    location: { search: "?path=a.ipynb" },
    matchMedia: () => ({ matches: false }),
  });
  try {
    const bridge = startSnapshotKernel("worker.js");
    const worker = FakeWorker.last;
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
  } finally {
    globalThis.Worker = real;
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "matchMedia");
  }
});
