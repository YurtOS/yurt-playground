import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  BRIDGE_STATUS_ID,
  describeBridgeState,
  guardPhoneBoot,
  PHONE_CUT_OFF,
  showBridgeState,
} from "../src/bridge_status.ts";
import { PYTHON_INSTALL, PYTHON_MISSING_TEXT } from "../src/notebook.ts";

/** Just enough of `document` for `showBridgeState`. */
function fakeDocument() {
  type Node = {
    id: string;
    hidden: boolean;
    textContent: string;
    dataset: Record<string, string>;
    attributes: Map<string, string>;
    style: { cssText: string };
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
  };
  const body: Node[] = [];
  const doc = {
    getElementById: (id: string) => body.find((n) => n.id === id) ?? null,
    createElement(): Node {
      const node: Node = {
        id: "",
        hidden: false,
        textContent: "",
        dataset: {},
        attributes: new Map(),
        style: { cssText: "" },
        setAttribute(name, value) {
          node.attributes.set(name, value);
        },
        removeAttribute(name) {
          node.attributes.delete(name);
        },
      };
      return node;
    },
    body: {
      append(node: Node) {
        body.push(node);
      },
    },
  };
  return { doc: doc as unknown as Document, body };
}

Deno.test("the Notebook pages show the boot, hide it once the kernel answers, and keep a failure", () => {
  const { doc, body } = fakeDocument();
  // Nothing to show yet, nothing built.
  showBridgeState(doc, { state: "ready" });
  assertEquals(body.length, 0);
  showBridgeState(doc, { state: "booting", text: "starting Jupyter (5 s)" });
  assertEquals(body.length, 1);
  const [line] = body;
  assertEquals(line.id, BRIDGE_STATUS_ID);
  assertEquals(line.hidden, false);
  assertEquals(line.textContent, "Yurt sandbox: starting Jupyter (5 s)");
  // Above JupyterLite's shell, which covers the whole body.
  assert(/position: fixed/.test(line.style.cssText));
  showBridgeState(doc, { state: "ready" });
  assertEquals(line.hidden, true);
  showBridgeState(doc, { state: "error", text: "Jupyter did not start: x" });
  assertEquals(line.hidden, false);
  assertEquals(line.attributes.get("role"), "alert");
  assertEquals(line.textContent, "Yurt sandbox: Jupyter did not start: x");
  // A late progress line does not wipe the failure.
  showBridgeState(doc, { state: "booting", text: "starting Jupyter (10 s)" });
  assertEquals(line.textContent, "Yurt sandbox: Jupyter did not start: x");
  assertEquals(body.length, 1, "one line, found again");
});

Deno.test("an image without python3 says so on the Notebook pages", () => {
  const { doc, body } = fakeDocument();
  showBridgeState(doc, { state: "python-missing" });
  const [line] = body;
  assertEquals(line.dataset.state, "python-missing");
  assertEquals(line.attributes.get("role"), "alert");
  assert(line.textContent.startsWith(PYTHON_MISSING_TEXT));
  assert(line.textContent.includes(PYTHON_INSTALL.reason));
  assertEquals(describeBridgeState({ state: "ready" }), undefined);
});

Deno.test("lite_bridge shows every state the coordinator posts", () => {
  const bridge = Deno.readTextFileSync(
    new URL("../src/lite_bridge.ts", import.meta.url),
  );
  for (
    const shown of [
      /msg\.type === "python-missing"\) \{[^]*?show\(\{ state: "python-missing", error: msg\.error \}\);\s*bootOver\(\);\s*rejectReady\(/,
      /msg\.type === "error"\) \{[^}]*show\(\{ state: "error", text: msg\.message \}\);/,
      /show\(\{ state: "ready" \}\);\s*bootOver\(\);\s*resolveReady\(\);/,
      /worker\.onerror = [^}]*show\(\{ state: "error"/,
    ]
  ) {
    assert(shown.test(bridge), `lite_bridge.ts: ${shown}`);
  }
});

Deno.test("the suspend/resume panel keeps a failure instead of clearing it at the next state", () => {
  const plugin = Deno.readTextFileSync(
    new URL("../jupyterlite/yurt-kernel/src/index.ts", import.meta.url),
  );
  assert(
    /if \(error === undefined && state !== shown\) statusLine\.textContent = note;/
      .test(plugin),
    "render() clears the line only when no failure is shown",
  );
  assert(/b\.onError\?\.\(\(text\) => \{\s*error = text;/.test(plugin));
  const bridge = Deno.readTextFileSync(
    new URL("../src/snapshot_bridge.ts", import.meta.url),
  );
  assert(
    /case "error":[^]*?for \(const listener of errorListeners\) listener\(msg\.message\);/
      .test(bridge),
    "snapshot_bridge.ts reports the worker's errors to onError",
  );
});

Deno.test("a failed Python install says why and how to try again", () => {
  const text = describeBridgeState({
    state: "python-missing",
    error: "pkg install python failed: offline",
  });
  assertEquals(
    text,
    "Yurt sandbox: installing Python failed: pkg install python failed: offline. Restart the kernel to try again.",
  );
});

/** A `sessionStorage` over a map, and the page's `pagehide`. */
function fakeStorage() {
  const kept = new Map<string, string>();
  let leave = () => {};
  return {
    kept,
    storage: () => ({
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    }),
    onLeave: (listener: () => void) => {
      leave = listener;
    },
    leave: () => leave(),
  };
}

Deno.test("a phone's Notebook boots; after a boot the browser cut off it says why, once", () => {
  const { doc, body } = fakeDocument();
  const s = fakeStorage();
  const boot = () =>
    guardPhoneBoot(doc, "ipykernel", "phone", s.storage, s.onLeave);
  boot();
  assertEquals(body.length, 0);
  // The tab was closed and loaded again: no second boot at once.
  assertThrows(boot, Error, PHONE_CUT_OFF);
  const [line] = body;
  assertEquals(line.dataset.state, "error");
  assertEquals(line.attributes.get("role"), "alert");
  assertEquals(line.textContent, `Yurt sandbox: ${PHONE_CUT_OFF}`);
  // The next load tries again.
  boot();
});

Deno.test("a boot that ended, or a page left on purpose, is no cut-off boot", () => {
  const { doc, body } = fakeDocument();
  const s = fakeStorage();
  const boot = () =>
    guardPhoneBoot(doc, "snapshot", "phone", s.storage, s.onLeave);
  boot()();
  boot();
  s.leave();
  assertEquals(s.kept.size, 0);
  boot();
  // The page's other kernel has a boot of its own.
  guardPhoneBoot(doc, "ipykernel", "phone", s.storage, s.onLeave);
  assertEquals(body.length, 0);
});

Deno.test("no other device remembers a boot, and blocked storage stops none", () => {
  const { doc, body } = fakeDocument();
  for (const device of ["desktop", "tablet"] as const) {
    const s = fakeStorage();
    guardPhoneBoot(doc, "ipykernel", device, s.storage, s.onLeave);
    assertEquals(s.kept.size, 0, device);
  }
  const blocked = () => {
    throw new Error("storage is blocked");
  };
  guardPhoneBoot(doc, "ipykernel", "phone", blocked, () => {})();
  assertEquals(body.length, 0);
});
