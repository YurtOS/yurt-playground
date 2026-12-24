import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  clientKey,
  inNets,
  isHostname,
  isPublicAddress,
  portsOf,
  type Reach,
  reachOf,
} from "../relay/policy.ts";
import { issueToken, verifyToken } from "../relay/token.ts";
import {
  configProblem,
  createRelay,
  type Limits,
  type RelayConnection,
  type RelayEvent,
  type RelayWebSocket,
  siteverify,
  TURNSTILE_TEST_SECRETS,
  workerConfigProblem,
} from "../relay/relay.ts";

const ORIGIN = "https://playground.example";
const SECRET = "a test secret of thirty-two chars";
const CLIENT = "198.51.100.7";

Deno.test("relay policy: public unicast only, as the runtime's egress guard", () => {
  for (
    const ip of [
      "151.101.0.223",
      "140.82.112.3",
      "8.8.8.8",
      "2a04:4e42::223",
      "::ffff:151.101.0.223",
    ]
  ) {
    assert(isPublicAddress(ip), ip);
  }
  for (
    const ip of [
      "0.0.0.0",
      "10.1.2.3",
      "127.0.0.1",
      "100.64.0.1",
      "168.63.129.16", // Azure's platform address
      "169.254.169.254",
      "172.16.0.1",
      "192.0.0.8",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.1",
      "192.31.196.1",
      "192.52.193.1",
      "192.175.48.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fe80::1",
      "fc00::1",
      "ff02::1",
      "2001:db8::1",
      "::ffff:10.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:168.63.129.16",
      "2002:0a00:0001::1", // 6to4 of 10.0.0.1
      "2001:0:0:0:0:0:f5ff:fffe", // Teredo of 10.0.0.1
      "010.0.0.1", // not canonical
      "pypi.org",
      "",
    ]
  ) {
    assert(!isPublicAddress(ip), ip);
  }
  assert(isHostname("pypi.org"));
  assert(isHostname("files.pythonhosted.org."));
  assert(!isHostname("localhost"));
  assert(!isHostname("a..b"));
  assert(!isHostname("-x.org"));
  assert(!isHostname("x".repeat(64) + ".org"));
});

Deno.test("relay token: genuine, unexpired and from its own client only", async () => {
  const { token, expires } = await issueToken(SECRET, CLIENT, 1000, 60_000);
  assertEquals(expires, 61_000);
  const verified = await verifyToken(SECRET, token, CLIENT, 2000);
  assertEquals(verified?.expires, 61_000);
  assertEquals(await verifyToken(SECRET, token, CLIENT, 61_000), undefined);
  assertEquals(
    await verifyToken(
      "another secret of thirty-two chars",
      token,
      CLIENT,
      2000,
    ),
    undefined,
  );
  // Handed to someone else, it is worthless.
  assertEquals(
    await verifyToken(SECRET, token, "192.0.2.99", 2000),
    undefined,
  );
  const [tokenId, , mac] = token.split(".");
  // A later expiry under the same MAC is refused.
  assertEquals(
    await verifyToken(SECRET, `${tokenId}.99999999.${mac}`, CLIENT, 2000),
    undefined,
  );
  assertEquals(await verifyToken(SECRET, "garbage", CLIENT, 2000), undefined);
});

Deno.test("relay: refuses to start without a real secret and origins", () => {
  const platform = {
    allowedOrigins: [ORIGIN],
    verifyHuman: (r: string) => Promise.resolve(r === "human"),
    resolve: () => Promise.resolve([]),
    connect: () => Promise.reject(new Error("no")),
    upgrade: () => {
      throw new Error("no");
    },
  };
  for (const secret of ["", "short"]) {
    assertThrows(
      () => createRelay({ ...platform, secret }),
      Error,
      "RELAY_SECRET",
    );
  }
  for (
    const origins of [[], [""], ["https://site.test/path"], ["not a url"]]
  ) {
    assertThrows(
      () =>
        createRelay({ ...platform, secret: SECRET, allowedOrigins: origins }),
      Error,
      "RELAY_ORIGINS",
    );
  }
  assertEquals(configProblem(SECRET, [ORIGIN]), undefined);
});

/** A WebSocket the relay accepted, as a test sees it. */
class FakeSocket implements RelayWebSocket {
  sent: (string | Uint8Array)[] = [];
  closed: { code?: number; reason?: string } | undefined;
  #listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
  send(data: string | Uint8Array) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    // As a real one, where nobody catches it.
    if (new TextEncoder().encode(reason).length > 123) {
      throw new SyntaxError("the close reason is too long");
    }
    this.closed ??= { code, reason };
  }
  addEventListener(type: string, listener: (event: { data: unknown }) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }
  emit(type: string, data?: unknown) {
    for (const listener of this.#listeners.get(type) ?? []) listener({ data });
  }
}

/** A TCP peer that echoes, and that a test can end. */
function echoConnection() {
  const written: Uint8Array[] = [];
  let push: (chunk: Uint8Array) => void = () => {};
  let end: () => void = () => {};
  let closed = false;
  const connection: RelayConnection = {
    readable: new ReadableStream({
      start(controller) {
        push = (chunk) => controller.enqueue(chunk);
        end = () => controller.close();
      },
    }),
    writable: new WritableStream({
      write(chunk) {
        written.push(chunk);
        push(chunk);
      },
    }),
    close: () => {
      closed = true;
    },
  };
  return {
    connection,
    written,
    end: () => end(),
    isClosed: () => closed,
  };
}

function testRelay(
  options: {
    limits?: Partial<Limits>;
    resolve?: (name: string) => Promise<string[]>;
    connect?: (ip: string, port: number) => Promise<RelayConnection>;
    now?: () => number;
    verifyHuman?: (response: string) => Promise<boolean>;
    humanCheck?: "none";
    reach?: Reach;
    onEvent?: (event: RelayEvent) => void;
    /** When a caller's session ends. */
    deadlines?: Record<string, number>;
  } = {},
) {
  const sockets: FakeSocket[] = [];
  const connects: string[] = [];
  const relay = createRelay({
    secret: SECRET,
    allowedOrigins: [ORIGIN],
    // Many tokens per test; the token limit has a test of its own.
    limits: { tokensPerMinute: 1000, ...options.limits },
    now: options.now,
    humanCheck: options.humanCheck,
    reach: options.reach,
    onEvent: options.onEvent,
    // The page's Turnstile answer is "human" in these tests.
    verifyHuman: options.humanCheck === "none"
      ? undefined
      : options.verifyHuman ??
        ((response) => Promise.resolve(response === "human")),
    resolve: options.resolve ?? (() => Promise.resolve([])),
    connect: (ip, port) => {
      connects.push(`${ip}:${port}`);
      return options.connect?.(ip, port) ??
        Promise.resolve(echoConnection().connection);
    },
    upgrade: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return { socket, response: new Response(null, { status: 200 }) };
    },
  });
  const get = (
    path: string,
    headers: Record<string, string> = {},
    client: string | undefined = CLIENT,
  ) =>
    relay.handle(
      new Request(`https://relay.example${path}`, {
        headers: { Origin: ORIGIN, ...headers },
      }),
      client,
      () => options.deadlines?.[client ?? ""] ?? Infinity,
    );
  const token = async (client = CLIENT) =>
    (await (await get("/token?turnstile=human", {}, client)).json()).token;
  const tcp = async (
    host: string,
    port: number,
    t?: string,
    client = CLIENT,
  ) => {
    await get(
      `/tcp?host=${host}&port=${port}&token=${
        encodeURIComponent(t ?? await token(client))
      }`,
      { Upgrade: "websocket" },
      client,
    );
    return sockets.at(-1)!;
  };
  return { relay, sockets, connects, get, token, tcp };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

Deno.test("relay: only an allowed origin gets anything", async () => {
  const { relay, get } = testRelay();
  const other = await relay.handle(
    new Request("https://relay.example/token", {
      headers: { Origin: "https://evil.example" },
    }),
    CLIENT,
  );
  assertEquals(other.status, 403);
  const none = await relay.handle(
    new Request("https://relay.example/token"),
    CLIENT,
  );
  assertEquals(none.status, 403);
  assertEquals((await get("/token?turnstile=human", {}, "")).status, 400);
  const ok = await get("/token?turnstile=human");
  assertEquals(ok.status, 200);
  // The lifetime in seconds, for a page whose clock may be off.
  assertEquals((await ok.clone().json()).ttl, 20 * 60);
  assertEquals(ok.headers.get("Access-Control-Allow-Origin"), ORIGIN);
});

Deno.test("relay: /dns and /tcp need a valid token", async () => {
  const { get, sockets } = testRelay();
  assertEquals((await get("/dns?name=pypi.org")).status, 401);
  assertEquals((await get("/dns?name=pypi.org&token=x.1.y")).status, 401);
  const tcp = await get("/tcp?host=151.101.0.223&port=443&token=nope", {
    Upgrade: "websocket",
  });
  assertEquals(tcp.status, 401);
  assertEquals(sockets.length, 0);
});

Deno.test("relay: /dns answers public IPv4 addresses only", async () => {
  const { get, token } = testRelay({
    resolve: (name) =>
      Promise.resolve(
        name === "pypi.org"
          ? ["151.101.0.223", "10.0.0.1", "127.0.0.1", "2a04:4e42::223"]
          : [],
      ),
  });
  const t = encodeURIComponent(await token());
  const answer = await (await get(`/dns?name=PyPI.org&token=${t}`)).json();
  assertEquals(answer, { addresses: ["151.101.0.223"] });
  assertEquals((await get(`/dns?name=localhost&token=${t}`)).status, 400);
});

Deno.test("relay: /tcp refuses other ports and non-public addresses", async () => {
  const { tcp, connects } = testRelay();
  for (const port of [22, 25, 8080]) {
    const socket = await tcp("151.101.0.223", port);
    assertEquals(socket.closed?.code, 4013, `port ${port}`);
  }
  for (const host of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "pypi.org"]) {
    const socket = await tcp(host, 443);
    assertEquals(socket.closed?.code, 4013, host);
  }
  assertEquals(connects, []);
});

Deno.test("relay: a connection is piped both ways after `ok`", async () => {
  const peer = echoConnection();
  const { tcp, relay } = testRelay({
    connect: () => Promise.resolve(peer.connection),
  });
  const socket = await tcp("151.101.0.223", 443);
  await tick();
  assertEquals(socket.sent, ["ok"]);
  socket.emit("message", new Uint8Array([1, 2, 3]).buffer);
  await tick();
  await tick();
  assertEquals(peer.written, [new Uint8Array([1, 2, 3])]);
  assertEquals(socket.sent.slice(1), [new Uint8Array([1, 2, 3])]);
  const [use] = relay.usage.tokens.values();
  assertEquals([use.open, use.bytes], [1, 6]);
  // The peer ends: the WebSocket closes normally and the slot is free.
  peer.end();
  await tick();
  await tick();
  assertEquals(socket.closed?.code, 1000);
  assertEquals([...relay.usage.tokens.values()][0].open, 0);
});

Deno.test("relay: a failed connect is a close with ECONNREFUSED", async () => {
  const { tcp } = testRelay({
    connect: () => Promise.reject(new Error("refused")),
  });
  const socket = await tcp("151.101.0.223", 443);
  await tick();
  assertEquals(socket.closed?.code, 4111);
  assertEquals(socket.sent, []);
});

Deno.test("relay: at most socketsPerToken connections per token", async () => {
  const { tcp, token } = testRelay({ limits: { socketsPerToken: 2 } });
  const t = await token();
  const a = await tcp("151.101.0.223", 443, t);
  const b = await tcp("151.101.0.223", 443, t);
  const c = await tcp("151.101.0.223", 443, t);
  assertEquals([a.closed, b.closed], [undefined, undefined]);
  assertEquals(c.closed?.code, 4011);
  // Another tab's token is counted on its own.
  const d = await tcp("151.101.0.223", 443, await token());
  assertEquals(d.closed, undefined);
  // A closed one frees its slot.
  a.emit("close");
  const e = await tcp("151.101.0.223", 443, t);
  assertEquals(e.closed, undefined);
  await tick();
  for (const open of [b, d, e]) open.emit("close");
});

Deno.test("relay: a token's bytes are capped", async () => {
  const peer = echoConnection();
  const { tcp, token } = testRelay({
    limits: { bytesPerToken: 4 },
    connect: () => Promise.resolve(peer.connection),
  });
  const t = await token();
  const socket = await tcp("151.101.0.223", 443, t);
  await tick();
  socket.emit("message", new Uint8Array(5).buffer);
  assertEquals(socket.closed?.code, 4104);
  assert(peer.isClosed());
  // And no new connection for that token.
  const next = await tcp("151.101.0.223", 443, t);
  assertEquals(next.closed?.code, 4013);
});

Deno.test("relay: an idle connection is closed", async () => {
  const peer = echoConnection();
  const { tcp } = testRelay({
    limits: { idleMs: 10 },
    connect: () => Promise.resolve(peer.connection),
  });
  const socket = await tcp("151.101.0.223", 443);
  await new Promise((r) => setTimeout(r, 50));
  assertEquals(socket.closed?.code, 4110);
  assert(peer.isClosed());
});

Deno.test("relay: a token works only from the address it was issued to", async () => {
  const { get, token, sockets } = testRelay({
    resolve: () => Promise.resolve(["151.101.0.223"]),
  });
  const t = encodeURIComponent(await token());
  assertEquals((await get(`/dns?name=pypi.org&token=${t}`)).status, 200);
  const elsewhere = await get(
    `/dns?name=pypi.org&token=${t}`,
    {},
    "192.0.2.99",
  );
  assertEquals(elsewhere.status, 401);
  const tcp = await get(
    `/tcp?host=151.101.0.223&port=443&token=${t}`,
    { Upgrade: "websocket" },
    "192.0.2.99",
  );
  assertEquals(tcp.status, 401);
  assertEquals(sockets.length, 0);
});

Deno.test("relay: /token is limited per address", async () => {
  const platformSaid: string[] = [];
  const relay = createRelay({
    secret: SECRET,
    allowedOrigins: [ORIGIN],
    limits: { tokensPerMinute: 2 },
    verifyHuman: (r: string) => Promise.resolve(r === "human"),
    resolve: () => Promise.resolve([]),
    connect: () => Promise.reject(new Error("no")),
    upgrade: () => {
      throw new Error("no");
    },
    allowToken: (client) => {
      platformSaid.push(client);
      return Promise.resolve(client !== "192.0.2.66");
    },
  });
  const ask = (client: string) =>
    relay.handle(
      new Request("https://relay.example/token?turnstile=human", {
        headers: { Origin: ORIGIN },
      }),
      client,
    ).then((r) => r.status);
  assertEquals([await ask(CLIENT), await ask(CLIENT), await ask(CLIENT)], [
    200,
    200,
    429,
  ]);
  // Another address has its own count; the platform's limit applies too.
  assertEquals(await ask("192.0.2.5"), 200);
  assertEquals(await ask("192.0.2.66"), 429);
  assertEquals(platformSaid, [CLIENT, CLIENT, "192.0.2.5", "192.0.2.66"]);
});

Deno.test("relay: a connection made after the page left is closed", async () => {
  const peer = echoConnection();
  let open: (c: RelayConnection) => void = () => {};
  const { tcp, relay } = testRelay({
    connect: () => new Promise((resolve) => open = resolve),
  });
  const socket = await tcp("151.101.0.223", 443);
  socket.emit("close");
  open(peer.connection);
  await tick();
  assert(peer.isClosed());
  assertEquals(socket.sent, []);
  assertEquals([...relay.usage.tokens.values()][0].open, 0);
});

Deno.test("relay: a connection made after its timeout is closed", async () => {
  const peer = echoConnection();
  let open: (c: RelayConnection) => void = () => {};
  const { tcp } = testRelay({
    limits: { connectMs: 5 },
    connect: () => new Promise((resolve) => open = resolve),
  });
  const socket = await tcp("151.101.0.223", 443);
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(socket.closed?.code, 4110);
  open(peer.connection);
  await tick();
  assert(peer.isClosed());
});

Deno.test("relay: a page that outruns the server is cut", async () => {
  // A server that never takes a byte.
  const stuck: RelayConnection = {
    readable: new ReadableStream(),
    writable: new WritableStream({ write: () => new Promise(() => {}) }),
    close: () => {},
  };
  const { tcp } = testRelay({
    limits: { upstreamQueueBytes: 8 },
    connect: () => Promise.resolve(stuck),
  });
  const socket = await tcp("151.101.0.223", 443);
  await tick();
  socket.emit("message", new Uint8Array(6).buffer);
  assertEquals(socket.closed, undefined);
  socket.emit("message", new Uint8Array(6).buffer);
  assertEquals(socket.closed?.code, 4104);
});

/** The `seq` nonces among what the relay sent. */
const seqs = (socket: FakeSocket) =>
  socket.sent.filter((f): f is string =>
    typeof f === "string" && f.startsWith("seq ")
  ).map((f) => f.slice(4));

Deno.test("relay: the server's bytes wait for proof the page received them", async () => {
  const peer = echoConnection();
  const { tcp } = testRelay({
    limits: { downstreamWindow: 2, seqEvery: 2 },
    connect: () => Promise.resolve(peer.connection),
  });
  const socket = await tcp("151.101.0.223", 443);
  await tick();
  for (const byte of [1, 2, 3, 4, 5]) {
    socket.emit("message", new Uint8Array([byte]).buffer);
  }
  await new Promise((r) => setTimeout(r, 20));
  const data = () => socket.sent.filter((f) => typeof f !== "string");
  // A seq after every second byte; three unacknowledged is past the window.
  assertEquals(data().length, 3);
  assertEquals(seqs(socket).length, 1);
  // A count of bytes is no proof any more.
  socket.emit("message", `ack ${seqs(socket)[0]}`);
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(data().length, 5);
  socket.emit("close");
});

Deno.test("relay: an acknowledgement must quote the oldest seq", async () => {
  const { tcp } = testRelay({ limits: { seqEvery: 1 } });
  for (
    const bad of [
      () => "ack 2", // a byte count, the old protocol
      (n: string[]) => `ack ${n[1]}`, // out of order
      () => "ack nonsense",
    ]
  ) {
    const socket = await tcp("151.101.0.223", 443);
    await tick();
    socket.emit("message", new Uint8Array([1]).buffer);
    socket.emit("message", new Uint8Array([2]).buffer);
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(seqs(socket).length, 2);
    socket.emit("message", bad(seqs(socket)));
    assertEquals(socket.closed?.code, 4104);
  }
});

Deno.test("relay: a page that gives no credit is cut", async () => {
  const peer = echoConnection();
  const { tcp } = testRelay({
    limits: { downstreamWindow: 0, idleMs: 30 },
    connect: () => Promise.resolve(peer.connection),
  });
  const socket = await tcp("151.101.0.223", 443);
  await tick();
  socket.emit("message", new Uint8Array([1]).buffer);
  // The page keeps sending, so the connection is not idle; still no credit.
  const keepSending = setInterval(
    () => socket.emit("message", new Uint8Array([9]).buffer),
    5,
  );
  await new Promise((r) => setTimeout(r, 80));
  clearInterval(keepSending);
  assertEquals(socket.closed?.code, 4110);
  assert(peer.isClosed());
});

/** A server that sends `size` bytes as soon as it is connected. */
function talker(size: number): RelayConnection {
  return {
    readable: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(size));
      },
    }),
    writable: new WritableStream(),
    close: () => {},
  };
}

Deno.test("relay: past the isolate's unacknowledged budget the heaviest caller is cut", async () => {
  const sizes = [6, 6, 3, 3];
  const { tcp } = testRelay({
    limits: {
      downstreamWindow: 100,
      downstreamPerClient: 100,
      downstreamTotal: 17,
      seqEvery: 1000,
    },
    connect: () => Promise.resolve(talker(sizes.shift()!)),
  });
  // Caller A holds 6 + 6 over two connections; caller B 3, then 3 more.
  const a1 = await tcp("151.101.0.223", 443);
  const a2 = await tcp("151.101.0.223", 443);
  const b1 = await tcp("151.101.0.223", 443, undefined, "192.0.2.5");
  await tick();
  await tick();
  assertEquals([a1.closed, a2.closed, b1.closed], [
    undefined,
    undefined,
    undefined,
  ]);
  // B's next 3 tip the isolate over (18 > 17): A, holding the most in all,
  // goes with both its connections, though neither is the largest alone.
  const b2 = await tcp("151.101.0.223", 443, undefined, "192.0.2.5");
  await tick();
  await tick();
  assertEquals(
    [a1.closed?.code, a2.closed?.code, b1.closed, b2.closed],
    [4104, 4104, undefined, undefined],
  );
  for (const s of [b1, b2]) s.emit("close");
});

Deno.test("relay: a tie goes to the caller longest without an acknowledgement", async () => {
  let clock = 1_000;
  const servers = [
    // Caller A: 2 bytes (a seq), then 5 more (another).
    () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(2));
          c.enqueue(new Uint8Array(5));
        },
      }),
    // Caller B: 5 bytes, never acknowledged.
    () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(5));
        },
      }),
    () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(3));
        },
      }),
  ];
  const { tcp } = testRelay({
    now: () => clock,
    limits: {
      downstreamWindow: 100,
      downstreamPerClient: 100,
      downstreamTotal: 12,
      seqEvery: 2,
    },
    connect: () =>
      Promise.resolve({
        readable: servers.shift()!(),
        writable: new WritableStream(),
        close: () => {},
      }),
  });
  const a = await tcp("151.101.0.223", 443, undefined, "192.0.2.1");
  const b = await tcp("151.101.0.223", 443, undefined, "192.0.2.2");
  await tick();
  await tick();
  // A acknowledges its first 2 bytes later: 5 each unacknowledged now,
  // and B has gone longer without an acknowledgement.
  clock += 5_000;
  a.emit("message", `ack ${seqs(a)[0]}`);
  const third = await tcp("151.101.0.223", 443, undefined, "192.0.2.3");
  await tick();
  await tick();
  assertEquals(
    [a.closed, b.closed?.code, third.closed],
    [undefined, 4104, undefined],
  );
  for (const s of [a, third]) s.emit("close");
});

Deno.test("relay: a caller past its own unacknowledged budget loses its largest holder", async () => {
  const sizes = [4, 7];
  const { tcp } = testRelay({
    limits: { downstreamWindow: 100, downstreamPerClient: 10, seqEvery: 1000 },
    connect: () => Promise.resolve(talker(sizes.shift()!)),
  });
  const small = await tcp("151.101.0.223", 443);
  await tick();
  await tick();
  const large = await tcp("151.101.0.223", 443);
  await tick();
  await tick();
  assertEquals([small.closed, large.closed?.code], [undefined, 4104]);
  small.emit("close");
});

Deno.test("relay: connections end with their token, and usage is forgotten later", async () => {
  let clock = 1_000_000;
  const { tcp, relay, token } = testRelay({
    limits: { tokenTtlMs: 30 },
    now: () => clock,
  });
  const socket = await tcp("151.101.0.223", 443);
  await tick();
  assertEquals(socket.sent, ["ok"]);
  assertEquals(relay.usage.tokens.size, 1);
  await new Promise((r) => setTimeout(r, 60));
  assertEquals(socket.closed?.code, 4013);
  clock += 1000;
  // Not swept on every request...
  const next = await tcp("151.101.0.223", 443, await token());
  assertEquals(relay.usage.tokens.size, 2);
  next.emit("close");
  // ...but once the sweep interval has passed.
  clock += 30_000;
  const later = await tcp("151.101.0.223", 443, await token());
  assertEquals(relay.usage.tokens.size, 1);
  later.emit("close");
});

Deno.test("relay: callers are counted by IPv4 address or IPv6 /64", () => {
  assertEquals(clientKey("198.51.100.7"), "198.51.100.7");
  assertEquals(
    clientKey("2001:db8:aa:bb:1:2:3:4"),
    clientKey("2001:0db8:00aa:00bb:ffff::9"),
  );
  assert(clientKey("2001:db8:aa:bb::1") !== clientKey("2001:db8:aa:bc::1"));
  // An IPv6 address that carries an IPv4 one is that IPv4 caller.
  for (
    const carried of [
      "::ffff:198.51.100.7",
      "64:ff9b::198.51.100.7",
      "64:ff9b::c633:6407",
      "2002:c633:6407::1",
    ]
  ) {
    assertEquals(clientKey(carried), "198.51.100.7", carried);
  }
});

Deno.test("relay: rotating IPv6 addresses in one /64 does not mint more tokens", async () => {
  const { get } = testRelay({ limits: { tokensPerMinute: 2 } });
  const statuses = [];
  for (let i = 1; i <= 3; i++) {
    statuses.push(
      (await get("/token?turnstile=human", {}, `2001:db8:1:2::${i}`)).status,
    );
  }
  assertEquals(statuses, [200, 200, 429]);
  assertEquals(
    (await get("/token?turnstile=human", {}, "2001:db8:1:3::1")).status,
    200,
  );
});

Deno.test("relay: a token is still bound to its exact IPv6 address", async () => {
  const { get, token } = testRelay();
  const t = encodeURIComponent(await token("2001:db8:1:2::1"));
  const there = await get(
    `/dns?name=pypi.org&token=${t}`,
    {},
    "2001:db8:1:2::1",
  );
  assertEquals(there.status, 200);
  const sibling = await get(
    `/dns?name=pypi.org&token=${t}`,
    {},
    "2001:db8:1:2::2",
  );
  assertEquals(sibling.status, 401);
});

Deno.test("relay: connections and bytes are capped per caller across its tokens", async () => {
  const peer = echoConnection();
  let first = true;
  const { tcp, token } = testRelay({
    limits: { socketsPerToken: 16, socketsPerClient: 2, bytesPerClient: 4 },
    connect: () => {
      const c = first ? peer.connection : echoConnection().connection;
      first = false;
      return Promise.resolve(c);
    },
  });
  const a = await tcp("151.101.0.223", 443, await token());
  const b = await tcp("151.101.0.223", 443, await token());
  const c = await tcp("151.101.0.223", 443, await token());
  assertEquals([a.closed, b.closed, c.closed?.code], [
    undefined,
    undefined,
    4011,
  ]);
  // Another caller has its own count.
  const other = await tcp("151.101.0.223", 443, undefined, "192.0.2.5");
  assertEquals(other.closed, undefined);
  await tick();
  // Bytes across the caller's tokens.
  a.emit("message", new Uint8Array(3).buffer);
  b.emit("message", new Uint8Array(3).buffer);
  assertEquals(b.closed?.code, 4104);
  for (const s of [a, other]) s.emit("close");
});

const stuck = (): RelayConnection => ({
  readable: new ReadableStream(),
  writable: new WritableStream({ write: () => new Promise(() => {}) }),
  close: () => {},
});

Deno.test("relay: queued upstream bytes are capped per caller", async () => {
  const { tcp, token } = testRelay({
    limits: { upstreamQueueBytes: 100, upstreamQueuePerClient: 10 },
    connect: () => Promise.resolve(stuck()),
  });
  const a = await tcp("151.101.0.223", 443, await token());
  const b = await tcp("151.101.0.223", 443, await token());
  await tick();
  a.emit("message", new Uint8Array(6).buffer);
  b.emit("message", new Uint8Array(6).buffer); // 12 > 10 for this caller
  assertEquals([a.closed, b.closed?.code], [undefined, 4104]);
  a.emit("close");
});

Deno.test("relay: a full isolate budget cuts the heaviest caller, not the last sender", async () => {
  const { tcp } = testRelay({
    limits: { upstreamQueueTotal: 16 },
    connect: () => Promise.resolve(stuck()),
  });
  const heavy = await tcp("151.101.0.223", 443);
  const light = await tcp("151.101.0.223", 443, undefined, "192.0.2.5");
  await tick();
  heavy.emit("message", new Uint8Array(12).buffer);
  light.emit("message", new Uint8Array(6).buffer); // 18 > 16 in all
  assertEquals([heavy.closed?.code, light.closed], [4104, undefined]);
  // The heavy one's bytes are released: the light one goes on.
  light.emit("message", new Uint8Array(6).buffer);
  assertEquals(light.closed, undefined);
  light.emit("close");
});

Deno.test("relay: a tie on queued bytes goes to the caller whose write waits longest", async () => {
  let clock = 1_000;
  const { tcp } = testRelay({
    now: () => clock,
    limits: { upstreamQueueTotal: 10 },
    connect: () => Promise.resolve(stuck()),
  });
  // The caller whose write waits longer connects second: map order would
  // pick the other one.
  const newer = await tcp("151.101.0.223", 443, undefined, "192.0.2.2");
  const older = await tcp("151.101.0.223", 443, undefined, "192.0.2.1");
  await tick();
  older.emit("message", new Uint8Array(5).buffer);
  clock += 5_000;
  newer.emit("message", new Uint8Array(5).buffer);
  const third = await tcp("151.101.0.223", 443, undefined, "192.0.2.3");
  await tick();
  third.emit("message", new Uint8Array(1).buffer);
  assertEquals(
    [older.closed?.code, newer.closed, third.closed],
    [4104, undefined, undefined],
  );
  for (const s of [newer, third]) s.emit("close");
});

Deno.test("relay: a write the server does not take is cut", async () => {
  const { tcp } = testRelay({
    limits: { writeStallMs: 20 },
    connect: () => Promise.resolve(stuck()),
  });
  const socket = await tcp("151.101.0.223", 443);
  await tick();
  socket.emit("message", new Uint8Array(1).buffer);
  await new Promise((r) => setTimeout(r, 60));
  assertEquals(socket.closed?.code, 4110);
});

Deno.test("relay: /dns questions are limited per token and per caller", async () => {
  const { get, token } = testRelay({
    limits: { dnsPerMinute: 2, dnsPerClientPerMinute: 3 },
    resolve: () => Promise.resolve(["151.101.0.223"]),
  });
  const ask = async (t: string) =>
    (await get(`/dns?name=pypi.org&token=${encodeURIComponent(t)}`)).status;
  const first = await token();
  assertEquals([await ask(first), await ask(first), await ask(first)], [
    200,
    200,
    429,
  ]);
  // A fresh token from the same caller: the caller's count goes on.
  const second = await token();
  assertEquals([await ask(second), await ask(second)], [200, 429]);
});

Deno.test("relay: /token needs a Turnstile answer that passes", async () => {
  const { get } = testRelay();
  assertEquals((await get("/token")).status, 403);
  assertEquals((await get("/token?turnstile=bot")).status, 403);
  assertEquals((await get("/token?turnstile=human")).status, 200);
});

Deno.test("relay: without a human check a page on an allowed origin gets a token unasked", async () => {
  const { get } = testRelay({ humanCheck: "none" });
  assertEquals((await get("/token")).status, 200);
  assertEquals(
    (await get("/token", { Origin: "https://elsewhere.example" })).status,
    403,
  );
});

Deno.test("relay: no human check and no Turnstile verification is refused unless asked for", () => {
  const platform = {
    secret: SECRET,
    allowedOrigins: [ORIGIN],
    resolve: () => Promise.resolve([]),
    connect: () => Promise.reject(new Error("no")),
    upgrade: () => {
      throw new Error("no");
    },
  };
  assertThrows(() => createRelay(platform), Error, "Turnstile");
  createRelay({ ...platform, humanCheck: "none" });
  // Both: undecided, so refused.
  assertThrows(
    () =>
      createRelay({
        ...platform,
        humanCheck: "none",
        verifyHuman: () => Promise.resolve(true),
      }),
    Error,
    "no human check",
  );
});

Deno.test("relay: an operator's reach replaces the ports and adds private networks", async () => {
  const { tcp, get, token, connects } = testRelay({
    reach: reachOf("443, 5432", "10.20.0.0/16"),
    resolve: () =>
      Promise.resolve(["151.101.0.223", "10.20.3.4", "10.21.0.1", "127.0.0.1"]),
  });
  const inside = await tcp("10.20.3.4", 5432);
  const outside = await tcp("151.101.0.223", 443);
  await tick();
  assertEquals([inside.sent, outside.sent], [["ok"], ["ok"]]);
  // 80 is no longer allowed; other private networks and loopback never were.
  assertEquals((await tcp("151.101.0.223", 80)).closed?.code, 4013);
  for (const host of ["10.21.0.1", "127.0.0.1", "169.254.169.254"]) {
    assertEquals((await tcp(host, 443)).closed?.code, 4013, host);
  }
  assertEquals(connects, ["10.20.3.4:5432", "151.101.0.223:443"]);
  const t = encodeURIComponent(await token());
  assertEquals(await (await get(`/dns?name=db.corp&token=${t}`)).json(), {
    addresses: ["151.101.0.223", "10.20.3.4"],
  });
  for (const socket of [inside, outside]) socket.emit("close");
  await tick();
});

Deno.test("relay reach: unset keeps the public default; a malformed list is refused", () => {
  const unset = reachOf(undefined, " ");
  assertEquals([...unset.ports], [80, 443, 9418]);
  assert(unset.address("8.8.8.8"));
  assert(!unset.address("10.0.0.1"));
  assertEquals([...portsOf("22,8080")], [22, 8080]);
  for (const bad of ["", "0", "65536", "80;443", "http", "080", "80,"]) {
    assertThrows(() => portsOf(bad), Error, "not a port", bad);
  }
  const net = inNets("192.168.1.0/24, 10.0.0.0/8");
  assert(net("192.168.1.77") && net("10.255.0.1"));
  assert(!net("192.168.2.1") && !net("fc00::1") && !net("nope"));
  // Whatever is listed, never this network, loopback, link-local
  // (metadata), Azure's platform address or multicast and above.
  const all = inNets(
    "0.0.0.0/0, 127.0.0.0/8, 168.63.129.16/32, 169.254.0.0/16",
  );
  assert(all("203.0.113.9") && all("10.0.0.1"));
  // Only that one address: its neighbours stay reachable.
  for (const ip of ["168.63.129.15", "168.63.129.17"]) {
    assert(isPublicAddress(ip) && all(ip), ip);
  }
  for (
    const ip of [
      "0.0.0.0",
      "0.1.2.3",
      "127.0.0.1",
      "168.63.129.16",
      "169.254.169.254",
      "224.0.0.1",
      "255.255.255.255",
    ]
  ) {
    assert(!all(ip), ip);
  }
  for (
    const bad of [
      "",
      "10.0.0.0",
      "10.0.0.0/33",
      "10.0.0.1/8",
      "fc00::/7",
      "10.0.0.0/8/1",
      "010.0.0.0/8",
    ]
  ) {
    assertThrows(() => inNets(bad), Error, "not an IPv4 network", bad);
  }
});

Deno.test("relay: siteverify takes only a yes for this site and action", async () => {
  const asked: URLSearchParams[] = [];
  const answer = (body: unknown, status = 200) =>
    ((_input: unknown, init?: RequestInit) => {
      asked.push(new URLSearchParams(init!.body as URLSearchParams));
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }) as typeof fetch;
  const expect = { hostnames: ["site.test"], action: "relay-token" };
  const good = { success: true, hostname: "site.test", action: "relay-token" };
  assert(await siteverify("s", "r", "198.51.100.7", expect, answer(good)));
  assertEquals(
    [...asked[0]],
    [["secret", "s"], ["response", "r"], ["remoteip", "198.51.100.7"]],
  );
  for (
    const [body, status] of [
      [{ ...good, success: false }, 200],
      [{ ...good, success: "yes" }, 200],
      [good, 500],
      // An answer from a widget on another site, or for another action.
      [{ ...good, hostname: "example.com" }, 200],
      [{ ...good, action: "login" }, 200],
      [{ success: true }, 200],
    ] as const
  ) {
    assert(
      !await siteverify("s", "r", "a", expect, answer(body, status)),
      JSON.stringify(body),
    );
  }
  assert(
    !await siteverify(
      "s",
      "r",
      "a",
      expect,
      () => Promise.reject(new Error("down")),
    ),
  );
  // Without expectations (Cloudflare's test secrets, locally) success is
  // enough: those answer example.com and no action.
  assert(
    await siteverify("s", "r", "a", undefined, answer({ success: true })),
  );
});

Deno.test("relay: the Worker refuses to serve without its rate limiting binding", () => {
  const limiter = { limit: () => Promise.resolve({ success: true }) };
  const env = {
    RELAY_SECRET: SECRET,
    RELAY_ORIGINS: `${ORIGIN}, `,
    TURNSTILE_SECRET: "t",
  };
  assertEquals(
    workerConfigProblem({ ...env, TOKEN_LIMITER: limiter }),
    undefined,
  );
  assert(workerConfigProblem(env)?.includes("TOKEN_LIMITER"));
  // Cloudflare's always-pass test secrets are for local runs only.
  for (const secret of TURNSTILE_TEST_SECRETS) {
    assert(
      workerConfigProblem({
        ...env,
        TURNSTILE_SECRET: secret,
        TOKEN_LIMITER: limiter,
      })?.includes("test secrets"),
    );
  }
  assert(
    workerConfigProblem({
      ...env,
      TURNSTILE_SECRET: undefined,
      TOKEN_LIMITER: limiter,
    })?.includes("TURNSTILE_SECRET"),
  );
  assert(
    workerConfigProblem({ ...env, RELAY_SECRET: "", TOKEN_LIMITER: limiter })
      ?.includes("RELAY_SECRET"),
  );
  assert(
    workerConfigProblem({
      RELAY_SECRET: SECRET,
      TURNSTILE_SECRET: "t",
      TOKEN_LIMITER: limiter,
    })
      ?.includes("RELAY_ORIGINS"),
  );
});

/** A relay that may reach `allow`, whose names answer as `dns` says. */
function listedRelay(
  dns: Record<string, string[]>,
  allow: string,
  options: Parameters<typeof testRelay>[0] & {
    nets?: string;
    privateNames?: string;
  } = {},
) {
  const looked: string[] = [];
  const events: RelayEvent[] = [];
  const relay = testRelay({
    reach: reachOf(undefined, options.nets, allow, options.privateNames),
    resolve: (name) => {
      looked.push(name);
      return Promise.resolve(dns[name] ?? []);
    },
    onEvent: (event) => events.push(event),
    ...options,
  });
  const ask = async (name: string, client = CLIENT, token?: string) => {
    const t = encodeURIComponent(token ?? await relay.token(client));
    const response = await relay.get(
      `/dns?name=${name}&token=${t}`,
      {},
      client,
    );
    const body = await response.json();
    return response.ok ? body.addresses : `${response.status} ${body.error}`;
  };
  /** Whether a connection opens; it is closed again. */
  const opens = async (host: string, client = CLIENT, port = 443) => {
    const socket = await relay.tcp(host, port, undefined, client);
    await tick();
    const open = socket.sent[0] === "ok";
    if (!open) assertEquals(socket.closed?.code, 4013);
    socket.emit("close");
    await tick();
    return open;
  };
  return { ...relay, looked, events, ask, opens };
}

/** The events of connections that are over. */
const over = (events: RelayEvent[]) =>
  events.filter((e) => e.type === "connection");

const A = "151.101.0.223";
const B = "140.82.112.3";

Deno.test("relay names: a listed name's address is reached, and nothing else", async () => {
  const { ask, opens, looked, connects } = listedRelay(
    {
      "registry.example.org": [A],
      "a.b.example.com": [B],
      "evil.example.com": ["127.0.0.1", "169.254.169.254", "168.63.129.16"],
      "inside.example.com": ["10.20.3.4"],
      "other.test": ["8.8.8.8"],
    },
    "registry.example.org, *.Example.com",
  );
  assertEquals(await opens(A), false, "before any lookup");
  assertEquals(await ask("Registry.example.org"), [A]);
  assertEquals(await ask("a.b.example.com"), [B]);
  assertEquals([await opens(A), await opens(B)], [true, true]);
  assertEquals(await opens(A, CLIENT, 22), false, "a port not listed");
  assertEquals(await opens("8.8.8.8"), false, "never looked up");
  assertEquals(await opens(A, "session-2"), false, "another caller's");
  looked.length = 0;
  for (
    const name of [
      "other.test",
      "example.com",
      "evilexample.com",
      "a.registry.example.org",
      "registry.example.org.evil.test",
    ]
  ) {
    assertEquals(await ask(name), "403 not an allowed name", name);
  }
  assertEquals(looked, [], "a refused name is not looked up");
  for (const name of ["evil.example.com", "inside.example.com"]) {
    assertEquals(await ask(name), [], name);
  }
  assertEquals(await opens("127.0.0.1"), false);
  assertEquals(await opens("10.20.3.4"), false);
  assertEquals(connects, [`${A}:443`, `${B}:443`]);
});

Deno.test("relay names: only a private name may answer with a private address", async () => {
  const dns = {
    "git.corp.example": ["10.20.3.4", "10.21.0.1"],
    "www.corp.example": ["10.20.3.4", A],
  };
  const { ask, opens } = listedRelay(dns, "*.corp.example", {
    nets: "10.20.0.0/16",
    privateNames: "git.corp.example",
  });
  assertEquals(await ask("www.corp.example"), [A]);
  assertEquals(await opens("10.20.3.4"), false);
  assertEquals(await ask("git.corp.example"), ["10.20.3.4"]);
  assertEquals(await opens("10.20.3.4"), true);
  // `*` is the reach without a list: no lookup, public and listed networks.
  const all = listedRelay(dns, "*", { nets: "10.20.0.0/16" });
  assertEquals([await all.opens(A), await all.opens("10.20.3.4")], [
    true,
    true,
  ]);
  assertEquals(await all.opens("10.21.0.1"), false);
  assertEquals(await all.ask("www.corp.example"), ["10.20.3.4", A]);
});

Deno.test("relay names: lists that are malformed or do not fit together are refused", () => {
  for (
    const bad of ["", "localhost", "*.", "a*.com", "a.example,", "*,a.example"]
      .concat("a.example.", "10.0.0.1", "*.0.0.1", "https://a.example")
  ) {
    assertThrows(
      () => reachOf(undefined, undefined, bad),
      Error,
      "not a name",
      bad,
    );
  }
  const nets = "10.0.0.0/8";
  const refused = (why: string, ...args: (string | undefined)[]) =>
    assertThrows(() => reachOf(undefined, ...args as [string]), Error, why);
  refused("without private names", nets, "a.example");
  refused("without private networks", undefined, "a.example", "a.example");
  refused("and a list", nets, undefined, "a.example");
  refused("not an allowed one", nets, "a.example", "b.example");
  refused("not an allowed one", nets, "a.x.example", "*.x.example");
  reachOf(undefined, nets, "*.x.example", "*.y.x.example, a.x.example");
  reachOf(undefined, nets, "*");
});

Deno.test("relay names: an address lasts an hour from its last answer, across tokens", async () => {
  let t = 1_000_000;
  const hour = 60 * 60 * 1000;
  const { ask, opens } = listedRelay({ "a.example": [A] }, "a.example", {
    now: () => t,
  });
  await ask("a.example");
  t += hour - 1;
  // A new token each time, and no new lookup.
  assertEquals(await opens(A), true);
  t += 1;
  assertEquals(await opens(A), false);
  await ask("a.example");
  t += hour / 2;
  await ask("a.example");
  t += hour - 1;
  assertEquals(await opens(A), true, "the later answer counts");
  // A caller that comes back is remembered for longer: its first token was
  // good for 20 minutes, and an address for an hour.
  await ask("a.example", "session-2");
  t += hour * 7 / 6;
  await ask("a.example", "session-2");
  t += hour / 3;
  assertEquals(await opens(A, "session-2"), true);
});

Deno.test("relay names: at most the latest 8 names are kept for an address", async () => {
  const names = Array.from({ length: 10 }, (_, i) => `n${i}.example`);
  const { ask, opens, events } = listedRelay(
    Object.fromEntries(names.map((name) => [name, [A]])),
    "*.example",
  );
  for (const name of names) await ask(name);
  events.length = 0;
  await opens(A);
  assertEquals(
    over(events).map((e) => e.names),
    [names.slice(2)],
  );
});

Deno.test("relay names: past the most addresses the oldest answer goes first", async () => {
  const dns: Record<string, string[]> = {
    "all.example": Array.from(
      { length: 1024 },
      (_, i) => `8.8.${i >> 8}.${i & 255}`,
    ),
    "first.example": ["8.8.0.0"],
    "one.example": [A],
  };
  const { ask, opens } = listedRelay(dns, "*.example");
  await ask("all.example");
  await ask("first.example"); // answered again: no longer the oldest
  await ask("one.example");
  assertEquals([await opens("8.8.0.0"), await opens(A)], [true, true]);
  assertEquals([await opens("8.8.0.1"), await opens("8.8.0.2")], [false, true]);
});

Deno.test("relay: nothing of a session outlasts its deadline", async () => {
  const start = Date.now();
  let t = start;
  const { get, tcp, token } = testRelay({
    now: () => t,
    // Whole milliseconds are what a token can hold.
    deadlines: { "session-1": start + 50.5 },
  });
  const answer = await (await get("/token?turnstile=human", {}, "session-1"))
    .json();
  assertEquals([answer.expires, answer.ttl], [start + 50, 0.05]);
  const open = await tcp(A, 443, answer.token, "session-1");
  await tick();
  assertEquals(open.closed, undefined);
  await new Promise((r) => setTimeout(r, 80));
  assertEquals(open.closed?.reason, "the token expired");
  t = start + 51;
  assertEquals(
    (await get("/token?turnstile=human", {}, "session-1")).status,
    401,
  );
  assert(await token("session-2"));
});

Deno.test("relay: an ended session loses its connections, addresses and token", async () => {
  const t = 1_000_000;
  let answerLate: (ips: string[]) => void = () => {};
  const deadlines: Record<string, number> = {
    "session-1": 2_000_000,
    "session-2": 2_000_000,
  };
  const { relay, get, tcp, token, sockets } = testRelay({
    now: () => t,
    reach: reachOf(undefined, undefined, "a.example,late.example"),
    resolve: (name) =>
      name === "a.example"
        ? Promise.resolve([A])
        : new Promise((resolve) => answerLate = resolve),
    deadlines,
  });
  const tokens = {
    one: encodeURIComponent(await token("session-1")),
    two: encodeURIComponent(await token("session-2")),
  };
  const dns = (name: string, t: string, client: string) =>
    get(`/dns?name=${name}&token=${t}`, {}, client);
  await dns("a.example", tokens.one, "session-1");
  await dns("a.example", tokens.two, "session-2");
  const mine = await tcp(A, 443, undefined, "session-1");
  const other = await tcp(A, 443, undefined, "session-2");
  await tick();
  const asking = dns("late.example", tokens.one, "session-1");
  await tick();
  deadlines["session-1"] = 0;
  relay.endSession("session-1");
  assertEquals(mine.closed?.reason, "the session is over");
  assertEquals(other.closed, undefined);
  answerLate([B]);
  assertEquals((await asking).status, 401, "an answer that came too late");
  const before = sockets.length;
  for (
    const path of [
      "/token?turnstile=human",
      `/dns?name=a.example&token=${tokens.one}`,
      `/tcp?host=${A}&port=443&token=${tokens.one}`,
    ]
  ) {
    const headers = { Upgrade: "websocket" };
    assertEquals((await get(path, headers, "session-1")).status, 401, path);
  }
  assertEquals(sockets.length, before);
  other.emit("close");
  await tick();
});

Deno.test("relay: a full relay takes no new caller, and one that ends frees its place", async () => {
  let t = 1_000_000;
  const { relay, get, token } = testRelay({
    now: () => t,
    limits: { callersTotal: 2 },
    deadlines: { "session-1": 1_001_000, "session-2": 3_000_000 },
  });
  const status = async (client: string) =>
    (await get("/token?turnstile=human", {}, client)).status;
  await token("session-1");
  await token("session-2");
  assertEquals(await status("session-3"), 503);
  assertEquals(await status("session-1"), 200, "the known ones go on");
  t = 1_001_000; // session-1 is over
  assertEquals(await status("session-3"), 200);
  assertEquals(await status("session-4"), 503);
  relay.endSession("session-2");
  assertEquals(await status("session-4"), 200);
});

Deno.test("relay: connections are capped in all, and each end frees one", async () => {
  let fail = false;
  const { tcp } = testRelay({
    limits: { socketsTotal: 2 },
    connect: () =>
      fail
        ? Promise.reject(new Error("refused"))
        : Promise.resolve(echoConnection().connection),
  });
  const one = await tcp(A, 443, undefined, "192.0.2.1");
  const two = await tcp(A, 443, undefined, "192.0.2.2");
  await tick();
  assertEquals((await tcp(A, 443, undefined, "192.0.2.3")).closed?.code, 4011);
  one.emit("close");
  two.emit("close");
  await tick();
  fail = true;
  for (let i = 0; i < 3; i++) {
    const failed = await tcp(A, 443, undefined, "192.0.2.3");
    await tick();
    assertEquals(failed.closed?.code, 4111);
  }
  fail = false;
  const again = [
    await tcp(A, 443, undefined, "192.0.2.1"),
    await tcp(A, 443, undefined, "192.0.2.2"),
  ];
  await tick();
  assertEquals(again.map((s) => s.sent[0]), ["ok", "ok"]);
  for (const socket of again) socket.emit("close");
  await tick();
});

Deno.test("relay: every lookup and connection is told of once, with what it was", async () => {
  let t = 1_000_000;
  const { ask, tcp, events } = listedRelay(
    { "a.example.": [A], "b.example": [A] },
    "*.example",
    { now: () => t },
  );
  /** The events so far, each with its token's id. */
  const told = () =>
    events.splice(0).map(({ token, ...event }) => {
      assertEquals(token.length, 16);
      return event;
    });
  await ask("a.example.");
  await ask("b.example");
  await ask("b.example"); // named once, however often it is asked
  await ask("no.test");
  await ask("x".repeat(400));
  const who = { client: CLIENT, request: "" };
  assertEquals(told(), [
    { type: "lookup", ...who, name: "a.example.", allowed: true },
    { type: "lookup", ...who, name: "b.example", allowed: true },
    { type: "lookup", ...who, name: "b.example", allowed: true },
    { type: "lookup", ...who, name: "no.test", allowed: false },
    { type: "lookup", ...who, name: "x".repeat(253), allowed: false },
  ]);
  const open = await tcp(A, 443);
  await tick();
  open.emit("message", new Uint8Array([1, 2, 3]).buffer);
  await tick();
  const names = ["a.example", "b.example"];
  assertEquals(
    told(),
    [{ type: "connecting", ...who, address: A, port: 443, names }],
    "an open connection is not over",
  );
  t += 1500;
  open.emit("close");
  open.emit("close");
  await tcp("8.8.8.8", 443);
  await tcp("x".repeat(300), NaN);
  const base = { type: "connection" as const, ...who, port: 443 };
  assertEquals(told(), [
    {
      ...base,
      address: A,
      names,
      refused: false,
      result: "",
      up: 3,
      down: 3,
      durationMs: 1500,
    },
    {
      ...base,
      address: "8.8.8.8",
      names: [],
      refused: true,
      result: "no allowed name answered with 8.8.8.8",
      up: 0,
      down: 0,
      durationMs: 0,
    },
    {
      ...base,
      address: "x".repeat(253),
      port: 0,
      names: [],
      refused: true,
      result: "port NaN is not allowed",
      up: 0,
      down: 0,
      durationMs: 0,
    },
  ]);
});

Deno.test("relay: a refusal of any length closes the socket", async () => {
  const { tcp } = testRelay();
  const refused = await tcp("x".repeat(5000), 443);
  assertEquals(refused.closed?.code, 4013);
});

Deno.test("relay: an address is ended by the key it is counted by", async () => {
  const { relay, tcp } = testRelay();
  const open = await tcp(A, 443, undefined, "2a00:1:2:3::9");
  await tick();
  relay.endSession("2a00:1:2:3::1");
  assertEquals(open.closed?.reason, "the session is over");
});

Deno.test("relay: a page that leaves mid-connect holds its place until the connect settles", async () => {
  const settle: ((connection: RelayConnection) => void)[] = [];
  const { tcp } = testRelay({
    limits: { socketsTotal: 1 },
    connect: () => new Promise((resolve) => settle.push(resolve)),
  });
  const left = await tcp(A, 443, undefined, "192.0.2.1");
  left.emit("close");
  assertEquals((await tcp(A, 443, undefined, "192.0.2.2")).closed?.code, 4011);
  const late = echoConnection();
  settle[0](late.connection);
  await tick();
  assert(late.isClosed());
  const next = await tcp(A, 443, undefined, "192.0.2.2");
  settle[1](echoConnection().connection);
  await tick();
  assertEquals(next.sent[0], "ok");
  next.emit("close");
});

Deno.test("relay: a record that cannot be written stops nothing", async () => {
  const { relay, tcp } = testRelay({
    onEvent: () => {
      throw new Error("no space left on the disk");
    },
  });
  const open = [await tcp(A, 443), await tcp(A, 443)];
  await tick();
  assertEquals((await tcp("10.0.0.1", 443)).closed?.code, 4013);
  relay.endSession(CLIENT);
  assertEquals(
    open.map((s) => s.closed?.reason),
    ["the session is over", "the session is over"],
  );
  assertEquals(relay.usage.clients.get(CLIENT)?.open, 0);
});

Deno.test("relay: a socket that fails is told of as that", async () => {
  const events: RelayEvent[] = [];
  const { tcp } = testRelay({ onEvent: (event) => events.push(event) });
  const open = await tcp(A, 443);
  await tick();
  open.emit("error");
  open.emit("close");
  assertEquals(
    over(events).map((e) => e.result),
    ["the page's connection failed"],
  );
});

Deno.test("relay names: a name that answered too long ago is not told of", async () => {
  let t = 1_000_000;
  const { ask, opens, events } = listedRelay(
    { "a.example": [A], "b.example": [A] },
    "*.example",
    { now: () => t },
  );
  await ask("a.example");
  t += 60 * 60 * 1000;
  await ask("b.example");
  events.length = 0;
  await opens(A);
  assertEquals(
    over(events).map((e) => e.names),
    [["b.example"]],
  );
});

Deno.test("relay: without a list, a caller's place is free when its token expires", async () => {
  let t = 1_000_000;
  const { get, token } = testRelay({
    now: () => t,
    limits: { callersTotal: 1 },
  });
  await token("192.0.2.1");
  t += 20 * 60 * 1000 - 1;
  const status = async () =>
    (await get("/token?turnstile=human", {}, "192.0.2.2")).status;
  assertEquals(await status(), 503);
  t += 1;
  assertEquals(await status(), 200);
});

Deno.test("relay: an answer that comes after the session is not given", async () => {
  let answer: ((ips: string[]) => void) | undefined;
  const deadlines = { "session-1": 2_000_000 };
  const { get, token } = testRelay({
    now: () => 1_000_000,
    resolve: () => new Promise((resolve) => answer = resolve),
    deadlines,
  });
  const t = encodeURIComponent(await token("session-1"));
  const asking = get(`/dns?name=a.example&token=${t}`, {}, "session-1");
  while (answer === undefined) await tick();
  deadlines["session-1"] = 0;
  answer([A]);
  assertEquals((await asking).status, 401);
});

Deno.test("relay: a connect that comes up when its token is over is not used", async () => {
  let t = 1_000_000;
  let up: (connection: RelayConnection) => void = () => {};
  const { tcp } = testRelay({
    now: () => t,
    connect: () => new Promise((resolve) => up = resolve),
  });
  const socket = await tcp(A, 443);
  t += 20 * 60 * 1000;
  const late = echoConnection();
  up(late.connection);
  await tick();
  assertEquals(socket.sent, []);
  assertEquals(socket.closed?.reason, "the token expired");
  assert(late.isClosed());
});

Deno.test("relay: bytes are told of by their direction", async () => {
  const events: RelayEvent[] = [];
  const peer: RelayConnection = {
    readable: new ReadableStream({
      start: (controller) => controller.enqueue(new Uint8Array(7)),
    }),
    writable: new WritableStream(),
    close: () => {},
  };
  const { tcp } = testRelay({
    onEvent: (event) => events.push(event),
    connect: () => Promise.resolve(peer),
  });
  const open = await tcp(A, 443);
  await tick();
  open.emit("message", new Uint8Array(3).buffer);
  open.emit("close");
  assertEquals(
    over(events).map((e) => [e.up, e.down]),
    [[3, 7]],
  );
});

Deno.test("relay: pages that leave mid-connect use up their caller's places, not everyone's", async () => {
  const { tcp, connects } = testRelay({
    limits: { socketsTotal: 100, connectMs: 50 },
    connect: () => new Promise(() => {}),
  });
  for (let i = 0; i < 100; i++) (await tcp(A, 443)).emit("close");
  assertEquals(connects.length, 32);
  const other = await tcp(A, 443, undefined, "192.0.2.2");
  assertEquals([connects.length, other.closed], [33, undefined]);
  other.emit("close");
  // Without a total, as on the public relay, only open ones count.
  const open = testRelay({
    limits: { connectMs: 50 },
    connect: () => new Promise(() => {}),
  });
  for (let i = 0; i < 40; i++) (await open.tcp(A, 443)).emit("close");
  assertEquals(open.connects.length, 40);
  await new Promise((r) => setTimeout(r, 60)); // the connects' timers
});

Deno.test("relay: a socket that cannot be told of its connection ends it", async () => {
  const peer = echoConnection();
  const { relay, tcp, sockets } = testRelay({
    connect: () => {
      sockets.at(-1)!.send = () => {
        throw new Error("already closed");
      };
      return Promise.resolve(peer.connection);
    },
  });
  await tcp(A, 443);
  await tick();
  assert(peer.isClosed());
  assertEquals(relay.usage.clients.get(CLIENT)?.open, 0);
});

Deno.test("relay: a connect that throws frees its place", async () => {
  let fail = true;
  const { tcp } = testRelay({
    limits: { socketsTotal: 1 },
    connect: () => {
      if (fail) throw new Error("no such network");
      return Promise.resolve(echoConnection().connection);
    },
  });
  const failed = await tcp(A, 443);
  await tick();
  assertEquals(failed.closed?.code, 4111);
  fail = false;
  const next = await tcp(A, 443);
  await tick();
  assertEquals(next.sent[0], "ok");
  next.emit("close");
});

Deno.test("relay: a connection ends by its session's deadline as it is then", async () => {
  const start = Date.now();
  const deadlines = { "session-1": start + 60_000 };
  const { tcp, token } = testRelay({ deadlines });
  const t = await token("session-1");
  deadlines["session-1"] = Date.now() + 400;
  const open = await tcp(A, 443, t, "session-1");
  await tick();
  assertEquals(open.closed, undefined);
  await new Promise((r) => setTimeout(r, 450));
  assertEquals(open.closed?.reason, "the token expired");
});

Deno.test("relay: with a total or without, no caller is remembered for long", async () => {
  for (const socketsTotal of [Infinity, 100]) {
    let t = 1_000_000;
    let settle: (connection: RelayConnection) => void = () => {};
    const { relay, tcp } = testRelay({
      now: () => t,
      limits: { socketsTotal, connectMs: 50 },
      connect: () => new Promise((resolve) => settle = resolve),
    });
    (await tcp(A, 443)).emit("close");
    const mine = settle;
    t += 2 * 60 * 60 * 1000;
    (await tcp(A, 443, undefined, "192.0.2.2")).emit("close");
    // Only a total has a use for a connect still under way.
    assertEquals(relay.usage.clients.has(CLIENT), socketsTotal === 100);
    mine(echoConnection().connection);
    await tick();
    t += 60_000;
    (await tcp(A, 443, undefined, "192.0.2.2")).emit("close");
    assertEquals(relay.usage.clients.has(CLIENT), false);
    await new Promise((r) => setTimeout(r, 60)); // the connects' timers
  }
});

Deno.test("relay log: a connection is told of before it is tried, and when it is over", async () => {
  const events: RelayEvent[] = [];
  let toldFirst = false;
  const { get, token, sockets } = testRelay({
    now: () => 1_000_000,
    resolve: () => Promise.resolve([A]),
    onEvent: (event) => events.push(event),
    connect: () => {
      toldFirst = events.at(-1)?.type === "connecting";
      return Promise.resolve(echoConnection().connection);
    },
  });
  const t = await token();
  const of = `token=${encodeURIComponent(t)}`;
  await get(`/dns?name=a.example&request=look-1&${of}`);
  await get(`/tcp?host=${A}&port=443&request=conn_2&${of}`, {
    Upgrade: "websocket",
  });
  await tick();
  sockets[0].emit("close");
  assert(toldFirst);
  const [id] = t.split(".");
  assertEquals(
    events.map((e) => [e.type, e.token, e.request]),
    [
      ["lookup", id, "look-1"],
      ["connecting", id, "conn_2"],
      ["connection", id, "conn_2"],
    ],
  );
  assertEquals(events[1], {
    type: "connecting",
    client: CLIENT,
    token: id,
    request: "conn_2",
    address: A,
    port: 443,
    names: [],
  });
});

Deno.test("relay log: a refused connection is told of once, and only a page's own id is quoted", async () => {
  const events: RelayEvent[] = [];
  const { get, token } = testRelay({ onEvent: (event) => events.push(event) });
  const t = encodeURIComponent(await token());
  for (const request of ["x".repeat(65), "a%0Ab", "%7B%7D", ""]) {
    await get(`/tcp?host=10.0.0.1&port=443&request=${request}&token=${t}`, {
      Upgrade: "websocket",
    });
  }
  await get(`/tcp?host=10.0.0.1&port=443&token=${t}`, {
    Upgrade: "websocket",
  });
  assertEquals(
    events.map((e) => [e.type, e.request]),
    Array(5).fill(["connection", ""]),
  );
});

Deno.test("relay log: a page that leaves before its connection is up is told of as that", async () => {
  const events: RelayEvent[] = [];
  const { tcp } = testRelay({
    onEvent: (event) => events.push(event),
    limits: { connectMs: 10 },
    connect: () => new Promise(() => {}),
  });
  (await tcp(A, 443)).emit("close");
  assertEquals(
    over(events).map((e) => [e.refused, e.result]),
    [[false, "the page left before it was connected"]],
  );
  await new Promise((r) => setTimeout(r, 20)); // the connect's timer
  assertEquals(over(events).length, 1);
});

Deno.test("relay log: an end that was not in order says so", async () => {
  const results: unknown[] = [];
  const run = async (
    connect: () => Promise<RelayConnection>,
    after = 0,
    limits: Partial<Limits> = {},
  ) => {
    const { tcp } = testRelay({
      onEvent: (e) => e.type === "connection" && results.push(e.result),
      connect,
      limits,
    });
    const open = await tcp(A, 443);
    await tick();
    open.emit("message", new Uint8Array(3).buffer);
    await new Promise((r) => setTimeout(r, after));
    return open;
  };
  await run(() => Promise.reject(new Error("network is unreachable")));
  // A server that takes nothing: it closes, then it only lets time pass.
  let close!: () => void;
  const stuck = (readable: ReadableStream<Uint8Array>) => () =>
    Promise.resolve({
      readable,
      writable: new WritableStream<Uint8Array>({
        write: () => new Promise(() => {}),
      }),
      close: () => {},
    });
  await run(stuck(
    new ReadableStream({ start: (c) => void (close = () => c.close()) }),
  ));
  close();
  await tick();
  await run(stuck(new ReadableStream()), 30, { writeStallMs: 10 });
  assertEquals(results, [
    "could not connect",
    "the server closed before it took everything",
    "write timed out",
  ]);
});

/** Run relay/deno.ts as its operator does, with `env`, until `use` is done. */
async function runRelay(
  env: Record<string, string>,
  use: (url: string) => Promise<void>,
): Promise<{ lines: string[]; errors: string; code: number }> {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-check",
      "--allow-net",
      "--allow-env",
      new URL("../relay/deno.ts", import.meta.url).pathname,
      "0",
    ],
    env: {
      RELAY_SECRET: SECRET,
      RELAY_ORIGINS: ORIGIN,
      RELAY_HUMAN_CHECK: "none",
      RELAY_LOG: "",
      ...env,
    },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const errors = new Response(child.stderr).text();
  let out = "";
  for await (const text of child.stdout.pipeThrough(new TextDecoderStream())) {
    const waiting = !out.includes("\n");
    out += text;
    if (waiting && out.includes("\n")) {
      const url = /http:\/\/[^:]+:\d+/.exec(out)?.[0];
      assert(url !== undefined, out);
      use(url).finally(() => child.kill());
    }
  }
  const { code } = await child.status;
  return { lines: out.trim().split("\n"), errors: await errors, code };
}

/** One refused lookup, one refused connection, and one that is tried. */
async function askAndConnect(url: string) {
  const { token } = await (await fetch(`${url}/token`, {
    headers: { Origin: ORIGIN },
  })).json();
  const of = `token=${encodeURIComponent(token)}`;
  await (await fetch(`${url}/dns?name=localhost&request=look-1&${of}`, {
    headers: { Origin: ORIGIN },
  })).body?.cancel();
  const socket = new WebSocket(
    `${url.replace("http", "ws")}/tcp?host=%C2%9B31m%E2%80%A8&port=1e999&${of}`,
    // Deno's own option, which the DOM's types lack.
    { headers: { Origin: ORIGIN } } as unknown as string[],
  );
  await new Promise((resolve) => socket.addEventListener("close", resolve));
  const tried = new WebSocket(
    `${url.replace("http", "ws")}/tcp?host=10.255.255.254&port=443&${of}`,
    { headers: { Origin: ORIGIN } } as unknown as string[],
  );
  await new Promise((resolve) => tried.addEventListener("open", resolve));
  tried.close();
}

Deno.test("relay log: RELAY_LOG=1 prints a line of JSON for each event", async () => {
  const { lines } = await runRelay({
    RELAY_LOG: "1",
    RELAY_PRIVATE_NETS: "10.255.255.254/32",
  }, askAndConnect);
  // A tab's own text reaches no terminal as a command.
  assert(/^[ -~]*$/.test(lines.join("")), "printable ASCII");
  const [lookup, connection, connecting] = lines.slice(1).map((l) =>
    JSON.parse(l)
  );
  assertEquals(
    [connecting.event, connecting.address],
    ["connecting", "10.255.255.254"],
  );
  assert(Math.abs(Date.parse(lookup.time) - Date.now()) < 60_000);
  assertEquals(
    [lookup.event, lookup.name, lookup.allowed, lookup.request],
    ["lookup", "localhost", false, "look-1"],
  );
  assertEquals(
    [
      connection.event,
      connection.address,
      connection.port,
      connection.refused,
    ],
    ["connection", "\u009b31m\u2028", 0, true],
  );
  assertEquals(connection.token, lookup.token);
  assert(/^[A-Za-z0-9_-]{16}$/.test(lookup.token), "the id, not the token");
});

Deno.test("relay log: without RELAY_LOG nothing is printed, and another value is refused", async () => {
  const { lines } = await runRelay(
    { RELAY_PRIVATE_NETS: "10.255.255.254/32" },
    askAndConnect,
  );
  assertEquals(lines.length, 1);
  const { code, errors } = await runRelay(
    { RELAY_LOG: "yes" },
    () => Promise.resolve(),
  );
  assertEquals(code, 2);
  assert(errors.includes("RELAY_LOG"), errors);
});
