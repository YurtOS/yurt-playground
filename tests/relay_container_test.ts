// The relay's container path (relay/container.ts), against the program the
// container runs (relay/egress.cjs), under node as there.
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  CLOUDFLARE_NETS,
  connectThrough,
  connectVia,
  type Dial,
  type EgressConfig,
  untilListening,
} from "../relay/container.ts";
import { inNets } from "../relay/policy.ts";
import {
  createRelay,
  type RelayConnection,
  RelayFull,
} from "../relay/relay.ts";

const LOCAL = "127.0.0.1";
const bytes = (text: string) => new TextEncoder().encode(text);

function freePort(): number {
  const listener = Deno.listen({ hostname: LOCAL, port: 0 });
  listener.close();
  return listener.addr.port;
}

/** Run egress.cjs until `use` is done. */
async function withEgress(
  config: Partial<EgressConfig>,
  use: (dial: Dial, kill: () => void) => Promise<void>,
) {
  const listen = freePort();
  const child = new Deno.Command("node", {
    args: [
      "-e",
      await Deno.readTextFile(new URL("../relay/egress.cjs", import.meta.url)),
    ],
    env: {
      EGRESS: JSON.stringify(
        { listen, nets: ["127.0.0.0/8"], ports: [], max: 128, ...config },
      ),
    },
    stdout: "null",
    stderr: "inherit",
  }).spawn();
  const dial: Dial = () =>
    Deno.connect({ hostname: LOCAL, port: listen }).then(once);
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };
  try {
    await untilListening(dial, 20_000);
    await use(dial, kill);
  } finally {
    kill();
    await child.status;
  }
}

/** `conn`, closed at most once: the program may have ended it already. */
function once(conn: Deno.TcpConn): RelayConnection {
  return {
    readable: conn.readable,
    writable: conn.writable,
    close: () => {
      try {
        conn.close();
      } catch {
        // Already closed.
      }
    },
  };
}

/** A server on a port of its own; `serve` gets every connection. */
async function withServer(
  serve: (conn: Deno.TcpConn) => Promise<void> | void,
  use: (port: number) => Promise<void>,
) {
  const listener = Deno.listen({ hostname: LOCAL, port: 0 });
  const serving = (async () => {
    for await (const conn of listener) {
      Promise.resolve(serve(conn)).catch(() => {});
    }
  })();
  try {
    await use(listener.addr.port);
  } finally {
    listener.close();
    await serving;
  }
}

const echo = (conn: Deno.TcpConn) => conn.readable.pipeTo(conn.writable);

async function write(connection: RelayConnection, data: Uint8Array) {
  const writer = connection.writable.getWriter();
  await writer.write(data as Uint8Array<ArrayBuffer>);
  writer.releaseLock();
}

/** Read `n` bytes, or to the end. */
async function read(connection: RelayConnection, n = Infinity) {
  const reader = connection.readable.getReader();
  const got: number[] = [];
  while (got.length < n) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const byte of value) got.push(byte);
  }
  reader.releaseLock();
  return new Uint8Array(got);
}

const TEST = { sanitizeOps: false, sanitizeResources: false };

Deno.test("relay container: only Cloudflare's addresses go through it, and nothing falls back", async () => {
  const went: string[] = [];
  const connect = connectVia(
    (ip) => {
      went.push(`direct ${ip}`);
      return Promise.reject(new Error("direct"));
    },
    [() => {
      went.push("container");
      return Promise.reject(new Error("container"));
    }],
  );
  await assertRejects(() => connect("104.16.7.34", 443), Error, "container");
  await assertRejects(() => connect("151.101.0.223", 443), Error, "direct");
  assertEquals(went, ["container", "direct 151.101.0.223"]);
});

Deno.test("relay container: the list holds the edges of Cloudflare's networks", () => {
  const listed = inNets(CLOUDFLARE_NETS.join(","));
  for (const ip of ["104.16.0.0", "104.27.255.255", "172.71.255.255"]) {
    assert(listed(ip), ip);
  }
  for (
    const ip of ["104.15.255.255", "104.28.0.0", "172.72.0.0", "2606:4700::1"]
  ) {
    assert(!listed(ip), ip);
  }
});

Deno.test("relay container: bytes go both ways, whole", TEST, async () => {
  await withServer(
    echo,
    (port) =>
      withEgress({ ports: [port] }, async (dial) => {
        const connection = await connectThrough([dial], LOCAL, port);
        const sent = new Uint8Array(300_000).map((_, i) => i % 251);
        const reading = read(connection, sent.length);
        await write(connection, sent);
        assertEquals(await reading, sent);
        connection.close();
      }),
  );
});

Deno.test(
  "relay container: the server's end is an end, after all it sent",
  TEST,
  async () => {
    await withServer(async (conn) => {
      await conn.write(bytes("all of it"));
      conn.close();
    }, (port) =>
      withEgress({ ports: [port] }, async (dial) => {
        const connection = await connectThrough([dial], LOCAL, port);
        assertEquals(await read(connection), bytes("all of it"));
        connection.close();
      }));
  },
);

Deno.test(
  "relay container: a program that dies is a reset, not an end",
  TEST,
  async () => {
    await withServer(
      echo,
      (port) =>
        withEgress({ ports: [port] }, async (dial, kill) => {
          const connection = await connectThrough([dial], LOCAL, port);
          await write(connection, bytes("half"));
          assertEquals(await read(connection, 4), bytes("half"));
          kill();
          await assertRejects(() => read(connection));
          connection.close();
        }),
    );
  },
);

Deno.test(
  "relay container: it checks the address and the port itself, and takes no name",
  TEST,
  async () => {
    let reached = 0;
    await withServer((conn) => {
      reached++;
      conn.close();
    }, async (port) => {
      await withEgress(
        { ports: [port], nets: ["127.0.0.2/32"] },
        async (dial) => {
          await assertRejects(
            () => connectThrough([dial], LOCAL, port),
            Error,
            "refused",
          );
        },
      );
      await withEgress({ ports: [port + 1] }, async (dial) => {
        await assertRejects(
          () => connectThrough([dial], LOCAL, port),
          Error,
          "refused",
        );
      });
      await withEgress({ ports: [port] }, async (dial) => {
        for (const host of ["localhost", "::1", "127.1", "0177.0.0.1", ""]) {
          await assertRejects(
            () => connectThrough([dial], host, port),
            Error,
            "refused",
          );
        }
      });
    });
    assertEquals(reached, 0);
  },
);

Deno.test(
  "relay container: a port nobody listens on is refused",
  TEST,
  async () => {
    const port = freePort();
    await withEgress({ ports: [port] }, async (dial) => {
      await assertRejects(
        () => connectThrough([dial], LOCAL, port),
        Error,
        "refused",
      );
    });
  },
);

Deno.test(
  "relay container: past the most connections the next container is used, then none",
  TEST,
  async () => {
    await withServer(
      echo,
      (port) =>
        withEgress(
          { ports: [port], max: 1 },
          (first) =>
            withEgress({ ports: [port], max: 1 }, async (second) => {
              const both = [first, second];
              const one = await connectThrough(both, LOCAL, port);
              await assertRejects(
                () => connectThrough([first], LOCAL, port),
                RelayFull,
              );
              const two = await connectThrough(both, LOCAL, port);
              await assertRejects(
                () => connectThrough(both, LOCAL, port),
                RelayFull,
              );
              // An end frees its place.
              one.close();
              const again = await retry(() =>
                connectThrough([first], LOCAL, port)
              );
              await write(again, bytes("room"));
              assertEquals(await read(again, 4), bytes("room"));
              again.close();
              two.close();
            }),
        ),
    );
  },
);

/** `connect` until a place is free, for five seconds. */
async function retry(connect: () => Promise<RelayConnection>) {
  for (let i = 0;; i++) {
    try {
      return await connect();
    } catch (error) {
      if (i === 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

Deno.test(
  "relay container: a page that leaves ends the server's connection, after its bytes",
  TEST,
  async () => {
    const got = Promise.withResolvers<string>();
    await withServer(async (conn) => {
      got.resolve(await new Response(conn.readable).text());
    }, (port) =>
      withEgress({ ports: [port] }, async (dial) => {
        const connection = await connectThrough([dial], LOCAL, port);
        await write(connection, bytes("last words"));
        connection.close();
        assertEquals(await got.promise, "last words");
      }));
  },
);

Deno.test(
  "relay container: a reader that waits holds the server back",
  TEST,
  async () => {
    let taken = 0;
    await withServer(async (conn) => {
      const chunk = new Uint8Array(1 << 20);
      for (let i = 0; i < 64; i++) taken += await conn.write(chunk);
      conn.close();
    }, (port) =>
      withEgress({ ports: [port] }, async (dial) => {
        const connection = await connectThrough([dial], LOCAL, port);
        let before = -1;
        while (taken !== before) {
          before = taken;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        // What the sockets' own buffers hold, far from the 64 MiB on offer.
        assert(taken < 24 << 20, `${taken} bytes were taken`);
        connection.close();
      }));
  },
);

Deno.test("relay container: a full one is the relay's own answer to too many connections", async () => {
  const closed = Promise.withResolvers<[number?, string?]>();
  const relay = createRelay({
    secret: "a test secret of thirty-two chars",
    allowedOrigins: ["https://playground.example"],
    humanCheck: "none",
    resolve: () => Promise.resolve([]),
    connect: () => Promise.reject(new RelayFull()),
    upgrade: () => ({
      socket: {
        send: () => {},
        close: (code, reason) => closed.resolve([code, reason]),
        addEventListener: () => {},
      },
      response: new Response(),
    }),
  });
  const get = (path: string, headers = {}) =>
    relay.handle(
      new Request(`https://relay.example${path}`, {
        headers: { Origin: "https://playground.example", ...headers },
      }),
      "198.51.100.7",
    );
  const { token } = await (await get("/token")).json();
  await get(
    `/tcp?host=104.16.7.34&port=443&token=${encodeURIComponent(token)}`,
    { Upgrade: "websocket" },
  );
  assertEquals(await closed.promise, [4011, "too many connections are open"]);
});
