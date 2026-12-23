import { assertEquals, assertRejects } from "@std/assert";
import {
  followSession,
  type SessionAnswer,
  type SessionNotice,
} from "../src/server_session.ts";
import { RelayClient, RelayTcp } from "../src/network.ts";
import { forgetRelayToken, relayToken } from "../src/network_toggle.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A page whose server gives the answers of `say`, in turn. */
function page() {
  const waiting: ((answer: SessionAnswer | Error) => void)[] = [];
  const retries: (() => void)[] = [];
  let changes = 0;
  let notice: SessionNotice;
  const doubt = followSession({
    ask: () =>
      new Promise((resolve, reject) =>
        waiting.push((answer) =>
          answer instanceof Error ? reject(answer) : resolve(answer)
        )
      ),
    changed: () => changes++,
    show: (next) => notice = next,
    later: (run) => retries.push(run),
  });
  return {
    doubt,
    retries,
    asked: () => waiting.length,
    say: async (answer: SessionAnswer | Error) => {
      waiting.shift()!(answer);
      await tick();
    },
    state: () => [changes, notice],
  };
}

Deno.test("server session: a failure that is not its end changes nothing", async () => {
  const { doubt, say, state, retries, asked } = page();
  await say({ id: "a", settings: "1" });
  doubt();
  await say({ id: "a", settings: "1" });
  assertEquals([state(), retries.length, asked()], [[1, undefined], 0, 0]);
  // Nor does no answer; the question is asked again.
  for (const answer of [undefined, new Error()]) {
    doubt();
    await say(answer);
    assertEquals([state(), retries.length], [[1, undefined], 1]);
    retries.shift()!();
    await say({ id: "a", settings: "1" });
  }
  assertEquals([state(), retries.length, asked()], [[1, undefined], 0, 0]);
});

Deno.test("server session: a first question without an answer hides no change", async () => {
  const { doubt, say, state } = page();
  await say(undefined);
  doubt();
  await say({ id: "b", settings: "1" });
  assertEquals(state(), [1, undefined]);
});

Deno.test("server session: its end is shown until someone signs in again", async () => {
  const { doubt, say, state, retries, asked } = page();
  await say({ id: "a", settings: "1" });
  doubt();
  await say("over");
  assertEquals(state(), [2, "over"]);
  // It looks again by itself, and says it once.
  retries.shift()!();
  await say("over");
  assertEquals(state(), [2, "over"]);
  retries.shift()!();
  await say(new Error("the server restarts"));
  assertEquals(state(), [2, "over"]);
  retries.shift()!();
  await say({ id: "b", settings: "1" });
  assertEquals([state(), retries.length, asked()], [[3, undefined], 0, 0]);
});

Deno.test("server session: other settings are shown, whoever is signed in", async () => {
  const { doubt, say, state } = page();
  await say({ id: "a", settings: "1" });
  doubt();
  await say({ id: "b", settings: "2" });
  assertEquals(state(), [2, "settings"]);
  doubt();
  await say({ id: "c", settings: "1" });
  assertEquals(state(), [3, undefined]);
});

Deno.test("server session: one question at a time, and one more for later doubts", async () => {
  const { doubt, say, state, asked } = page();
  await say({ id: "a", settings: "1" });
  doubt();
  doubt();
  doubt();
  assertEquals(asked(), 1);
  // Asked before the session ended.
  await say({ id: "a", settings: "1" });
  assertEquals(asked(), 1);
  await say("over");
  assertEquals([asked(), state()], [0, [2, "over"]]);
});

Deno.test("server session: the relay client keeps nothing of the one before", async () => {
  const tokens: ((token: string) => void)[] = [];
  const names: ((response: Response) => void)[] = [];
  const asked: string[] = [];
  const relay = new RelayClient(
    "https://yurt.example.com",
    () =>
      new Promise((resolve) =>
        tokens.push((token) => resolve({ token, ttl: 1200 }))
      ),
    (url) => {
      asked.push(new URL(String(url)).searchParams.get("token")!);
      return new Promise((resolve) => names.push(resolve));
    },
  );
  const answer = (address: string) =>
    names.shift()!(Response.json({ addresses: [address] }));
  // A token under way.
  const early = relay.token();
  relay.forget();
  const next = relay.token();
  assertEquals(tokens.length, 2, "not the old one's");
  tokens[0]("old");
  await assertRejects(() => early, Error, "the session changed");
  const same = relay.token();
  assertEquals(tokens.length, 2, "one at a time");
  tokens[1]("new");
  assertEquals(await Promise.all([next, same]), ["new", "new"]);
  assertEquals(await relay.token(), "new");
  // A name under way, and one that is known.
  const before = relay.resolve("a.example");
  await tick();
  relay.forget();
  const after = relay.resolve("a.example");
  await tick();
  tokens[2]("newer");
  await tick();
  assertEquals(asked, ["new", "newer"]);
  answer("192.0.2.1");
  await assertRejects(() => before, Error, "the session changed");
  const again = relay.resolve("a.example");
  await tick();
  assertEquals(names.length, 1, "one at a time");
  answer("192.0.2.2");
  assertEquals(await Promise.all([after, again]), [["192.0.2.2"], [
    "192.0.2.2",
  ]]);
  assertEquals(await relay.resolve("a.example"), ["192.0.2.2"]);
  relay.forget();
  assertEquals(relay.cachedNames, 0);
  // A refusal of the old token leaves the new one.
  relay.token();
  tokens[3]("third");
  const refused = relay.resolve("b.example");
  await tick();
  relay.forget();
  relay.token();
  tokens[4]("fourth");
  await tick();
  names.shift()!(new Response(null, { status: 401 }));
  await assertRejects(() => refused, Error, "the session changed");
  await relay.token();
  assertEquals([asked.at(-1), tokens.length], ["third", 5]);
});

Deno.test("server session: the page gives no one the token of the one before", async () => {
  const { fetch } = globalThis;
  let asked = 0;
  globalThis.fetch = () => {
    const token = String(++asked);
    return tick().then(() => Response.json({ token, ttl: 1 }));
  };
  try {
    const network = { relay: "https://a.example", ports: [443] };
    const ask = async () => (await relayToken(network, null!)).token;
    const [first, shared] = [ask(), ask()];
    forgetRelayToken();
    const next = ask();
    assertEquals(await Promise.all([first, shared, next]), ["1", "1", "2"]);
  } finally {
    globalThis.fetch = fetch;
  }
});

Deno.test("server session: a connection that fails raises a doubt, one that ends does not", async () => {
  type Fake = {
    onmessage?: (event: { data: unknown }) => void;
    onclose?: (event: { code: number }) => void;
    close(): void;
  };
  const sockets: Fake[] = [];
  let doubts = 0;
  const tcp = new RelayTcp(
    new RelayClient(
      "https://a.example",
      () => Promise.resolve({ token: "t", ttl: 1200 }),
    ),
    undefined,
    () => {
      sockets.push({ close() {} });
      return sockets.at(-1) as unknown as WebSocket;
    },
    undefined,
    () => doubts++,
  );
  tcp.setEnabled(true);
  const connect = async (up: boolean) => {
    const handle = tcp.connect("192.0.2.1", 443, 0);
    await tick();
    if (up) sockets.at(-1)!.onmessage!({ data: "ok" });
    return handle;
  };
  await connect(false);
  sockets.at(-1)!.onclose!({ code: 1006 }); // The handshake was refused.
  assertEquals(doubts, 1);
  await connect(true);
  sockets.at(-1)!.onclose!({ code: 4013 }); // The session was ended.
  assertEquals(doubts, 2);
  await connect(true);
  sockets.at(-1)!.onclose!({ code: 1006 }); // The server is gone.
  assertEquals(doubts, 3);
  await connect(true);
  sockets.at(-1)!.onclose!({ code: 1000 }); // The far server hung up.
  tcp.close(await connect(true));
  sockets.at(-1)!.onclose!({ code: 1006 }); // The program did.
  assertEquals(doubts, 3);
});
