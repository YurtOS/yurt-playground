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
import { createRelay, type RelayConnection } from "../relay/relay.ts";

const LOCAL = "127.0.0.1";
const bytes = (text: string) => new TextEncoder().encode(text);

/** A free port below those a system gives to outgoing connections: one of
 * these could take it before the program listens. */
function freePort(): number {
  for (;;) {
    const port = 10_000 + Math.floor(Math.random() * 20_000);
    try {
      Deno.listen({ hostname: "0.0.0.0", port }).close();
      return port;
    } catch (error) {
      if (!(error instanceof Deno.errors.AddrInUse)) throw error;
    }
  }
}

/** Run egress.cjs until `use` is done. */
async function withEgress(
  config: Partial<EgressConfig>,
  use: (dial: Dial, kill: () => void, listen: number) => Promise<void>,
) {
  const listen = freePort();
  const child = new Deno.Command("node", {
    args: [
      "-e",
      await Deno.readTextFile(new URL("../relay/egress.cjs", import.meta.url)),
    ],
    env: {
      EGRESS: JSON.stringify(
        {
          listen,
          nets: ["127.0.0.0/8"],
          ports: [],
          max: 128,
          maxPerCaller: 32,
          connectMs: 20_000,
          stallMs: 60_000,
          idleMs: 60_000,
          ...config,
        },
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
    await use(dial, kill, listen);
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

const through = (
  containers: Dial[],
  host: string,
  port: number,
  caller = "198.51.100.7",
) => connectThrough(containers, host, port, caller);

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
  await assertRejects(
    () => connect("104.16.7.34", 443, "a"),
    Error,
    "container",
  );
  await assertRejects(
    () => connect("151.101.0.223", 443, "a"),
    Error,
    "direct",
  );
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
        const connection = await through([dial], LOCAL, port);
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
        const connection = await through([dial], LOCAL, port);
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
          const connection = await through([dial], LOCAL, port);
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
            () => through([dial], LOCAL, port),
            Error,
            "refused",
          );
        },
      );
      await withEgress({ ports: [port + 1] }, async (dial) => {
        await assertRejects(
          () => through([dial], LOCAL, port),
          Error,
          "refused",
        );
      });
      await withEgress({ ports: [port] }, async (dial) => {
        for (const host of ["localhost", "::1", "127.1", "0177.0.0.1", ""]) {
          await assertRejects(
            () => through([dial], host, port),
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
        () => through([dial], LOCAL, port),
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
              const one = await through(both, LOCAL, port);
              await assertRejects(
                () => through([first], LOCAL, port),
                Error,
                "full",
              );
              const two = await through(both, LOCAL, port);
              await assertRejects(
                () => through(both, LOCAL, port),
                Error,
                "full",
              );
              // An end frees its place.
              one.close();
              const again = await retry(() => through([first], LOCAL, port));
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
        const connection = await through([dial], LOCAL, port);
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
        const connection = await through([dial], LOCAL, port);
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

Deno.test(
  "relay container: one caller cannot take the places of the others",
  TEST,
  async () => {
    await withServer(
      echo,
      (port) =>
        withEgress(
          { ports: [port], maxPerCaller: 1 },
          (first) =>
            withEgress({ ports: [port] }, async (second) => {
              const both = [first, second];
              const one = await through(both, LOCAL, port, "2001:db8:1:2::/64");
              // Refused, not sent on to the next container.
              await assertRejects(
                () => through(both, LOCAL, port, "2001:db8:1:2::/64"),
                Error,
                "refused",
              );
              (await through([first], LOCAL, port, "203.0.113.9")).close();
              one.close();
              (await retry(() =>
                through([first], LOCAL, port, "2001:db8:1:2::/64")
              )).close();
            }),
        ),
    );
  },
);

/** Connect through the program at one port to the server at the other, send it
 * more than fits on the way, and leave. */
const LEAVE_STUCK = `
const [listen, port] = process.argv.slice(1);
const page = require("net").connect(listen, "127.0.0.1");
page.write("127.0.0.1 " + port + " leaving\\n");
page.once("data", (answer) => {
  if (answer[0] === 1) process.stdout.write("connected");
  page.write(Buffer.alloc(16 << 20));
  setTimeout(() => process.exit(), 300);
});`;

for (const sends of [false, true]) {
  Deno.test(
    `relay container: a server that ${
      sends ? "only sends" : "takes nothing"
    } loses its place when the page has left`,
    TEST,
    async () => {
      const sending: number[] = [];
      await withServer(
        // Never reads.
        (conn) => {
          if (!sends) return;
          sending.push(
            setInterval(() => conn.write(bytes(".")).catch(() => {}), 50),
          );
        },
        (port) =>
          withEgress(
            { ports: [port], max: 1, stallMs: 500 },
            async (dial, _, listen) => {
              // A process of its own: Deno closes no connection with a write
              // that waits.
              const { stdout } = await new Deno.Command("node", {
                args: ["-e", LEAVE_STUCK, String(listen), String(port)],
                stderr: "inherit",
              }).output();
              assertEquals(new TextDecoder().decode(stdout), "connected");
              (await retry(() => through([dial], LOCAL, port))).close();
            },
          ),
      );
      sending.forEach(clearInterval);
    },
  );
}

Deno.test(
  "relay container: a quiet connection outlives the wait for a stuck server",
  TEST,
  async () => {
    await withServer(
      echo,
      (port) =>
        withEgress({ ports: [port], stallMs: 200 }, async (dial) => {
          const connection = await through([dial], LOCAL, port);
          await new Promise((resolve) => setTimeout(resolve, 1000));
          await write(connection, bytes("still"));
          assertEquals(await read(connection, 5), bytes("still"));
          connection.close();
        }),
    );
  },
);

Deno.test(
  "relay container: a connection nothing passes on is cut, and frees its place",
  TEST,
  async () => {
    await withServer(
      echo,
      (port) =>
        withEgress({ ports: [port], max: 1, idleMs: 500 }, async (dial) => {
          const quiet = await through([dial], LOCAL, port);
          await assertRejects(() => read(quiet));
          (await retry(() => through([dial], LOCAL, port))).close();
          quiet.close();
        }),
    );
  },
);

Deno.test(
  "relay container: a page that leaves during the connect harms nobody",
  TEST,
  async () => {
    await withServer(
      echo,
      (port) =>
        withEgress({ ports: [port] }, async (dial) => {
          const other = await through([dial], LOCAL, port);
          for (let i = 0; i < 100; i++) {
            const leaving = await dial();
            await write(leaving, bytes(`${LOCAL} ${port} leaving\n`));
            leaving.close();
          }
          await write(other, bytes("still here"));
          assertEquals(await read(other, 10), bytes("still here"));
          other.close();
        }),
    );
  },
);

Deno.test(
  "relay container: a page that leaves during the connect gives its place back",
  TEST,
  async () => {
    // TEST-NET-1: nobody answers there. Where it is unreachable the connect
    // fails by itself, and this shows less.
    await withServer(
      echo,
      (port) =>
        withEgress({
          ports: [port],
          nets: ["192.0.2.0/24", "127.0.0.0/8"],
          max: 1,
        }, async (dial) => {
          const leaving = await dial();
          await write(leaving, bytes(`192.0.2.1 ${port} leaving\n`));
          await new Promise((resolve) => setTimeout(resolve, 200));
          leaving.close();
          (await retry(() => through([dial], LOCAL, port))).close();
        }),
    );
  },
);

Deno.test(
  "relay container: a download is whole and gives its place back while the page still sends",
  TEST,
  async () => {
    const size = 300_000;
    const many = 30;
    await withServer(async (conn) => {
      let left = new Uint8Array(size);
      while (left.length) left = left.subarray(await conn.write(left));
      await conn.closeWrite();
      for await (const _ of conn.readable);
    }, (port) =>
      withEgress({ ports: [port], max: many }, async (dial) => {
        const download = async () => {
          const connection = await through([dial], LOCAL, port);
          const writer = connection.writable.getWriter();
          const sending = setInterval(
            () => writer.write(bytes(".")).catch(() => {}),
            1,
          );
          let got = 0;
          try {
            for await (const chunk of connection.readable) {
              got += chunk.length;
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
          } catch {
            // Cut: `got` shows it, or that only the end is missing.
            got = -got;
          }
          clearInterval(sending);
          connection.close();
          return got;
        };
        const all = () => Promise.all(Array.from({ length: many }, download));
        assertEquals(await all(), Array(many).fill(size));
        const again = await Promise.all(
          Array.from(
            { length: many },
            () => retry(() => through([dial], LOCAL, port)),
          ),
        );
        for (const connection of again) connection.close();
      }));
  },
);

Deno.test(
  "relay container: an upload arrives whole when the page leaves right after it",
  TEST,
  async () => {
    // The server reads late, so one of these sizes fills the buffers on the
    // way and leaves its last bytes in the program when the page's end comes.
    const sizes = Array.from({ length: 100 }, (_, i) => (i + 1) * 32 * 1024);
    const arrived: Promise<number>[] = [];
    await withServer(
      (conn) => {
        arrived.push((async () => {
          await new Promise((resolve) => setTimeout(resolve, 500));
          let got = 0;
          for await (const chunk of conn.readable) got += chunk.length;
          return got;
        })());
      },
      (port) =>
        withEgress({ ports: [port], maxPerCaller: 128 }, async (dial) => {
          await Promise.all(sizes.map(async (size) => {
            const connection = await through([dial], LOCAL, port);
            await write(connection, new Uint8Array(size));
            connection.close();
          }));
          const got = (await Promise.all(arrived)).sort((a, b) => a - b);
          assertEquals(got, sizes);
        }),
    );
  },
);

Deno.test(
  "relay container: a server that does not answer is refused in time",
  TEST,
  async () => {
    // TEST-NET-1, as above.
    await withEgress(
      { ports: [443], nets: ["192.0.2.0/24"], connectMs: 500 },
      async (dial) => {
        const began = Date.now();
        await assertRejects(
          () => through([dial], "192.0.2.1", 443),
          Error,
          "refused",
        );
        assert(Date.now() - began < 5000);
      },
    );
  },
);

Deno.test("relay container: a try that never answers does not hold up the next", async () => {
  let tries = 0;
  await untilListening(() => {
    if (++tries === 1) return new Promise<RelayConnection>(() => {});
    return Promise.resolve({
      readable: ReadableStream.from([Uint8Array.of(3)]),
      writable: new WritableStream(),
      close: () => {},
    });
  }, 5000);
  assertEquals(tries, 2);
});

Deno.test("relay container: past them all the page is told that the connection is refused", async () => {
  // EAGAIN, as at the relay's own limits, would tell the guest to wait.
  const full: Dial = () =>
    Promise.resolve({
      readable: ReadableStream.from([Uint8Array.of(2)]),
      writable: new WritableStream(),
      close: () => {},
    });
  const closed = Promise.withResolvers<[number?, string?]>();
  const relay = createRelay({
    secret: "a test secret of thirty-two chars",
    allowedOrigins: ["https://playground.example"],
    humanCheck: "none",
    resolve: () => Promise.resolve([]),
    connect: (ip, port, caller) =>
      connectThrough([full, full], ip, port, caller),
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
  assertEquals(await closed.promise, [4111, "could not connect"]);
});
