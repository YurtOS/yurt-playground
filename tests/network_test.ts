import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { KernelHostInterface } from "@yurt/kernel-host-interface-js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadPlaygroundKernel, restorePlaygroundKernel } from "../src/boot.ts";
import {
  answerDns,
  DNS_CACHE_NAMES,
  dnsAnswer,
  INBOX_CAP,
  isPublicIpv4,
  isPublicName,
  MAX_CONNECTIONS,
  type NetworkStatus,
  parseDnsQuery,
  RelayClient,
  RelayTcp,
  RESOLV_CONF,
  TabNetwork,
  TOKEN_DEADLINE_MS,
} from "../src/network.ts";
import {
  CONFIGURED_RELAY,
  networkConfig,
  networkOf,
  relaySources,
  TURNSTILE_ORIGIN,
} from "../src/network_config.ts";
import {
  answerTokenRequest,
  forgetRelayToken,
  LOAD_DEADLINE_MS,
  mountNotebookNetwork,
  networkWanted,
  pageSessionStorage,
  settleWithin,
  shareInFlight,
  wireNetworkToggle,
} from "../src/network_toggle.ts";
import { contentSecurityPolicy, cspSources, withRelay } from "../src/csp.ts";

/** A DNS query for `name` of `type`, as musl sends one. */
function query(name: string, type: number, id = 0x1234): Uint8Array {
  const labels = name.split(".").flatMap((label) => [
    label.length,
    ...new TextEncoder().encode(label),
  ]);
  return new Uint8Array([
    id >> 8,
    id & 0xff,
    0x01,
    0x00, // RD
    0,
    1, // one question
    0,
    0,
    0,
    0,
    0,
    0,
    ...labels,
    0,
    type >> 8,
    type & 0xff,
    0,
    1,
  ]);
}

const rcode = (reply: Uint8Array) => reply[3] & 0x0f;
const answers = (reply: Uint8Array) => (reply[6] << 8) | reply[7];

Deno.test("dns: a question is parsed and answered with A records", () => {
  const q = query("PyPI.org", 1);
  const question = parseDnsQuery(q)!;
  assertEquals(question.name, "pypi.org");
  assertEquals(question.type, 1);
  assertEquals(question.id, 0x1234);
  const reply = dnsAnswer(q, question, ["151.101.0.223", "151.101.64.223"]);
  // Same id, QR + RD + RA, one question, two answers.
  assertEquals([...reply.subarray(0, 8)], [
    0x12,
    0x34,
    0x81,
    0x80,
    0,
    1,
    0,
    2,
  ]);
  const first = q.byteLength;
  assertEquals([...reply.subarray(first, first + 16)], [
    0xc0,
    0x0c, // the question's name
    0,
    1, // A
    0,
    1, // IN
    0,
    0,
    0,
    60, // TTL
    0,
    4,
    151,
    101,
    0,
    223,
  ]);
});

Deno.test("dns: what is not a single standard question is dropped", () => {
  assertEquals(parseDnsQuery(new Uint8Array(5)), undefined);
  const response = query("pypi.org", 1);
  response[2] |= 0x80; // a response, not a query
  assertEquals(parseDnsQuery(response), undefined);
  const cut = query("pypi.org", 1).subarray(0, 20);
  assertEquals(parseDnsQuery(cut), undefined);
});

Deno.test("dns: off refuses, and only A questions reach the relay", async () => {
  const asked: string[] = [];
  const resolve = (name: string) => {
    asked.push(name);
    return Promise.resolve(name === "pypi.org" ? ["151.101.0.223"] : []);
  };
  const off = await answerDns(query("pypi.org", 1), false, resolve);
  assertEquals(rcode(off!), 5); // REFUSED
  const a = await answerDns(query("pypi.org", 1), true, resolve);
  assertEquals([rcode(a!), answers(a!)], [0, 1]);
  const aaaa = await answerDns(query("pypi.org", 28), true, resolve);
  assertEquals([rcode(aaaa!), answers(aaaa!)], [0, 0]);
  const mx = await answerDns(query("pypi.org", 15), true, resolve);
  assertEquals(rcode(mx!), 4); // NOTIMP
  const single = await answerDns(query("intranet", 1), true, resolve);
  assertEquals(rcode(single!), 3); // NXDOMAIN, not asked
  const none = await answerDns(query("no.such.example", 1), true, resolve);
  assertEquals(rcode(none!), 3);
  const failing = await answerDns(
    query("pypi.org", 1),
    true,
    () => Promise.reject(new Error("relay down")),
  );
  assertEquals(rcode(failing!), 2); // SERVFAIL
  assertEquals(asked, ["pypi.org", "no.such.example"]);
});

/** A WebSocket a test drives: the relay's side of it. */
class FakeWebSocket {
  static made: FakeWebSocket[] = [];
  binaryType = "blob";
  bufferedAmount = 0;
  sent: (Uint8Array | string)[] = [];
  closed = false;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.made.push(this);
  }
  send(data: Uint8Array | string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  /** The relay says the TCP connection is up. */
  up() {
    this.onmessage?.({ data: "ok" });
  }
  bytes(...data: number[]) {
    this.onmessage?.({ data: new Uint8Array(data).buffer });
  }
  chunk(size: number) {
    this.onmessage?.({ data: new ArrayBuffer(size) });
  }
  end(code = 1000) {
    this.onclose?.({ code, reason: "" });
  }
}

function fakeRelay(ports?: ReadonlySet<number>) {
  FakeWebSocket.made = [];
  const statuses: NetworkStatus[] = [];
  const client = new RelayClient(
    "https://relay.example",
    () => Promise.resolve({ token: "t0", ttl: 3600 }),
    () => Promise.resolve(new Response(null, { status: 500 })),
  );
  const tcp = new RelayTcp(
    client,
    (status) => statuses.push(status),
    (url) => new FakeWebSocket(url) as unknown as WebSocket,
    ports,
  );
  return { tcp, statuses };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const KH_CONNECT_ASYNC = 1 << 30;

Deno.test("relay tcp: off until turned on", () => {
  const { tcp } = fakeRelay();
  assertEquals(tcp.enabled, false);
  assertEquals(tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC), -101);
  assertEquals(FakeWebSocket.made, []);
});

Deno.test("relay tcp: ports other than 80, 443 and 9418 are refused", () => {
  const { tcp } = fakeRelay();
  tcp.setEnabled(true);
  for (const port of [22, 25, 53, 8080]) {
    assertEquals(tcp.connect("151.101.0.223", port, KH_CONNECT_ASYNC), -13);
  }
});

Deno.test("relay tcp: a relay's own ports replace the default three", () => {
  const { tcp } = fakeRelay(new Set([443, 5432]));
  tcp.setEnabled(true);
  assertEquals(tcp.connect("151.101.0.223", 80, KH_CONNECT_ASYNC), -13);
  assert(tcp.connect("10.20.3.4", 5432, KH_CONNECT_ASYNC) > 0);
});

Deno.test("relay tcp: a connect, its handshake, and data both ways", async () => {
  const { tcp, statuses } = fakeRelay();
  tcp.setEnabled(true);
  const handle = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  assert(handle > 0);
  assertEquals(tcp.connectStatus(handle), 0);
  let writable = false;
  tcp.watchReady(handle, "writable", () => writable = true);
  await settle();
  const ws = FakeWebSocket.made[0];
  assertEquals(
    ws.url,
    "wss://relay.example/tcp?host=151.101.0.223&port=443&token=t0",
  );
  assertEquals(tcp.send(handle, new Uint8Array([1])), -11);
  ws.up();
  assert(writable);
  assertEquals(tcp.connectStatus(handle), 1);
  assertEquals(tcp.send(handle, new Uint8Array([1, 2])), 2);
  assertEquals(ws.sent, [new Uint8Array([1, 2])]);

  const buf = new Uint8Array(2);
  assertEquals(tcp.recv(handle, buf, 0), -11);
  let readable = false;
  tcp.watchReady(handle, "readable", () => readable = true);
  ws.bytes(7, 8, 9);
  assert(readable);
  assertEquals(tcp.recv(handle, buf, 2 /* MSG_PEEK */), 2);
  assertEquals(tcp.recv(handle, buf, 0), 2);
  assertEquals([...buf], [7, 8]);
  assertEquals(tcp.recv(handle, buf, 0), 1);
  assertEquals(buf[0], 9);
  // The peer's EOF.
  ws.end();
  assertEquals(tcp.recv(handle, buf, 0), 0);
  assertEquals(statuses.at(-1), { enabled: true, open: 0, missed: false });
});

Deno.test("relay tcp: the relay's refusal is the connect's errno", async () => {
  const { tcp } = fakeRelay();
  tcp.setEnabled(true);
  const handle = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  await settle();
  FakeWebSocket.made[0].end(4013);
  assertEquals(tcp.connectStatus(handle), -13);
  const other = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  await settle();
  FakeWebSocket.made[1].end(1006); // no word from the relay
  assertEquals(tcp.connectStatus(other), -111);
});

Deno.test("relay tcp: cut and off reset every connection", async () => {
  const { tcp } = fakeRelay();
  tcp.setEnabled(true);
  const handle = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  await settle();
  FakeWebSocket.made[0].up();
  assertEquals(tcp.status().open, 1);
  tcp.cutAll();
  assert(FakeWebSocket.made[0].closed);
  assertEquals(tcp.status().open, 0);
  const buf = new Uint8Array(4);
  assertEquals(tcp.recv(handle, buf, 0), -104); // ECONNRESET, once
  assertEquals(tcp.recv(handle, buf, 0), 0);

  const again = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  await settle();
  FakeWebSocket.made[1].up();
  tcp.setEnabled(false);
  assert(FakeWebSocket.made[1].closed);
  assertEquals(tcp.recv(again, buf, 0), -104);
});

Deno.test("relay tcp: at most MAX_CONNECTIONS open", () => {
  const { tcp } = fakeRelay();
  tcp.setEnabled(true);
  for (let i = 0; i < MAX_CONNECTIONS; i++) {
    assert(tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC) > 0);
  }
  assertEquals(tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC), -11);
});

Deno.test("relay client: a token is reused for a quarter of its life, by the page's own clock", async () => {
  // The page's clock is far off the relay's: only the fetch time (here)
  // and the relay's ttl count.
  let now = 9_000_000_000;
  let issued = 0;
  const client = new RelayClient(
    "https://relay.example",
    () => {
      issued++;
      return Promise.resolve({ token: `t${issued}`, ttl: 600 });
    },
    () => Promise.resolve(Response.json({ addresses: ["151.101.0.223"] })),
    () => now,
  );
  assertEquals(await client.token(), "t1");
  assertEquals(await client.token(), "t1");
  now += 140_000; // three quarters of its life still ahead
  assertEquals(await client.token(), "t1");
  now += 20_000; // less than that: this use has another fetched behind it
  assertEquals(await client.token(), "t1");
  await settle();
  assertEquals(issued, 2);
  assertEquals(await client.token(), "t2");
  assertEquals(await client.resolve("pypi.org"), ["151.101.0.223"]);
});

Deno.test("relay client: the first connect after a few idle minutes does not wait for the human check", async () => {
  let now = 0;
  const checks: PromiseWithResolvers<{ token: string; ttl: number }>[] = [];
  const client = new RelayClient(
    "https://relay.example",
    () => {
      checks.push(Promise.withResolvers());
      return checks.at(-1)!.promise;
    },
    undefined,
    () => now,
    20,
  );
  const first = client.token();
  checks[0].resolve({ token: "t1", ttl: 1200 });
  assertEquals(await first, "t1");

  // Half its life ahead: used at once, with one check under way behind it.
  now = 599_000;
  assertEquals(await client.token(), "t1");
  assertEquals(await client.token(), "t1");
  assertEquals(checks.length, 2);

  // A check that fails leaves the token in hand, and the next use asks again.
  checks[1].reject(new Error("no answer"));
  await settle();
  assertEquals(await client.token(), "t1");
  assertEquals(checks.length, 3);

  // Less than half: a connect waits for the new token, and gets no other.
  now = 600_000;
  await assertRejects(() => client.token(), Error, "no relay token in time");
  const waiting = client.token();
  checks[2].resolve({ token: "t2", ttl: 1200 });
  assertEquals(await waiting, "t2");
  assertEquals(checks.length, 3);
});

Deno.test("network config: the deployed relay, and Turnstile, are admitted", () => {
  assertEquals(CONFIGURED_RELAY, "https://yurt-relay.ofersa.workers.dev");
  const policy = contentSecurityPolicy();
  assert(
    cspSources(policy, "connect-src").includes(
      "wss://yurt-relay.ofersa.workers.dev",
    ),
  );
  assertEquals(cspSources(policy, "frame-src"), [TURNSTILE_ORIGIN]);
  // The JupyterLite pages too (#384), though without the models.
  const lite = contentSecurityPolicy({ sameOriginOnly: true });
  assert(
    cspSources(lite, "connect-src").includes(
      "wss://yurt-relay.ofersa.workers.dev",
    ),
  );
  assertEquals(cspSources(lite, "frame-src"), [TURNSTILE_ORIGIN]);
  assert(!cspSources(lite, "connect-src").includes("https://openrouter.ai"));
});

Deno.test("network config: with no relay, no toggle and no policy", () => {
  // A build whose config names no relay changes nothing.
  const policy = contentSecurityPolicy({ networkRelay: null });
  assert(!/wss?:/.test(cspSources(policy, "connect-src").join(" ")));
  assert(!cspSources(policy, "script-src").includes(TURNSTILE_ORIGIN));
  assertEquals(cspSources(policy, "frame-src"), ["'none'"]);
  assertEquals(networkOf({ relay: null, turnstileSiteKey: null }), undefined);
  assertEquals(networkOf({}), undefined);
  assertEquals(
    networkOf({
      relay: "https://relay.example/path",
      turnstileSiteKey: "0xKEY",
    }),
    {
      relay: "https://relay.example",
      siteKey: "0xKEY",
      ports: [80, 443, 9418],
    },
  );
  // A relay without its Turnstile site key is a broken build, not a quiet
  // one.
  assertThrows(() =>
    networkOf({ relay: "https://relay.example", turnstileSiteKey: null })
  );
});

Deno.test("network config: a relay with no human check has no site key and no Turnstile in the policy", () => {
  const network = networkOf({
    relay: "https://relay.corp.example",
    turnstileSiteKey: null,
    humanCheck: "none",
    ports: [443, 5432],
  });
  assertEquals(network, {
    relay: "https://relay.corp.example",
    ports: [443, 5432],
  });
  // Both a key and "none", or a check that is not "none": a broken build.
  assertThrows(() =>
    networkOf({
      relay: "https://relay.example",
      turnstileSiteKey: "0xKEY",
      humanCheck: "none",
    })
  );
  assertThrows(() =>
    networkOf({
      relay: "https://relay.example",
      turnstileSiteKey: null,
      humanCheck: "off",
    })
  );
  for (const ports of [[], [0], [65536], [1.5], ["80"], "80"]) {
    assertThrows(
      () =>
        networkOf({
          relay: "https://relay.example",
          turnstileSiteKey: "0xKEY",
          ports,
        }),
      Error,
      "ports",
    );
  }
  // As the build computes it: from the configured network alone.
  const policy = contentSecurityPolicy({ configured: network });
  assertEquals(
    contentSecurityPolicy({
      configured: networkOf({
        relay: "https://relay.corp.example",
        turnstileSiteKey: "0xKEY",
      }),
    }).includes(TURNSTILE_ORIGIN),
    true,
  );
  assert(
    cspSources(policy, "connect-src").includes("wss://relay.corp.example"),
  );
  assert(!policy.includes(TURNSTILE_ORIGIN));
  assertEquals(cspSources(policy, "frame-src"), ["'none'"]);
});

Deno.test("network config: the environment names another relay, or none", () => {
  const env = (vars: Record<string, string>) => (name: string) => vars[name];
  // Unset: the built-in relay and its key.
  assertEquals(
    networkOf(networkConfig(env({})))?.relay,
    "https://yurt-relay.ofersa.workers.dev",
  );
  // The built-in key is not another relay's: one without its own key or
  // "none" is refused.
  assertEquals(networkConfig(env({ PLAYGROUND_NETWORK_RELAY: "" })), {
    relay: null,
    turnstileSiteKey: null,
  });
  assertThrows(() =>
    networkOf(
      networkConfig(env({ PLAYGROUND_NETWORK_RELAY: "https://r.example" })),
    )
  );
  assertEquals(
    networkOf(networkConfig(env({
      PLAYGROUND_NETWORK_RELAY: "https://r.example",
      PLAYGROUND_TURNSTILE_SITE_KEY: "0xMINE",
    }))),
    { relay: "https://r.example", siteKey: "0xMINE", ports: [80, 443, 9418] },
  );
  assertEquals(
    networkOf(networkConfig(env({
      PLAYGROUND_NETWORK_RELAY: "http://relay.corp:8788",
      PLAYGROUND_NETWORK_HUMAN_CHECK: "none",
      PLAYGROUND_NETWORK_PORTS: "443, 5432",
    }))),
    { relay: "http://relay.corp:8788", ports: [443, 5432] },
  );
  for (const ports of ["https", "0x50", "8e1", "80.0", "080", "80,"]) {
    assertThrows(
      () =>
        networkOf(networkConfig(env({
          PLAYGROUND_NETWORK_RELAY: "https://r.example",
          PLAYGROUND_NETWORK_HUMAN_CHECK: "none",
          PLAYGROUND_NETWORK_PORTS: ports,
        }))),
      Error,
      "ports",
      ports,
    );
  }
  // A companion without its relay is a mistake, not Yurt's relay.
  const alone: Record<string, string>[] = [
    { PLAYGROUND_NETWORK_HUMAN_CHECK: "none" },
    { PLAYGROUND_NETWORK_PORTS: "22" },
    { PLAYGROUND_TURNSTILE_SITE_KEY: "0xMINE" },
    { PLAYGROUND_NETWORK_RELAY: "", PLAYGROUND_NETWORK_PORTS: "22" },
  ];
  for (const vars of alone) {
    assertThrows(
      () => networkConfig(env(vars)),
      Error,
      "without PLAYGROUND_NETWORK_RELAY",
    );
  }
  // A blank key is no key.
  assertThrows(() =>
    networkOf(networkConfig(env({
      PLAYGROUND_NETWORK_RELAY: "https://r.example",
      PLAYGROUND_TURNSTILE_SITE_KEY: " ",
    })))
  );
});

Deno.test("network config: private networks the kernel's egress check admits (#6949)", () => {
  const env = (vars: Record<string, string>) => (name: string) => vars[name];
  const relay = {
    PLAYGROUND_NETWORK_RELAY: "http://relay.corp:8788",
    PLAYGROUND_NETWORK_HUMAN_CHECK: "none",
  };
  // Unset or empty: no field at all, so config/network.json is main's.
  for (
    const vars of [relay, { ...relay, PLAYGROUND_NETWORK_PRIVATE_NETS: "" }]
  ) {
    assertEquals(networkConfig(env(vars)), {
      relay: "http://relay.corp:8788",
      turnstileSiteKey: null,
      humanCheck: "none",
    });
    assertEquals(networkOf(networkConfig(env(vars)))?.privateNets, undefined);
  }
  // Comma- or space-separated, as the relay's RELAY_PRIVATE_NETS.
  const config = networkConfig(env({
    ...relay,
    PLAYGROUND_NETWORK_PRIVATE_NETS:
      " 10.20.0.0/16, 192.168.1.0/24 172.16.0.0/12,,0.0.0.0/0 ",
  }));
  const nets = ["10.20.0.0/16", "192.168.1.0/24", "172.16.0.0/12", "0.0.0.0/0"];
  assertEquals(config.privateNets, nets);
  assertEquals(JSON.parse(JSON.stringify(config)).privateNets, nets);
  assertEquals(networkOf(config), {
    relay: "http://relay.corp:8788",
    ports: [80, 443, 9418],
    privateNets: nets,
  });
  // What the kernel's parseEgressPrivateNets refuses, the build refuses.
  for (
    const bad of [
      "10.20.0.1/16", // host bits
      "10.020.0.0/16", // leading zero
      "10.20.0.0/016",
      "10.20.0.0",
      "10.20.0.0/33",
      "10.20.0.0/-1",
      "10.20.0/16",
      "10.20.0.256/32",
      "0x0a.0.0.0/8",
      "fd00::/8",
      "10.20.0.0/16/1",
      ",",
    ]
  ) {
    assertThrows(
      () =>
        networkOf(networkConfig(env({
          ...relay,
          PLAYGROUND_NETWORK_PRIVATE_NETS: bad,
        }))),
      Error,
      "private",
      bad,
    );
  }
  for (
    const privateNets of [
      [],
      "10.0.0.0/8",
      [10],
      ["10.0.0.1/8"],
      // What the kernel refuses as written, though the relay's own parser
      // would trim or split it.
      [" 10.0.0.0/8"],
      ["10.0.0.0/8 "],
      ["10.0.0.0/8,192.168.0.0/16"],
      [""],
    ]
  ) {
    assertThrows(
      () =>
        networkOf({
          relay: "https://r.example",
          humanCheck: "none",
          privateNets,
        }),
      Error,
      "private",
    );
  }
  // Without its relay it would quietly mean nothing.
  const alone: Record<string, string>[] = [
    { PLAYGROUND_NETWORK_PRIVATE_NETS: "10.20.0.0/16" },
    {
      PLAYGROUND_NETWORK_RELAY: "",
      PLAYGROUND_NETWORK_PRIVATE_NETS: "10.20.0.0/16",
    },
  ];
  for (const vars of alone) {
    assertThrows(
      () => networkConfig(env(vars)),
      Error,
      "without PLAYGROUND_NETWORK_RELAY",
    );
  }
});

Deno.test("network: the kernel's host state carries the private networks beside tcp (#6949)", () => {
  const token = () => Promise.resolve({ token: "t", ttl: 600 });
  const plain = new TabNetwork("https://relay.example", token, () => {});
  assertEquals(plain.hostState(), { tcp: plain.tcp });
  assert(!("egressPrivateNets" in plain.hostState()));
  const nets = ["10.20.0.0/16", "192.168.1.0/24"];
  const listed = new TabNetwork(
    "https://relay.example",
    token,
    () => {},
    undefined,
    nets,
  );
  assertEquals(listed.hostState(), {
    tcp: listed.tcp,
    egressPrivateNets: nets,
  });
});

Deno.test("network: every kernel load and restore gets the private networks beside tcp (#6949)", async () => {
  const nets = ["10.20.0.0/16"];
  const network = new TabNetwork(
    "https://relay.example",
    () => Promise.resolve({ token: "t", ttl: 600 }),
    () => {},
    undefined,
    nets,
  );
  const seen: Record<string, unknown>[] = [];
  const host = KernelHostInterface as unknown as Record<string, unknown>;
  const { load, restore } = host;
  host.load = (_kernel: unknown, state: Record<string, unknown>) => {
    seen.push(state);
    return Promise.resolve({});
  };
  host.restore = (
    _kernel: unknown,
    _image: unknown,
    state: Record<string, unknown>,
  ) => {
    seen.push(state);
    return Promise.resolve({});
  };
  try {
    const kernel = new Uint8Array(0);
    await loadPlaygroundKernel(kernel, undefined, false, network);
    await restorePlaygroundKernel(
      kernel,
      { kernelMemory: new Uint8Array(0) } as unknown as Parameters<
        typeof restorePlaygroundKernel
      >[1],
      undefined,
      undefined,
      false,
      network,
    );
    // A tab without a network: neither field.
    await loadPlaygroundKernel(kernel);
  } finally {
    host.load = load;
    host.restore = restore;
  }
  assertEquals(seen.length, 3);
  for (const state of seen.slice(0, 2)) {
    assertEquals(state.tcp, network.tcp);
    assertEquals(state.egressPrivateNets, nets);
  }
  assert(!("tcp" in seen[2]) && !("egressPrivateNets" in seen[2]));
});

Deno.test("network: both pages send the private networks to the tab's network (#6949)", () => {
  const read = (name: string) =>
    Deno.readTextFileSync(new URL(`../src/${name}`, import.meta.url));
  // The terminal page and the Notebook's ipykernel both start the
  // coordinator, which makes the TabNetwork every load and restore uses.
  for (const page of ["page.ts", "lite_bridge.ts"]) {
    assert(
      /networkPorts: relay\?\.ports,\s*networkPrivateNets: relay\?\.privateNets,/
        .test(read(page)),
      page,
    );
  }
  assert(
    /new TabNetwork\([\s\S]*?msg\.networkPorts,\s*msg\.networkPrivateNets,/
      .test(read("coordinator_worker.ts")),
  );
});

// A kernel built from main (yurtos-kernel#6957) checks the same list; the
// pinned kernel predates it. Run with YURT_KERNEL_MAIN_ROOT=<a main checkout>.
const kernelMainRoot = Deno.env.get("YURT_KERNEL_MAIN_ROOT");
Deno.test({
  name:
    "network config: a kernel from main accepts what the build accepts, and refuses what it refuses (#6949)",
  ignore: kernelMainRoot === undefined,
  fn: async () => {
    const { parseEgressPrivateNets } = await import(
      pathToFileURL(
        resolve(kernelMainRoot!, "packages/kernel-host-interface-js/mod.ts"),
      ).href
    ) as { parseEgressPrivateNets(nets: readonly string[]): unknown[] };
    const build = (text: string) =>
      networkOf(networkConfig((name) =>
        ({
          PLAYGROUND_NETWORK_RELAY: "https://r.example",
          PLAYGROUND_NETWORK_HUMAN_CHECK: "none",
          PLAYGROUND_NETWORK_PRIVATE_NETS: text,
        })[name]
      ))?.privateNets;
    const good = build("10.20.0.0/16 192.168.1.0/24 0.0.0.0/0 127.0.0.0/8")!;
    assertEquals(parseEgressPrivateNets(good).length, 4);
    for (
      const bad of ["10.20.0.1/16", "010.0.0.0/8", "10.0.0.0/08", "10.0.0.0"]
    ) {
      assertThrows(() => build(bad), Error, "private");
      assertThrows(
        () => parseEgressPrivateNets([bad]),
        Error,
        "egressPrivateNets",
      );
    }
    // A config/network.json the build did not write: entries the relay's
    // parser would trim or split are refused by both.
    for (
      const bad of [" 10.0.0.0/8", "10.0.0.0/8 ", "10.0.0.0/8,192.168.0.0/16"]
    ) {
      assertThrows(
        () =>
          networkOf({
            relay: "https://r.example",
            humanCheck: "none",
            privateNets: [bad],
          }),
        Error,
        "private",
      );
      assertThrows(() => parseEgressPrivateNets([bad]), Error);
    }
  },
});

Deno.test("network config: a relay is admitted in connect-src, JupyterLite's too", () => {
  const relay = "https://relay.example";
  assertEquals(relaySources(relay), [relay, "wss://relay.example"]);
  const page = cspSources(
    contentSecurityPolicy({ networkRelay: relay }),
    "connect-src",
  );
  assert(page.includes(relay) && page.includes("wss://relay.example"));
  // Turnstile's script and challenge frame come with a relay.
  const policy = contentSecurityPolicy({ networkRelay: relay });
  assert(cspSources(policy, "script-src").includes(TURNSTILE_ORIGIN));
  assertEquals(cspSources(policy, "frame-src"), [TURNSTILE_ORIGIN]);
  const lite = cspSources(
    contentSecurityPolicy({ networkRelay: relay, sameOriginOnly: true }),
    "connect-src",
  );
  assert(lite.includes(relay) && lite.includes("wss://relay.example"));
  const local = cspSources(
    withRelay(contentSecurityPolicy(), "http://127.0.0.1:9"),
    "connect-src",
  );
  assert(local.includes("ws://127.0.0.1:9"));
  const localPolicy = withRelay(contentSecurityPolicy(), "http://127.0.0.1:9");
  assertEquals(cspSources(localPolicy, "frame-src"), [TURNSTILE_ORIGIN]);
  assert(cspSources(localPolicy, "script-src").includes(TURNSTILE_ORIGIN));
});

Deno.test("network toggle: on again only after the page's own reload", () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  } as unknown as Storage;
  assertEquals(networkWanted(storage, false), false);
  assertEquals(networkWanted(storage, true), false);
  assertEquals(networkWanted(undefined, true), false);
  store.set("yurt-network-on", "1");
  // The page reloaded itself to resume its sandbox: on again.
  assertEquals(networkWanted(storage, true), true);
  // A refresh, or a tab the browser duplicated with this storage: off,
  // and the choice is forgotten.
  assertEquals(networkWanted(storage, false), false);
  assertEquals(store.has("yurt-network-on"), false);
  assertEquals(networkWanted(storage, true), false);
  const throwing = {
    getItem: () => {
      throw new Error("blocked");
    },
  } as unknown as Storage;
  assertEquals(networkWanted(throwing, true), false);
});

Deno.test("relay tcp: each seq is acknowledged once the guest has read past it", async () => {
  const { tcp } = fakeRelay();
  tcp.setEnabled(true);
  const handle = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  await settle();
  const ws = FakeWebSocket.made[0];
  ws.up();
  ws.chunk(10);
  ws.onmessage?.({ data: "seq first" });
  ws.chunk(10);
  ws.onmessage?.({ data: "seq second" });
  const buf = new Uint8Array(6);
  assertEquals(tcp.recv(handle, buf, 2 /* MSG_PEEK */), 6);
  assertEquals(tcp.recv(handle, buf, 0), 6);
  // A peek is no read, and 6 of the 10 bytes before `first` is not all.
  assertEquals(ws.sent, []);
  assertEquals(tcp.recv(handle, new Uint8Array(4), 0), 4);
  assertEquals(ws.sent, ["ack first"]);
  assertEquals(tcp.recv(handle, new Uint8Array(10), 0), 10);
  assertEquals(ws.sent, ["ack first", "ack second"]);
  // A seq for bytes already read is answered at once.
  ws.onmessage?.({ data: "seq third" });
  assertEquals(ws.sent.at(-1), "ack third");
});

Deno.test("relay tcp: a relay that sends past the cap is cut", async () => {
  const { tcp } = fakeRelay();
  tcp.setEnabled(true);
  const handle = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  await settle();
  const ws = FakeWebSocket.made[0];
  ws.up();
  ws.chunk(INBOX_CAP);
  assert(!ws.closed);
  ws.chunk(1);
  assert(ws.closed);
  assertEquals(
    tcp.recv(handle, new Uint8Array(INBOX_CAP), 0),
    INBOX_CAP,
  );
  assertEquals(tcp.recv(handle, new Uint8Array(1), 0), 1);
  assertEquals(tcp.recv(handle, new Uint8Array(1), 0), -104);
});

Deno.test("dns: a name the relay does not allow is no name, and is asked for once", async () => {
  let asked = 0;
  const client = new RelayClient(
    "https://relay.example",
    () => Promise.resolve({ token: "t", ttl: 3600 }),
    () => {
      asked++;
      return Promise.resolve(
        Response.json({ error: "not an allowed name" }, { status: 403 }),
      );
    },
  );
  for (let i = 0; i < 3; i++) {
    assertEquals(await client.resolve("blocked.example"), []);
  }
  assertEquals(asked, 1);
});

Deno.test("dns: another refusal is a fault, not an answer", async () => {
  // A proxy's own 403, and the relay's about the page's origin.
  for (
    const body of ["<h1>Forbidden</h1>", "origin not allowed\n", '{"error":1}']
  ) {
    let asked = 0;
    const client = new RelayClient(
      "https://relay.example",
      () => Promise.resolve({ token: "t", ttl: 3600 }),
      () => {
        asked++;
        return Promise.resolve(new Response(body, { status: 403 }));
      },
    );
    for (let i = 0; i < 2; i++) {
      await assertRejects(
        () => client.resolve("a.example"),
        Error,
        "relay dns: 403",
      );
    }
    assertEquals(asked, 2, "not remembered");
  }
});

Deno.test("relay client: the name cache stays bounded", async () => {
  const client = new RelayClient(
    "https://relay.example",
    () => Promise.resolve({ token: "t", ttl: 3600 }),
    () => Promise.resolve(Response.json({ addresses: ["151.101.0.223"] })),
  );
  for (let i = 0; i < DNS_CACHE_NAMES + 10; i++) {
    await client.resolve(`host${i}.example`);
  }
  assertEquals(client.cachedNames, DNS_CACHE_NAMES);
});

Deno.test("relay client: a token that does not come in time fails the connect", async () => {
  let asked = 0;
  const client = new RelayClient(
    "https://relay.example",
    () => {
      asked++;
      // The page does not answer; the coordinator gives up on it later.
      return new Promise((_, reject) =>
        setTimeout(() => reject(new Error("no answer")), 60)
      );
    },
    () => Promise.resolve(new Response(null, { status: 500 })),
    Date.now,
    20,
  );
  const tcp = new RelayTcp(
    client,
    () => {},
    (url) => new FakeWebSocket(url) as unknown as WebSocket,
  );
  FakeWebSocket.made = [];
  tcp.setEnabled(true);
  const handle = tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  assertEquals(tcp.connectStatus(handle), 0);
  await new Promise((r) => setTimeout(r, 50));
  assertEquals(tcp.connectStatus(handle), -101); // ENETUNREACH
  assertEquals(FakeWebSocket.made, []);
  // Once that request has failed, the next connect asks again.
  await new Promise((r) => setTimeout(r, 30));
  tcp.connect("151.101.0.223", 443, KH_CONNECT_ASYNC);
  await new Promise((r) => setTimeout(r, 100));
  assertEquals(asked, 2);
});

Deno.test("relay client: connects waiting together share one token fetch", async () => {
  let asked = 0;
  let answer: (t: { token: string; ttl: number }) => void = () => {};
  const client = new RelayClient(
    "https://relay.example",
    () => {
      asked++;
      return new Promise((resolve) => answer = resolve);
    },
  );
  const first = client.token();
  const second = client.token();
  answer({ token: "t", ttl: 600 });
  assertEquals([await first, await second, asked], ["t", "t", 1]);
});

Deno.test("relay client: a token that lands after the deadline is kept for the next connect", async () => {
  let asked = 0;
  let answer: (t: { token: string; ttl: number }) => void = () => {};
  const client = new RelayClient(
    "https://relay.example",
    () => {
      asked++;
      return new Promise((resolve) => answer = resolve);
    },
    () => Promise.resolve(new Response(null, { status: 500 })),
    Date.now,
    20,
  );
  await assertRejects(() => client.token(), Error, "in time");
  // A second connect during the same check waits for it, too.
  const waiting = client.token();
  answer({ token: "late", ttl: 600 });
  assertEquals(await waiting, "late");
  assertEquals(await client.token(), "late");
  assertEquals(asked, 1);
});

Deno.test("page: a token request waits at most its deadline, and cleans up either way", async () => {
  let cleaned = 0;
  const hanging = settleWithin<string>(() => () => cleaned++, 20);
  await assertRejects(() => hanging, Error, "no answer");
  assertEquals(cleaned, 1);
  const answered = await settleWithin<string>((resolve) => {
    queueMicrotask(() => resolve("ok"));
    return () => cleaned++;
  }, 1000);
  assertEquals([answered, cleaned], ["ok", 2]);
});

Deno.test("page: a check in flight is shared, and the next one starts fresh", async () => {
  let started = 0;
  let finish: (v: number) => void = () => {};
  const once = shareInFlight(() => {
    started++;
    return new Promise<number>((resolve) => finish = resolve);
  });
  const a = once();
  const b = once();
  finish(7);
  assertEquals([await a, await b, started], [7, 7, 1]);
  const c = once();
  finish(8);
  assertEquals([await c, started], [8, 2]);
});

Deno.test("dns: a resolver's resends share one relay question", async () => {
  let asked = 0;
  let answer: (r: Response) => void = () => {};
  const client = new RelayClient(
    "https://relay.example",
    () => Promise.resolve({ token: "t", ttl: 600 }),
    () => {
      asked++;
      return new Promise((resolve) => answer = resolve);
    },
  );
  const first = client.resolve("pypi.org");
  const resend = client.resolve("PyPI.org");
  await new Promise((r) => setTimeout(r, 0));
  answer(Response.json({ addresses: ["151.101.0.223"] }));
  assertEquals([await first, await resend, asked], [
    ["151.101.0.223"],
    ["151.101.0.223"],
    1,
  ]);
});

Deno.test("dns: musl waits long enough for the first token", () => {
  // musl waits `timeout` seconds in all (its default 5 s was shorter than
  // a first Turnstile check, #383); it must cover the token deadline.
  const timeout = Number(/options timeout:(\d+)/.exec(RESOLV_CONF)?.[1]);
  assert(timeout * 1000 >= TOKEN_DEADLINE_MS, RESOLV_CONF);
  assert(RESOLV_CONF.startsWith("nameserver 127.0.0.1\n"));
});

Deno.test("network: turning it on starts the first token's check at once", async () => {
  let asked = 0;
  const askedByStatus: number[] = [];
  const network = new TabNetwork(
    "https://relay.example",
    () => {
      asked++;
      return Promise.resolve({ token: "t", ttl: 600 });
    },
    () => askedByStatus.push(asked),
  );
  network.setEnabled(true);
  // Before the status: the page then says "connecting", not "on".
  assertEquals(askedByStatus, [1]);
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(asked, 1);
  // A connect after it takes that token.
  assertEquals(await network.relay.token(), "t");
  assertEquals(asked, 1);
  network.setEnabled(false);
});

Deno.test("page: a token request without a relay is answered with why", async () => {
  const posted: unknown[] = [];
  answerTokenRequest(
    { postMessage: (m) => posted.push(m) },
    Promise.resolve(undefined),
    () => {
      throw new Error("no widget without a relay");
    },
    7,
  );
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(posted, [{
    type: "network-token-reply",
    req: 7,
    error: "Error: no relay",
  }]);
});

Deno.test("site data blocked: sessionStorage that throws on read is no storage", () => {
  const own = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() {
      throw new DOMException(
        "Access is denied for this document.",
        "SecurityError",
      );
    },
  });
  try {
    assertEquals(pageSessionStorage(), null);
    assertEquals(networkWanted(pageSessionStorage() ?? undefined, true), false);
  } finally {
    if (own) Object.defineProperty(globalThis, "sessionStorage", own);
    else delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
  }
});

Deno.test("network: the page's private-network check agrees with the relay's", async () => {
  const { isIpv4Net } = await import("../src/network_config.ts");
  const { inNets } = await import("../relay/policy.ts");
  const relayAccepts = (net: string) => {
    try {
      inNets(net);
      return true;
    } catch {
      return false;
    }
  };
  for (
    const net of [
      "10.20.0.0/16",
      "192.168.7.0/24",
      "0.0.0.0/0",
      "128.0.0.0/1",
      "10.20.0.5/32",
      "10.20.0.1/16",
      "010.0.0.0/8",
      "10.0.0.0/08",
      "10.0.0.0/33",
      "256.0.0.0/8",
      "10.0.0/8",
      "10.0.0.0",
      "",
    ]
  ) {
    if (isIpv4Net(net) !== relayAccepts(net)) {
      throw new Error(`page and relay disagree on ${JSON.stringify(net)}`);
    }
  }
});

Deno.test("the network is offered only for what it would reach", () => {
  for (const name of ["pypi.org", "a.example", "pypi.org."]) {
    assertEquals(isPublicName(name), true, name);
  }
  for (
    const name of [
      "intranet",
      "printer.local",
      "1.0.0.10.in-addr.arpa",
      "x.lan",
    ]
  ) {
    assertEquals(isPublicName(name), false, name);
  }
  assertEquals(isPublicIpv4("151.101.0.223"), true);
  for (
    const host of ["10.0.0.1", "127.0.0.1", "172.20.1.1", "192.168.1.1", "::1"]
  ) {
    assertEquals(isPublicIpv4(host), false, host);
  }
});

/** The network's controls over plain objects, and what they sent. */
function fakeNetworkControls() {
  const element = () => ({
    hidden: true,
    textContent: "",
    onclick: null as (() => void) | null,
    setAttribute() {},
    ownerDocument: { activeElement: null },
  });
  const parts = {
    toggle: element(),
    open: element(),
    cut: element(),
    note: element(),
    failure: { line: element(), text: element(), retry: element() },
  };
  const sent: unknown[] = [];
  const controls = wireNetworkToggle(
    parts as unknown as Parameters<typeof wireNetworkToggle>[0],
    false,
    (message) => sent.push(message),
    null,
  );
  return { ...parts, controls, sent };
}

Deno.test("network: a failed connect is not shown as on, and Try again asks again", () => {
  const { toggle, failure, controls, sent } = fakeNetworkControls();
  toggle.onclick!();
  assertEquals(failure.line.hidden, true);
  controls.answered(new Error("relay token: 503"));
  // The coordinator's own status, on, does not hide it.
  controls.show({ enabled: true, open: 0, missed: false });
  assertEquals(toggle.textContent, "Network: not connected");
  assertEquals(failure.line.hidden, false);
  assert(/^Could not connect/.test(failure.text.textContent));
  sent.length = 0;
  failure.retry.onclick!();
  assertEquals(sent, [{ type: "network", on: true }]);
  // Still not on until the answer comes.
  assertEquals(toggle.textContent, "Network: not connected");
  controls.answered();
  assertEquals(failure.line.hidden, true);
  assert(/^Network: on/.test(toggle.textContent), toggle.textContent);
});

Deno.test("network: turned off, a failure goes, and a late one is not shown", () => {
  const { toggle, failure, controls } = fakeNetworkControls();
  toggle.onclick!();
  controls.answered(new Error("no"));
  toggle.onclick!();
  assertEquals([toggle.textContent, failure.line.hidden], [
    "Network: off",
    true,
  ]);
  controls.answered(new Error("late"));
  assertEquals([toggle.textContent, failure.line.hidden], [
    "Network: off",
    true,
  ]);
});

Deno.test("network: the first check is connecting, not on", () => {
  const { toggle, controls } = fakeNetworkControls();
  const status = { enabled: true, open: 0, missed: false };
  // The coordinator asks for the token, then posts its status.
  toggle.onclick!();
  assertEquals(toggle.textContent, "Network: connecting");
  controls.asked();
  controls.show(status);
  assertEquals(toggle.textContent, "Network: connecting");
  controls.answered();
  assert(/^Network: on/.test(toggle.textContent), toggle.textContent);
  // A later token, for a network that is on, changes nothing.
  controls.asked();
  controls.show({ ...status, open: 1 });
  assert(/^Network: on/.test(toggle.textContent), toggle.textContent);
  controls.answered();
  // Off and on with a token in hand: the coordinator asks for none.
  toggle.onclick!();
  assertEquals(toggle.textContent, "Network: off");
  toggle.onclick!();
  controls.show(status);
  assert(/^Network: on/.test(toggle.textContent), toggle.textContent);
});

/** `run` with every `LOAD_DEADLINE_MS` timer held; `expire` fires them. */
async function withLoadDeadline(
  run: (expire: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const held = new Map<number, () => void>();
  let next = -1;
  const tick = () => new Promise<void>((r) => set(r, 0));
  Object.assign(globalThis, {
    setTimeout: (fn: () => void, ms?: number) => {
      if (ms !== LOAD_DEADLINE_MS) return set(fn, ms);
      held.set(next, fn);
      return next--;
    },
    clearTimeout: (id: number) => held.delete(id) || clear(id),
  });
  try {
    await run(async () => {
      await tick();
      const due = [...held.values()];
      held.clear();
      assertEquals(due.length, 1, "one wait has the time limit");
      due[0]();
      await tick();
    });
    assertEquals(held.size, 0, "a wait that ended leaves no timer");
  } finally {
    Object.assign(globalThis, { setTimeout: set, clearTimeout: clear });
  }
}

/** A page's token requests, their outcomes shown by fake controls. */
function fakeTokenPage(siteKey?: string) {
  const page = fakeNetworkControls();
  const posted: { token?: string; error?: string }[] = [];
  const ask = () => {
    page.controls.asked();
    return new Promise<void>((resolve) =>
      answerTokenRequest(
        { postMessage: (m) => posted.push(m as { error?: string }) },
        Promise.resolve({
          relay: "https://relay.example",
          siteKey,
          ports: [443],
        }),
        () => ({ append() {} }) as unknown as HTMLElement,
        posted.length,
        (error) => {
          page.controls.answered(error);
          resolve();
        },
      )
    );
  };
  return { ...page, posted, ask };
}

Deno.test("page: a relay that never answers /token is one not answering, and Try again asks anew", async () => {
  const { fetch } = globalThis;
  const answers: ((r: Response) => void)[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  globalThis.fetch = (_, init) => {
    signals.push((init as { signal?: AbortSignal } | undefined)?.signal);
    return new Promise((resolve) => answers.push(resolve));
  };
  forgetRelayToken();
  try {
    await withLoadDeadline(async (expire) => {
      const { toggle, failure, posted, ask } = fakeTokenPage();
      toggle.onclick!();
      const first = ask();
      await expire();
      await first;
      assert(/not answering/.test(failure.text.textContent));
      assertEquals(toggle.textContent, "Network: not connected");
      assertEquals(signals[0]?.aborted, true);
      // The late answer changes nothing, here or in the sandbox.
      answers[0](Response.json({ token: "late", ttl: 600 }));
      await new Promise((r) => setTimeout(r, 0));
      assertEquals(toggle.textContent, "Network: not connected");
      assertEquals(posted.length, 1);
      const second = ask();
      await new Promise((r) => setTimeout(r, 0));
      answers[1](Response.json({ token: "new", ttl: 600 }));
      await second;
      assertEquals(posted[1].token, "new");
      assert(/^Network: on/.test(toggle.textContent), toggle.textContent);
    });
  } finally {
    globalThis.fetch = fetch;
    forgetRelayToken();
  }
});

Deno.test("notebook pages: a failed connect shows its line, with Try again", () => {
  type Fake = {
    children: unknown[];
    dataset: Record<string, string>;
    hidden: boolean;
    textContent: string;
    onclick?: () => void;
  };
  const doc = { activeElement: null, createElement, body: createElement() };
  function createElement() {
    const children: unknown[] = [];
    return {
      children,
      dataset: {} as Record<string, string>,
      style: {},
      hidden: false,
      textContent: "",
      setAttribute() {},
      append: (...added: unknown[]) => void children.push(...added),
      get ownerDocument() {
        return doc;
      },
    };
  }
  const parts = mountNotebookNetwork(doc as unknown as Document);
  const sent: unknown[] = [];
  const controls = wireNetworkToggle(parts, false, (m) => sent.push(m), null);
  const panel = doc.body.children[0] as Fake;
  const line = (panel.children as Fake[]).find((child) =>
    child.dataset.testid === "network-failure"
  )!;
  const [text, , retry] = line.children as [Fake, string, Fake];
  assertEquals(line.hidden, true);
  parts.toggle.click = () => (parts.toggle as unknown as Fake).onclick!();
  parts.toggle.click();
  controls.answered(new Error("relay token: 503"));
  assertEquals([line.hidden, parts.toggle.textContent], [
    false,
    "Network: not connected",
  ]);
  assert(/^Could not connect/.test(text.textContent), text.textContent);
  assertEquals([retry.dataset.testid, retry.textContent], [
    "network-retry",
    "Try again",
  ]);
  sent.length = 0;
  retry.onclick!();
  assertEquals(sent, [{ type: "network", on: true }]);
  controls.answered();
  assertEquals(line.hidden, true);
});

Deno.test("page: a human check that fails is told to the page as one", async () => {
  const saved = globalThis.document;
  // A page whose Turnstile script does not load.
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ remove() {} }),
    head: { append: (script: { onerror(): void }) => script.onerror() },
  };
  forgetRelayToken();
  try {
    const { toggle, failure, controls } = fakeNetworkControls();
    toggle.onclick!();
    const posted: { error?: string }[] = [];
    await new Promise<void>((resolve) =>
      answerTokenRequest(
        { postMessage: (m) => posted.push(m as { error?: string }) },
        Promise.resolve({
          relay: "https://relay.example",
          siteKey: "key",
          ports: [443],
        }),
        () => ({}) as HTMLElement,
        8,
        (error) => {
          controls.answered(error);
          resolve();
        },
      )
    );
    assert(/Turnstile did not load/.test(posted[0].error ?? ""));
    assert(/you are a person/.test(failure.text.textContent));
  } finally {
    (globalThis as { document?: unknown }).document = saved;
    forgetRelayToken();
  }
});

// After the one above: the script it loads stays loaded.
Deno.test("page: a human check that never loads fails; a person's time does not count", async () => {
  const saved = globalThis.document;
  const { fetch } = globalThis;
  type Script = { onload(): void; removed?: boolean; remove(): void };
  const scripts: Script[] = [];
  (globalThis as { document?: unknown }).document = {
    createElement: () =>
      ({
        remove() {
          this.removed = true;
        },
      }) as { removed?: boolean; remove(): void },
    head: { append: (script: Script) => scripts.push(script) },
  };
  let tick: (answer: string) => void = () => {};
  (globalThis as { turnstile?: unknown }).turnstile = {
    render: (_: unknown, o: { callback: typeof tick }) => {
      tick = o.callback;
      return "w";
    },
    remove() {},
  };
  globalThis.fetch = () =>
    Promise.resolve(Response.json({ token: "t", ttl: 600 }));
  forgetRelayToken();
  try {
    await withLoadDeadline(async (expire) => {
      const { toggle, failure, posted, ask } = fakeTokenPage("key");
      toggle.onclick!();
      const first = ask();
      await expire();
      await first;
      assert(/you are a person/.test(failure.text.textContent));
      assertEquals(scripts[0].removed, true);
      scripts[0].onload();
      await new Promise((r) => setTimeout(r, 0));
      assertEquals(toggle.textContent, "Network: not connected");
      const second = ask();
      await new Promise((r) => setTimeout(r, 0));
      assertEquals(scripts.length, 2, "Try again loads it again");
      scripts[1].onload();
      await new Promise((r) => setTimeout(r, 0));
      // The person is asked now, and no load's time limit is running.
      await assertRejects(expire, Error, "one wait has the time limit");
      tick("yes");
      await second;
      assertEquals(posted[1].token, "t");
      assertEquals(scripts[1].removed, undefined);
      assert(/^Network: on/.test(toggle.textContent), toggle.textContent);
    });
  } finally {
    globalThis.fetch = fetch;
    (globalThis as { document?: unknown }).document = saved;
    delete (globalThis as { turnstile?: unknown }).turnstile;
    forgetRelayToken();
  }
});
