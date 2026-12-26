import { assert, assertEquals, assertRejects } from "@std/assert";
import { BUSY_WAITS_MS, fetchRetryingBusy } from "../src/fetch_retry.ts";
import { fetchWithProgress } from "../src/packages.ts";
import { relayReply, STALL_MS } from "../src/pkg_relay.ts";

/** Answers with each status in turn, and counts the requests. */
function answers(...statuses: number[]) {
  const seen = { requests: 0 };
  const send = () =>
    Promise.resolve(
      new Response("body", { status: statuses[seen.requests++] }),
    );
  return { seen, send };
}

Deno.test("a busy host is asked again, twice at most; any other answer stands", async () => {
  for (
    const [statuses, status, requests] of [
      [[200], 200, 1],
      [[503, 200], 200, 2],
      [[502, 504, 200], 200, 3],
      [[503, 503, 503, 200], 503, 3],
      [[404, 200], 404, 1],
      [[500, 200], 500, 1],
      [[503, 404, 200], 404, 2],
    ] as const
  ) {
    const { seen, send } = answers(...statuses);
    const response = await fetchRetryingBusy(send, undefined, [1, 1]);
    assertEquals([response.status, seen.requests], [status, requests]);
    assertEquals(await response.text(), "body");
  }
});

Deno.test("a busy answer that took long is not waited for again", async () => {
  const { seen, send } = answers(504, 200);
  const slow = () =>
    new Promise<Response>((resolve) => setTimeout(() => resolve(send()), 30));
  const response = await fetchRetryingBusy(slow, undefined, [1, 1], 10);
  assertEquals([response.status, seen.requests], [504, 1]);
  await response.body?.cancel();
});

Deno.test("an abort ends the wait at once, with its reason", async () => {
  const { seen, send } = answers(503, 200);
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("stopped")), 5);
  await assertRejects(
    () => fetchRetryingBusy(send, stop.signal, [60_000]),
    Error,
    "stopped",
  );
  assertEquals(seen.requests, 1);
});

Deno.test("the page's own downloads and pkg's both ask a busy host again", async () => {
  const page = answers(503, 200);
  const relay = answers(503, 200);
  const real = globalThis.fetch;
  globalThis.fetch = page.send;
  try {
    const [bytes, reply] = await Promise.all([
      fetchWithProgress("https://example.test/x", 100),
      relayReply(
        { method: "GET", target: "/index.json", headers: new Map() },
        { tablet: false, fetch: relay.send },
      ),
    ]);
    assertEquals(new TextDecoder().decode(bytes), "body");
    assertEquals(reply.status, 200);
    assertEquals([page.seen.requests, relay.seen.requests], [2, 2]);
  } finally {
    globalThis.fetch = real;
  }
});

Deno.test("a host busy for 20 seconds is waited out, within the relay's stall limit", () => {
  const waited = BUSY_WAITS_MS.reduce((sum, ms) => sum + ms, 0);
  assert(waited >= 20_000, `${waited} ms`);
  // The relay ends a fetch that long without data; the tries take time too.
  assert(waited <= STALL_MS - 5_000, `${waited} ms`);
});
