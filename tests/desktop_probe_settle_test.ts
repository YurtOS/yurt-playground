// A desktop page's memory probe does not wait to settle (#418), measured
// through plannedPlaygroundHostState's own default plan with the probe
// Worker stubbed. The stub must be in place before src/guest_memory_reservation.ts
// loads (it takes the engine's Worker then), so this file imports it late.
import { assert, assertEquals } from "@std/assert";

const MIB = 1024 * 1024;
/** macOS Safari's user agent: a JavaScriptCore page that probes. */
const MAC_SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/26.0 Safari/605.1.15";

/** A probe Worker that answers at once with what a Mac reserves. */
class StubProbeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  static spawned = 0;
  constructor() {
    StubProbeWorker.spawned++;
  }
  postMessage(message: { limit: number }) {
    queueMicrotask(() =>
      this.onmessage?.({
        data: { totalMiB: message.limit * 32, firstError: "" },
      })
    );
  }
  terminate() {}
}

const realWorker = globalThis.Worker;
const realLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
globalThis.Worker = StubProbeWorker as unknown as typeof Worker;
// spawnProbeWorker resolves its script against the page's location, which
// Deno has only under --location.
Object.defineProperty(globalThis, "location", {
  value: new URL("http://127.0.0.1/"),
  configurable: true,
});
const { plannedPlaygroundHostState } = await import("../src/boot.ts");
const { GUEST_MEMORY_RESERVATION_BYTES } = await import(
  "../src/guest_memory_reservation.ts"
);
// The engine's Worker is taken; the page's location is needed until the
// test has run, and then goes back.
globalThis.Worker = realWorker;
const restoreLocation = () => {
  if (realLocation === undefined) {
    delete (globalThis as { location?: unknown }).location;
  } else {
    Object.defineProperty(globalThis, "location", realLocation);
  }
};

Deno.test("a desktop Safari page plans its memory without the 1.5 s settle (#418)", async () => {
  const spawned = StubProbeWorker.spawned;
  const started = performance.now();
  const state = await plannedPlaygroundHostState(
    MAC_SAFARI_UA,
    undefined,
    "desktop",
  ).finally(restoreLocation);
  const elapsed = performance.now() - started;
  assertEquals(StubProbeWorker.spawned, spawned + 1, "the probe ran");
  assertEquals(
    state.guestMemoryReservationBytes,
    GUEST_MEMORY_RESERVATION_BYTES,
    `${(state.guestMemoryReservationBytes ?? 0) / MIB} MiB`,
  );
  assert(elapsed < 500, `${Math.round(elapsed)} ms`);
});
