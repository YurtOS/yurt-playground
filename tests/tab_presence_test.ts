import { assertEquals } from "@std/assert";
import {
  announceSandbox,
  anotherSandboxRunning,
  claimSandbox,
  watchForAnotherSandbox,
  whileAnotherSandboxRuns,
} from "../src/tab_presence.ts";

// Two playground tabs in one browser share the CPU, and a second boot took
// 140 s next to a running one with nothing on the page to say why
// (yurt-playground#84). A tab with a sandbox answers the others' question.

/** Use a separate channel object to behave like an independently loaded tab. */
function neighbour(name: string): () => void {
  const channel = new BroadcastChannel(name);
  channel.addEventListener(
    "message",
    (event: MessageEvent<{ type: string }>) => {
      if (event.data?.type === "who") channel.postMessage({ type: "here" });
    },
  );
  return () => channel.close();
}

Deno.test("a tab with no neighbour hears nothing and proceeds", async () => {
  assertEquals(await anotherSandboxRunning(100, "yurt-test-alone"), false);
});

Deno.test("a tab that announced its sandbox answers a newcomer", async () => {
  const name = "yurt-test-pair";
  const stop = announceSandbox(name);
  const channel = new BroadcastChannel(name);
  let asking = false;
  let resolveHere: (data: unknown) => void = () => {};
  const here = new Promise<unknown>((resolve) => {
    resolveHere = resolve;
  });
  channel.addEventListener(
    "message",
    (event: MessageEvent<{ type: string }>) => {
      if (asking && event.data?.type === "here") resolveHere(event.data);
    },
  );
  try {
    assertEquals(await anotherSandboxRunning(20, name), false);
    asking = true;
    channel.postMessage({ type: "who" });
    assertEquals(await here, { type: "here" });
  } finally {
    stop();
    channel.close();
  }
});

// A single BroadcastChannel object sends and listens for both roles. Its own
// who message is not delivered back to that object.
Deno.test("announce and ask on the same name does not report itself", async () => {
  const name = "yurt-test-self";
  const stop = announceSandbox(name);
  try {
    assertEquals(await anotherSandboxRunning(100, name), false);
  } finally {
    stop();
  }
});

Deno.test("a raw neighbour reply without a sender field counts", async () => {
  const name = "yurt-test-raw-neighbour";
  const stopNeighbour = neighbour(name);
  try {
    assertEquals(await anotherSandboxRunning(300, name), true);
  } finally {
    stopNeighbour();
  }
});

Deno.test("the channel stays open for its last role and reopens for a later probe", async () => {
  const name = "yurt-test-shared-channel-lifetime";
  const stopNeighbour = neighbour(name);
  const probe = anotherSandboxRunning(300, name);
  const stopAnnouncing = announceSandbox(name);
  try {
    stopAnnouncing();
    assertEquals(await probe, true);
    // The probe was this tab's last listener. Only the neighbour remains.
    assertEquals(await anotherSandboxRunning(300, name), true);
  } finally {
    stopAnnouncing();
    stopNeighbour();
  }
});

Deno.test("stopping the initial probe suppresses its delayed warning", async () => {
  const name = "yurt-test-stopped-probe";
  const channel = new BroadcastChannel(name);
  channel.addEventListener(
    "message",
    (event: MessageEvent<{ type: string }>) => {
      if (event.data?.type === "who") {
        setTimeout(() => channel.postMessage({ type: "here" }), 25);
      }
    },
  );
  let shown = 0;
  let hidden = 0;
  const stop = watchForAnotherSandbox(
    () => shown++,
    () => hidden++,
    { intervalMs: 20, name, timeoutMs: 100 },
  );
  try {
    stop();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertEquals(shown, 0, "a stopped in-flight probe must not show the note");
    assertEquals(hidden, 0);
  } finally {
    stop();
    channel.close();
  }
});

/** Like page.ts, keep this tab announcing while it probes after a neighbour
 * leaves. Closing the last BroadcastChannel and reopening one in the same
 * turn races Deno 2.7.14's async unsubscribe with its next send (#374). */
function tabPair(name: string) {
  const stopNeighbour = neighbour(name);
  const stopAnnouncing = announceSandbox(name);
  return {
    stopNeighbour,
    stopBoth() {
      stopNeighbour();
      stopAnnouncing();
    },
  };
}

Deno.test("an announcing tab can probe in the same turn a neighbour leaves", async () => {
  const name = "yurt-test-leave-and-probe";
  const { stopNeighbour, stopBoth } = tabPair(name);
  try {
    assertEquals(await anotherSandboxRunning(300, name), true);
    stopNeighbour();
    assertEquals(await anotherSandboxRunning(20, name), false);
  } finally {
    stopBoth();
  }
});

// Wait for what the callbacks recorded. A busy runner can take longer
// than a short sleep to deliver even the initial reply.
async function waitForWarning(action: string, observed: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (!observed()) {
    if (performance.now() > deadline) {
      throw new Error(`warning did not ${action}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

Deno.test("neighbour silence hides the warning only once", async () => {
  const name = "yurt-test-warning-silence";
  const { stopNeighbour, stopBoth } = tabPair(name);
  let shown = 0;
  let hidden = 0;
  // Finish each probe before the next tick. Falling back to the default
  // 300 ms timeout would overlap probes and produce a fourth question.
  const intervalMs = 200;
  let observer: BroadcastChannel | undefined;
  const stop = watchForAnotherSandbox(
    () => shown++,
    () => hidden++,
    { intervalMs, name, timeoutMs: 100 },
  );
  try {
    await waitForWarning("show", () => shown > 0);
    assertEquals(shown, 1);
    assertEquals(hidden, 0);
    stopNeighbour();
    // Count actual questions after departure without answering any.
    let unanswered = 0;
    observer = new BroadcastChannel(name);
    observer.onmessage = (event) => {
      if (event.data?.type === "who") unanswered++;
    };
    await waitForWarning("hide", () => hidden > 0);
    assertEquals(unanswered, 3, "hide after three silent rounds");
    // Give a watcher that failed to stop time to finish another probe.
    await new Promise((resolve) => setTimeout(resolve, 2 * intervalMs));
    assertEquals(shown, 1);
    assertEquals(hidden, 1, "silence hides the note only once");
    assertEquals(unanswered, 3, "the watcher stopped asking");
    stop();
    assertEquals(hidden, 1, "stopping after silence does not hide twice");
  } finally {
    stop();
    observer?.close();
    stopBoth();
  }
});

Deno.test("stopping a visible warning hides it", async () => {
  const name = "yurt-test-warning-stop";
  const stopNeighbour = neighbour(name);
  let shown = 0;
  let hidden = 0;
  const stop = watchForAnotherSandbox(
    () => shown++,
    () => hidden++,
    { name },
  );
  try {
    await waitForWarning("show", () => shown > 0);
    assertEquals(shown, 1);
    assertEquals(hidden, 0);
    stop();
    assertEquals(hidden, 1);
    stop();
    assertEquals(hidden, 1, "stop is idempotent");
  } finally {
    stop();
    stopNeighbour();
  }
});

// ... which is why the note told the reader to close the other tab and then
// kept saying it was there.
Deno.test("the note is taken down once the neighbour is gone", async () => {
  const name = "yurt-test-watch";
  const { stopNeighbour, stopBoth } = tabPair(name);
  let gone = false;
  const stopWatching = whileAnotherSandboxRuns(
    () => gone = true,
    60,
    name,
    30,
    1,
  );
  try {
    await new Promise((r) => setTimeout(r, 400));
    assertEquals(gone, false, "the neighbour is still there");
    stopNeighbour();
    await new Promise((r) => setTimeout(r, 400));
    assertEquals(gone, true, "the neighbour left and the note stayed");
  } finally {
    stopWatching();
    stopBoth();
  }
});

// yurt-playground#134, review: one silent round is not evidence. The answer
// needs the *other* tab's main thread, and that tab is busy by definition --
// it is why the note is up. A single long task there would otherwise erase a
// warning that is still true, with no way back.
Deno.test("a single silent round does not take the note down", async () => {
  const name = "yurt-test-patient";
  const { stopNeighbour, stopBoth } = tabPair(name);
  let gone = 0;
  // Three rounds of silence required; the neighbour goes quiet for one.
  const stopWatching = whileAnotherSandboxRuns(
    () => gone++,
    40,
    name,
    20,
    3,
  );
  try {
    await new Promise((r) => setTimeout(r, 200));
    assertEquals(gone, 0, "answered rounds must not count");
    stopNeighbour();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(gone, 0, "one silent round is not enough");
    await new Promise((r) => setTimeout(r, 300));
    assertEquals(gone, 1, "three silent rounds must take it down, once");
  } finally {
    stopWatching();
    stopBoth();
  }
});

// ... and the watcher stops meaning it once it is stopped: `clearInterval`
// cannot cancel a probe already in flight.
Deno.test("a stopped watcher does not report later", async () => {
  let gone = 0;
  const stopWatching = whileAnotherSandboxRuns(
    () => gone++,
    20,
    "yurt-test-stopped",
    200,
    1,
  );
  await new Promise((r) => setTimeout(r, 40));
  stopWatching();
  await new Promise((r) => setTimeout(r, 400));
  assertEquals(gone, 0, "a probe in flight at stop() still reported");
});

/** Web Locks as another tab sees them (Deno has none): one holder a name, and
 * the rest wait until it lets go or their signal aborts. */
function withLocks(test: () => Promise<void>): () => Promise<void> {
  const queues = new Map<string, Promise<void>>();
  const request = async (
    name: string,
    { signal }: { signal: AbortSignal },
    hold: () => Promise<void>,
  ) => {
    const before = queues.get(name) ?? Promise.resolve();
    let done = () => {};
    const mine = new Promise<void>((resolve) => done = resolve);
    queues.set(name, before.then(() => mine));
    let abort = () => {};
    try {
      await Promise.race([
        before,
        new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort);
        }),
      ]);
      await hold();
    } finally {
      signal.removeEventListener("abort", abort);
      done();
    }
  };
  return async () => {
    // One stays open: see tabPair on closing the last one.
    const open = new BroadcastChannel("yurt-test-open");
    Object.defineProperty(navigator, "locks", {
      value: { request },
      configurable: true,
    });
    try {
      await test();
    } finally {
      Reflect.deleteProperty(navigator, "locks");
      open.close();
    }
  };
}

// Each asked before the other had announced itself, and both started: the
// second Suspend then replaced the first one's notebook (yurt-playground#550).
Deno.test(
  "of two tabs that start at the same moment, one gets the sandbox",
  withLocks(async () => {
    const options = { waitMs: 50, timeoutMs: 20 };
    const claims = await Promise.all([
      claimSandbox("yurt-test-claim", options),
      claimSandbox("yurt-test-claim", options),
    ]);
    try {
      assertEquals(claims.map((claim) => claim !== undefined), [true, false]);
    } finally {
      claims.forEach((release) => release?.());
    }
    // The tab closed, or is on its way out as this one reloads it.
    const old = await claimSandbox("yurt-test-claim", options);
    const next = claimSandbox("yurt-test-claim", { ...options, waitMs: 5000 });
    old!();
    const release = await next;
    assertEquals(release !== undefined, true);
    release!();
  }),
);

Deno.test(
  "a tab that only answers, as before locks, keeps its sandbox",
  withLocks(async () => {
    const name = "yurt-test-claim-old";
    const options = { waitMs: 50, timeoutMs: 300 };
    const close = neighbour(name);
    try {
      assertEquals(await claimSandbox(name, options), undefined);
    } finally {
      close();
    }
    // And the refused claim holds nothing back.
    const release = await claimSandbox(name, { ...options, timeoutMs: 20 });
    assertEquals(release !== undefined, true);
    release!();
  }),
);
