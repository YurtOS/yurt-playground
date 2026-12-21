// On Safari a boot starts its memory probe at once, beside the downloads;
// a boot that fails before it built a kernel leaves no probe Worker
// running. The probe runs only on JavaScriptCore, and boot.ts takes the
// engine's Worker when it loads: both are set before it is imported.
import { assert, assertEquals, assertRejects } from "@std/assert";

const log: string[] = [];
Object.defineProperty(globalThis.navigator, "userAgent", {
  value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) " +
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7 Mobile/15E148 " +
    "Safari/604.1",
  configurable: true,
});
Object.defineProperty(globalThis, "location", {
  value: new URL("http://pg/"),
  configurable: true,
});
const realWorker = globalThis.Worker;
// A probe Worker that never answers: only its terminate ends it.
globalThis.Worker = class {
  onmessage = null;
  onerror = null;
  postMessage() {
    log.push("post");
  }
  terminate() {
    log.push("terminate");
  }
} as unknown as typeof Worker;
const { bootPlayground } = await import("../src/boot.ts");
globalThis.Worker = realWorker;

Deno.test("a boot that fails before it built a kernel stops its memory probe", async () => {
  const started = performance.now();
  await assertRejects(
    () =>
      bootPlayground({
        isolated: false,
        platform: "phone",
        fetchBytes: () => new Promise(() => {}),
        show: () => {},
        term: {} as never,
      }),
    Error,
    "not crossOriginIsolated",
  );
  // Started at once, and gone with the boot: no 10 s timeout, no settle.
  assertEquals(log, ["post", "terminate"]);
  assert(performance.now() - started < 1000, "the boot waited for the probe");
});
