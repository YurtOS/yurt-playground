/** Which terminal a message of the page reaches (src/terminals.ts). */
import { assertEquals } from "@std/assert";
import type { PlaygroundTerm } from "../src/boot.ts";
import {
  createWorkerTerminals,
  type TerminalFromWorker,
  type TerminalToWorker,
} from "../src/terminals.ts";

function setUp() {
  const posted: TerminalFromWorker[] = [];
  const did: string[] = [];
  const opened = new Map<number, { term: PlaygroundTerm; end: () => void }>();
  /** What the next open waits for. */
  let gate: Promise<void> = Promise.resolve();
  let running = true;
  const terminals = createWorkerTerminals(
    { cols: 80, rows: 24 },
    (message) => posted.push(message),
    () =>
      running
        ? {
          list: () => ({ open: [], active: 1 }),
          async open(id, term, closed) {
            await gate;
            opened.set(id, { term, end: closed });
            term.onData((text) => did.push(`${id} in ${text}`));
            term.onResize(({ rows, cols }) =>
              did.push(`${id} ${cols}x${rows}`)
            );
          },
          close: (id) => void did.push(`${id} close`),
          show: (id) => void did.push(`${id} show`),
        }
        : undefined,
  );
  terminals.first.onData((text) => did.push(`1 in ${text}`));
  terminals.first.onResize(({ rows, cols }) => did.push(`1 ${cols}x${rows}`));
  return {
    terminals,
    posted,
    did,
    opened,
    hold(until: Promise<void>) {
      gate = until;
    },
    stop() {
      running = false;
    },
  };
}

const say = (
  terminals: ReturnType<typeof createWorkerTerminals>,
  message: TerminalToWorker,
) => terminals.handle(message);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

Deno.test("a message without a terminal is the first one's", () => {
  const { terminals, did, posted } = setUp();
  say(terminals, { type: "in", text: "a" });
  say(terminals, { type: "resize", rows: 5, cols: 9 });
  terminals.first.write("b");
  assertEquals(did, ["1 in a", "1 9x5"]);
  assertEquals([terminals.first.cols, terminals.first.rows], [9, 5]);
  assertEquals(posted, [{ type: "out", term: 1, bytes: [98] }]);
});

Deno.test("each terminal has its own input, size and output", async () => {
  const { terminals, did, posted, opened } = setUp();
  say(terminals, { type: "terminal-open", term: 2, rows: 10, cols: 40 });
  await settle();
  const second = opened.get(2)!.term;
  assertEquals([second.cols, second.rows], [40, 10]);
  say(terminals, { type: "in", term: 2, text: "x" });
  say(terminals, { type: "resize", term: 2, rows: 11, cols: 41 });
  say(terminals, { type: "in", text: "y" });
  say(terminals, { type: "terminal-show", term: 2 });
  second.write("z");
  assertEquals(did, ["2 in x", "2 41x11", "1 in y", "2 show"]);
  assertEquals(posted, [{ type: "out", term: 2, bytes: [122] }]);
});

Deno.test("a terminal ends once, and the first one stays", async () => {
  const { terminals, did, posted, opened } = setUp();
  for (const term of [2, 3]) {
    say(terminals, { type: "terminal-open", term, rows: 10, cols: 40 });
  }
  await settle();
  // Its shell exited.
  opened.get(2)!.end();
  opened.get(2)!.end();
  // The page closed it: it knows already.
  say(terminals, { type: "terminal-close", term: 3 });
  opened.get(3)!.end();
  say(terminals, { type: "terminal-close", term: 1 });
  say(terminals, { type: "in", term: 3, text: "lost" });
  assertEquals(posted, [{ type: "terminal-closed", term: 2 }]);
  assertEquals(did, ["3 close"]);
});

Deno.test("one closed while its shell starts is closed then", async () => {
  const { terminals, did, posted, hold } = setUp();
  let go = () => {};
  hold(new Promise((resolve) => go = resolve));
  say(terminals, { type: "terminal-open", term: 2, rows: 10, cols: 40 });
  await settle();
  say(terminals, { type: "terminal-close", term: 2 });
  did.length = 0;
  go();
  await settle();
  assertEquals(did, ["2 close"]);
  assertEquals(posted, []);
});

Deno.test("one that does not open says why", async () => {
  const { terminals, posted, stop } = setUp();
  stop();
  say(terminals, { type: "terminal-open", term: 2, rows: 10, cols: 40 });
  await settle();
  assertEquals(posted, [{
    type: "terminal-closed",
    term: 2,
    why: "the machine is not running",
  }]);
});

Deno.test("a replaced sandbox leaves the first terminal alone", async () => {
  const { terminals, did, posted } = setUp();
  say(terminals, { type: "terminal-open", term: 2, rows: 10, cols: 40 });
  await settle();
  terminals.reset();
  say(terminals, { type: "in", text: "old" });
  assertEquals(did, []);
  assertEquals(posted, [{ type: "terminal-closed", term: 2 }]);
  terminals.first.onData((text) => did.push(text));
  say(terminals, { type: "in", text: "new" });
  assertEquals(did, ["new"]);
});
