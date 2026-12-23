import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  allowedHostsFor,
  allowedOriginsFor,
  createLauncherBoundary,
  LAUNCH_CODE_MS,
  launcherPageUrl,
  launcherVersion,
  parseLauncherArgs,
  startDesktopServer,
} from "../src/desktop.ts";
import { handleDistRequest } from "../src/site_files.ts";
import { desktopInfo, desktopToken, nativeLaunchHooks } from "../src/native.ts";
import { inlineScriptHashes } from "../src/csp.ts";

const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/** A stand-in for dist/: the page, a Jupyter document and one image part. */
async function fakeDist(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "desktop-dist-" });
  await Deno.writeTextFile(
    join(dir, "index.html"),
    "<html><script>console.log(crossOriginIsolated)</script></html>\n",
  );
  await Deno.mkdir(join(dir, "jupyter/lab"), { recursive: true });
  await Deno.writeTextFile(
    join(dir, "jupyter/lab/index.html"),
    "<html><script>window.lab = 1</script></html>\n",
  );
  await Deno.writeFile(
    join(dir, "playground.yurtimg.0"),
    new Uint8Array([1, 2, 3]),
  );
  return dir;
}

function assertIsolated(res: Response) {
  for (const [name, value] of Object.entries(isolation)) {
    assertEquals(res.headers.get(name), value, name);
  }
}

Deno.test("desktop server serves dist/ with the isolation headers", async () => {
  const dist = await fakeDist();
  try {
    const handle = handleDistRequest(dist);
    const home = await handle(new Request("http://desktop/"));
    assertEquals(home.status, 200);
    assertIsolated(home);
    assertEquals(home.headers.get("content-type"), "text/html; charset=utf-8");
    const html = await home.text();
    assertStringIncludes(html, "crossOriginIsolated");
    // The document allows its own inline script by hash, like the dev server.
    const [hash] = await inlineScriptHashes(html);
    assertStringIncludes(home.headers.get("Content-Security-Policy")!, hash);

    const part = await handle(
      new Request("http://desktop/playground.yurtimg.0"),
    );
    assertEquals(part.status, 200);
    assertIsolated(part);
    assertEquals(part.headers.get("content-type"), "application/octet-stream");
    assertEquals(
      new Uint8Array(await part.arrayBuffer()),
      new Uint8Array([1, 2, 3]),
    );
  } finally {
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("desktop server gives Jupyter documents the eval allowance", async () => {
  const dist = await fakeDist();
  try {
    const handle = handleDistRequest(dist);
    const lab = await handle(
      new Request("http://desktop/jupyter/lab/index.html"),
    );
    assertEquals(lab.status, 200);
    assertIsolated(lab);
    assertStringIncludes(
      lab.headers.get("Content-Security-Policy")!,
      "'unsafe-eval'",
    );
    await lab.body?.cancel();
    const home = await handle(new Request("http://desktop/"));
    assertEquals(
      home.headers.get("Content-Security-Policy")!.includes("'unsafe-eval'"),
      false,
    );
    await home.body?.cancel();
  } finally {
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("desktop server 404s carry the isolation headers and stay in dist/", async () => {
  const dist = await fakeDist();
  try {
    const handle = handleDistRequest(dist);
    for (const path of ["/nope", "/../desktop_test.ts", "/%zz", "/jupyter/"]) {
      // /jupyter/ is a directory without an index here (the real site's has
      // one); a directory with nothing to serve is still a 404.
      const res = await handle(new Request(`http://desktop${path}`));
      assertEquals(res.status, 404, path);
      assertIsolated(res);
      await res.body?.cancel();
    }
  } finally {
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("desktop build ships the launcher with dist/ and runtime/ in the bundle", async () => {
  const script = await Deno.readTextFile(
    new URL("../scripts/build-desktop.sh", import.meta.url),
  );
  for (
    const value of [
      "deno compile",
      "scripts/desktop.ts",
      "--allow-run",
      "Info.plist",
      "Contents/Resources/dist",
      "Contents/Resources/runtime",
      "install-desktop-host.sh",
      "x86_64-unknown-linux-gnu",
      "hdiutil create",
      "debian-binary",
      "/usr/bin/yurt-playground",
      // The menu entry's icon (yurt-playground#154).
      "Icon=yurt-playground",
      "share/icons/hicolor/scalable/apps",
      '"$icons/yurt-playground.svg"',
    ]
  ) {
    assertStringIncludes(script, value);
  }
});

Deno.test("the launcher tells the page the sandbox is native and relays /ws", async () => {
  // A stand-in host: what src/desktop_host.ts would have spawned.
  const upstream = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => {
      // The host takes the launcher's token on every request.
      assertEquals(new URL(req.url).searchParams.get("token"), "deadbeef");
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (event) => socket.send(`echo:${event.data}`);
      return response;
    },
  );
  const addr = upstream.addr as Deno.NetAddr;
  const host = {
    url: `http://127.0.0.1:${addr.port}/`,
    token: "deadbeef",
    kernelPorts: [1, 2, 3, 4, 5] as [number, number, number, number, number],
    bootMs: 1234,
    request: () => Promise.reject(new Error("not asked in this test")),
    sessions: true,
    stop() {},
  };
  const dist = await fakeDist();
  const server = startDesktopServer(dist, host, { apiToken: "s3cret" });
  const proof = { authorization: "Bearer s3cret" };
  try {
    const info = await (await fetch(`${server.url}desktop.json`, {
      headers: proof,
    })).json();
    assertEquals(info, {
      native: true,
      kernelPorts: [1, 2, 3, 4, 5],
      bootMs: 1234,
      apiToken: "s3cret",
    });
    // /api/* is the same token, as a bearer; the page's own origin may.
    let response = await fetch(`${server.url}api/status`);
    assertEquals(response.status, 401);
    await response.body?.cancel();
    response = await fetch(`${server.url}api/status`, {
      headers: {
        authorization: "Bearer s3cret",
        origin: server.url.replace(/\/$/, ""),
      },
    });
    assertEquals(response.status, 200);
    assertEquals((await response.json()).bootMs, 1234);
    // A host from before the routes: the page gets no token, a driver a
    // reason.
    const old = startDesktopServer(dist, { ...host, sessions: false }, {
      apiToken: "s3cret",
    });
    try {
      const info = await (await fetch(`${old.url}desktop.json`, {
        headers: proof,
      })).json();
      assertEquals(info.apiToken, undefined);
      response = await fetch(`${old.url}api/status`, {
        headers: { authorization: "Bearer s3cret" },
      });
      assertEquals(response.status, 503);
      assertEquals((await response.json()).code, "HostTooOld");
    } finally {
      await old.shutdown();
    }
    // As the page opens it: the token as a protocol beside `yurt`.
    const ws = new WebSocket(`${server.url.replace("http", "ws")}ws/tty`, [
      "yurt",
      "bearer.s3cret",
    ]);
    const reply = await new Promise<string>((resolve, reject) => {
      ws.onopen = () => ws.send("hi");
      ws.onmessage = (event) => resolve(String(event.data));
      ws.onerror = () => reject(new Error("proxied socket failed"));
      ws.onclose = (event) =>
        reject(
          new Error(`proxied socket closed: ${event.code} ${event.reason}`),
        );
    });
    assertEquals(reply, "echo:hi");
    ws.close();
    await new Promise((resolve) => (ws.onclose = resolve));
  } finally {
    await server.shutdown();
    await upstream.shutdown();
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("desktopInfo reads as 'not the app' wherever the launcher is absent", async () => {
  const token = Promise.resolve("t0k3n");
  // Cloudflare Pages answers an unknown path with the home page and a 200.
  const pagesLike = () =>
    Promise.resolve(
      new Response("<!doctype html><title>Yurt playground</title>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
  assertEquals(await desktopInfo(token, pagesLike), undefined);
  const notFound = () => Promise.resolve(new Response("nope", { status: 404 }));
  assertEquals(await desktopInfo(token, notFound), undefined);
  const offline = () => Promise.reject(new Error("network"));
  assertEquals(await desktopInfo(token, offline), undefined);
  let sent: HeadersInit | undefined;
  const app = (_path: string, init: RequestInit) => {
    sent = init.headers;
    return Promise.resolve(
      new Response(
        JSON.stringify({
          native: true,
          kernelPorts: [1, 2, 3, 4, 5],
          bootMs: 7,
        }),
        { headers: { "content-type": "application/json; charset=utf-8" } },
      ),
    );
  };
  const info = await desktopInfo(token, app);
  assertEquals(info?.kernelPorts, [1, 2, 3, 4, 5]);
  assertEquals(info?.token, "t0k3n");
  assertEquals(sent, { authorization: "Bearer t0k3n" });
  // The desktop app refusing a tab without the token: the page says so.
  const refused = () => Promise.resolve(new Response("{}", { status: 401 }));
  const said = await desktopInfo(
    Promise.resolve(undefined),
    refused,
    () => Promise.reject(new Error("open it from the launcher")),
  ).catch((e: Error) => e.message);
  assertEquals(said, "open it from the launcher");
});

Deno.test("a tab trades its launch code once, drops it from the URL, and keeps the token over a reload", async () => {
  const replaced: string[] = [];
  const fakeLocation = { hash: "#code=c0de", pathname: "/", search: "?env=go" };
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  Object.defineProperty(globalThis, "location", {
    value: fakeLocation,
    configurable: true,
  });
  Object.defineProperty(globalThis, "history", {
    value: {
      state: null,
      replaceState(_state: unknown, _unused: string, url: string) {
        replaced.push(url);
        fakeLocation.hash = "";
      },
    },
    configurable: true,
  });
  const exchanged: string[] = [];
  const session = (_path: string, init: RequestInit) => {
    exchanged.push(String(init.body));
    return Promise.resolve(Response.json({ token: "t0k3n" }));
  };
  try {
    sessionStorage.clear();
    assertEquals(await desktopToken(session), "t0k3n");
    assertEquals(exchanged, ["c0de"]);
    assertEquals(replaced, ["/?env=go"]);
    // A reload: no code in the URL, the token is still this tab's.
    assertEquals(await desktopToken(session), "t0k3n");
    assertEquals(exchanged, ["c0de"]);
    // A tab that never had a code (or a used one) has no token.
    sessionStorage.clear();
    assertEquals(await desktopToken(session), undefined);
    fakeLocation.hash = "#code=used";
    const used = () =>
      Promise.resolve(Response.json({ error: "used" }, { status: 401 }));
    assertEquals(await desktopToken(used), undefined);
  } finally {
    sessionStorage.clear();
    for (const name of ["location", "history"]) {
      if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

Deno.test("the launcher refuses other origins on the sandbox endpoints", async () => {
  const host = {
    url: "http://127.0.0.1:1/",
    token: "deadbeef",
    kernelPorts: [1, 2, 3, 4, 5] as [number, number, number, number, number],
    bootMs: 1,
    request: () => Promise.reject(new Error("not asked in this test")),
    sessions: true,
    stop() {},
  };
  const dist = await fakeDist();
  const server = startDesktopServer(dist, host, { apiToken: "s3cret" });
  try {
    for (const path of ["desktop.json", "ws/tty", "ws/port/1"]) {
      const res = await fetch(`${server.url}${path}`, {
        headers: { origin: "http://evil.example" },
      });
      assertEquals(res.status, 403, path);
      await res.body?.cancel();
    }
    // Its own origin, with the token, is fine.
    const own = await fetch(`${server.url}desktop.json`, {
      headers: {
        origin: server.url.replace(/\/$/, ""),
        authorization: "Bearer s3cret",
      },
    });
    assertEquals(own.status, 200);
    await own.body?.cancel();
  } finally {
    await server.shutdown();
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("the sandbox answers only a holder of the token, which a one-time code hands the page", async () => {
  const upstream = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => Deno.upgradeWebSocket(req).response,
  );
  const host = {
    url: `http://127.0.0.1:${(upstream.addr as Deno.NetAddr).port}/`,
    token: "deadbeef",
    kernelPorts: [1, 2, 3, 4, 5] as [number, number, number, number, number],
    bootMs: 1,
    request: () => Promise.reject(new Error("not asked in this test")),
    sessions: true,
    stop() {},
  };
  const dist = await fakeDist();
  const server = startDesktopServer(dist, host, { apiToken: "s3cret" });
  const port = new URL(server.url).port;
  const own = `127.0.0.1:${port}`;
  const responses: Response[] = [];
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${server.url}${path}`, init);
    responses.push(res);
    return res;
  };
  const exchange = (code: string) =>
    call("desktop/session", { method: "POST", body: code });
  try {
    // A local program that sends no Origin and holds no token gets neither
    // the token nor a shell. The page's files are the public site's.
    for (const path of ["desktop.json", "desktop/code"]) {
      const res = await call(path, {
        method: path === "desktop.json" ? "GET" : "POST",
      });
      assertEquals(res.status, 401, path);
      assertEquals((await res.text()).includes("s3cret"), false, path);
    }
    for (const path of ["/ws/tty", "/ws/port/1"]) {
      assertStringIncludes(
        await statusWithHost(server.url, path, own, true),
        " 401 ",
        `${path} upgrade`,
      );
      assertStringIncludes(
        await statusWithHost(server.url, path, own, true, undefined, path, [
          "Sec-WebSocket-Protocol: yurt, bearer.nope",
        ]),
        " 401 ",
        `${path} upgrade, wrong token`,
      );
    }
    for (const path of ["", "jupyter/lab/"]) {
      const res = await call(path);
      assertEquals(res.status, 200, path);
      assertEquals((await res.text()).includes("s3cret"), false, path);
    }
    // Another origin can neither trade a code nor use it up; nor can an
    // oversized body be sent.
    const foreign = await launcherPageUrl(server.url, "s3cret");
    const foreignCode = foreign.split("#code=")[1];
    const stolen = await call("desktop/session", {
      method: "POST",
      body: foreignCode,
      headers: { origin: "http://127.0.0.1:1" },
    });
    assertEquals(stolen.status, 403);
    assertEquals((await exchange(foreignCode)).status, 200);
    assertEquals((await exchange("x".repeat(100))).status, 400);
    // An unknown code opens nothing.
    assertEquals((await exchange("")).status, 401);
    assertEquals((await exchange("0".repeat(32))).status, 401);
    // The launcher asks for a code with the token, and opens the page with
    // it in the fragment; never the token, never a query.
    const page = await launcherPageUrl(server.url, "s3cret");
    const code =
      page.match(/^http:\/\/127\.0\.0\.1:\d+\/#code=([0-9a-f]{32})$/)![1];
    assertEquals(page.startsWith(server.url), true);
    // The page trades it, once, for the token.
    const first = await exchange(code);
    assertEquals(first.status, 200);
    const { token } = await first.json();
    assertEquals(token, "s3cret");
    const again = await exchange(code);
    assertEquals(again.status, 401);
    // A second launch gets a fresh code, which works once too.
    const second =
      (await launcherPageUrl(server.url, "s3cret")).split("#code=")[1];
    assertEquals(second === code, false);
    assertEquals((await exchange(second)).status, 200);
    // With the token: /desktop.json, and the sockets as a browser opens
    // them (the token as a protocol, `yurt` answered) or a program does.
    const info = await call("desktop.json", {
      headers: { authorization: `Bearer ${token}` },
    });
    // It carries the API token: no cache keeps it.
    assertEquals(info.headers.get("cache-control"), "no-store");
    assertEquals((await info.json()).apiToken, "s3cret");
    const ws = new WebSocket(`${server.url.replace("http", "ws")}ws/tty`, [
      "yurt",
      `bearer.${token}`,
    ]);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("the page's socket failed"));
    });
    assertEquals(ws.protocol, "yurt");
    ws.close();
    await new Promise((resolve) => (ws.onclose = resolve));
    assertStringIncludes(
      await statusWithHost(
        server.url,
        "/ws/tty",
        own,
        true,
        undefined,
        "/ws/tty",
        [
          `Authorization: Bearer ${token}`,
        ],
      ),
      " 101 ",
      "bearer upgrade",
    );
    // Nothing here sets a cookie.
    for (const res of responses) {
      assertEquals(res.headers.get("set-cookie"), null, res.url);
    }
    // A rebinding page: Origin matching its own foreign Host, even with the
    // token, is refused.
    const evil = `rebind.example:${port}`;
    assertStringIncludes(
      await statusWithHost(
        server.url,
        "/desktop.json",
        evil,
        false,
        `http://${evil}`,
        "/desktop.json",
        [`Authorization: Bearer ${token}`],
      ),
      " 403 ",
      "rebinding",
    );
  } finally {
    for (const res of responses) await res.body?.cancel().catch(() => {});
    await server.shutdown();
    await upstream.shutdown();
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("a launch code expires", async () => {
  const host = {
    url: "http://127.0.0.1:1/",
    token: "deadbeef",
    kernelPorts: [1, 2, 3, 4, 5] as [number, number, number, number, number],
    bootMs: 1,
    request: () => Promise.reject(new Error("not asked in this test")),
    sessions: true,
    stop() {},
  };
  const dist = await fakeDist();
  const server = startDesktopServer(dist, host, { apiToken: "s3cret" });
  const realNow = Date.now;
  try {
    const code =
      (await launcherPageUrl(server.url, "s3cret")).split("#code=")[1];
    const issued = realNow();
    // Just in time, a code works; just late, it does not.
    const early = (await launcherPageUrl(server.url, "s3cret")).split(
      "#code=",
    )[1];
    Date.now = () => issued + LAUNCH_CODE_MS - 1;
    const inTime = await fetch(`${server.url}desktop/session`, {
      method: "POST",
      body: early,
    });
    assertEquals(inTime.status, 200);
    await inTime.body?.cancel();
    Date.now = () => issued + LAUNCH_CODE_MS + 1000;
    const late = await fetch(`${server.url}desktop/session`, {
      method: "POST",
      body: code,
    });
    assertEquals(late.status, 401);
    await late.body?.cancel();
  } finally {
    Date.now = realNow;
    await server.shutdown();
    await Deno.remove(dist, { recursive: true });
  }
});

/** One raw HTTP/1.1 request with exactly this Host (fetch cannot forge it, a
 * rebinding page's browser sends whatever name the attacker's DNS answered
 * to); resolves with the response's status line. `upgrade` asks for a
 * WebSocket. */
async function statusWithHost(
  url: string,
  path: string,
  hostHeader: string | undefined,
  upgrade = false,
  origin?: string,
  target = path,
  extra: string[] = [],
): Promise<string> {
  const conn = await Deno.connect({
    hostname: "127.0.0.1",
    port: Number(new URL(url).port || 80),
  });
  try {
    const lines = [`GET ${target} HTTP/1.1`];
    if (hostHeader !== undefined) lines.push(`Host: ${hostHeader}`);
    if (upgrade) {
      lines.push(
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      );
    }
    if (origin !== undefined) lines.push(`Origin: ${origin}`);
    lines.push(...extra, "Connection: close", "", "");
    await conn.write(new TextEncoder().encode(lines.join("\r\n")));
    const buf = new Uint8Array(256);
    let timer = 0;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no response: ${hostHeader} ${path}`)),
        5000,
      );
    });
    const n = await Promise.race([conn.read(buf), timeout]).finally(() =>
      clearTimeout(timer)
    ) ?? 0;
    return new TextDecoder().decode(buf.subarray(0, n)).split("\r\n")[0];
  } finally {
    conn.close();
  }
}

Deno.test("the launcher answers only to its own loopback Host (DNS rebinding)", async () => {
  const upstream = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => Deno.upgradeWebSocket(req).response,
  );
  const host = {
    url: `http://127.0.0.1:${(upstream.addr as Deno.NetAddr).port}/`,
    token: "deadbeef",
    kernelPorts: [1, 2, 3, 4, 5] as [number, number, number, number, number],
    bootMs: 1,
    request: () => Promise.reject(new Error("not asked in this test")),
    sessions: true,
    stop() {},
  };
  const dist = await fakeDist();
  const server = startDesktopServer(dist, host, { apiToken: "s3cret" });
  const port = new URL(server.url).port;
  const proof = ["Authorization: Bearer s3cret"];
  try {
    // A rebinding page is same-origin with itself, so the Origin check
    // passes; only the Host (the attacker's name) gives it away.
    for (
      const bad of [
        `rebind.example:${port}`,
        `rebind.example`,
        `127.0.0.1.rebind.example:${port}`,
        `127.0.0.1`,
        `127.0.0.1:${Number(port) + 1}`,
        `localhost.rebind.example:${port}`,
        `[::1]:${port}`,
        undefined,
      ]
    ) {
      for (const path of ["/desktop.json", "/api/status", "/", "/ws/tty"]) {
        assertStringIncludes(
          await statusWithHost(server.url, path, bad),
          " 403 ",
          `${bad} ${path}`,
        );
      }
      assertStringIncludes(
        await statusWithHost(server.url, "/ws/tty", bad, true),
        " 403 ",
        `${bad} upgrade`,
      );
      // The real attack: its Origin is its own (attacker) origin, which the
      // Origin check accepts, since that origin derives from the same Host.
      if (bad !== undefined) {
        const origin = `http://${bad}`;
        assertStringIncludes(
          await statusWithHost(server.url, "/desktop.json", bad, false, origin),
          " 403 ",
          `${bad} same-origin json`,
        );
        assertStringIncludes(
          await statusWithHost(server.url, "/ws/tty", bad, true, origin),
          " 403 ",
          `${bad} same-origin upgrade`,
        );
      }
    }
    // Routing and the Origin check read the request line's authority, not the
    // header: an absolute-form request line must not slip past with a good Host.
    const evil = `evil.example:${port}`;
    assertStringIncludes(
      await statusWithHost(
        server.url,
        "/desktop.json",
        `127.0.0.1:${port}`,
        false,
        `http://${evil}`,
        `http://${evil}/desktop.json`,
      ),
      " 403 ",
      "absolute-form target",
    );
    // A malformed request-line authority is refused (by the HTTP parser or
    // the gate), never a 500.
    const malformed = await statusWithHost(
      server.url,
      "/",
      `127.0.0.1:${port}`,
      false,
      undefined,
      "http://evil:99999/",
    );
    assertEquals(/ 40[03] /.test(malformed), true, malformed);
    // The names a person and the launcher use, in any case.
    for (
      const good of [
        `127.0.0.1:${port}`,
        `localhost:${port}`,
        `LocalHost:${port}`,
      ]
    ) {
      assertStringIncludes(
        await statusWithHost(
          server.url,
          "/desktop.json",
          good,
          false,
          undefined,
          "/desktop.json",
          proof,
        ),
        " 200 ",
        good,
      );
      assertStringIncludes(
        await statusWithHost(
          server.url,
          "/ws/tty",
          good,
          true,
          undefined,
          "/ws/tty",
          proof,
        ),
        " 101 ",
        `${good} upgrade`,
      );
    }
  } finally {
    await server.shutdown();
    await upstream.shutdown();
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("the Host rule holds without a native host", async () => {
  const dist = await fakeDist();
  const server = startDesktopServer(dist);
  try {
    assertStringIncludes(
      await statusWithHost(server.url, "/", "rebind.example"),
      " 403 ",
    );
  } finally {
    await server.shutdown();
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("allowed Origins: both loopback names on the port, no port on port 80", () => {
  assertEquals(
    [...allowedOriginsFor(4321)].sort(),
    ["http://127.0.0.1:4321", "http://localhost:4321"],
  );
  assertEquals(
    [...allowedOriginsFor(80)].sort(),
    ["http://127.0.0.1", "http://localhost"],
  );
});

Deno.test("the boundary is fixed at bind: nothing is read from the request", () => {
  const boundary = createLauncherBoundary();
  const req = (host: string, url: string) =>
    new Request(url, { headers: { host } });
  // Before the port is bound nothing is allowed, not even loopback.
  assertEquals(
    boundary.hostAllowed(req("127.0.0.1:9", "http://127.0.0.1:9/")),
    false,
  );
  assertEquals(boundary.originAllowed("http://127.0.0.1:9"), false);
  boundary.bind(9);
  assertEquals(
    boundary.hostAllowed(req("127.0.0.1:9", "http://127.0.0.1:9/")),
    true,
  );
  assertEquals(
    boundary.hostAllowed(req("LOCALHOST:9", "http://localhost:9/x")),
    true,
  );
  // The Host and the request line must both be ours.
  assertEquals(
    boundary.hostAllowed(req("127.0.0.1:9", "http://evil.example:9/")),
    false,
  );
  assertEquals(
    boundary.hostAllowed(req("evil.example", "http://127.0.0.1:9/")),
    false,
  );
  assertEquals(boundary.originAllowed("http://localhost:9"), true);
  // Another port on loopback, another scheme and a lookalike are other pages.
  for (
    const other of [
      "http://127.0.0.1:10",
      "https://127.0.0.1:9",
      "http://127.0.0.1.evil.example:9",
      "http://localhost.:9",
      "null",
      "",
    ]
  ) {
    assertEquals(boundary.originAllowed(other), false, other);
  }
});

/** The whole response to one raw request with exactly this Host. */
async function rawWithHost(
  url: string,
  path: string,
  hostHeader: string,
  extra: string[] = [],
): Promise<string> {
  const conn = await Deno.connect({
    hostname: "127.0.0.1",
    port: Number(new URL(url).port || 80),
  });
  try {
    await conn.write(
      new TextEncoder().encode(
        [
          `GET ${path} HTTP/1.1`,
          `Host: ${hostHeader}`,
          ...extra,
          "Connection: close",
          "",
          "",
        ]
          .join("\r\n"),
      ),
    );
    const chunks: Uint8Array[] = [];
    const buf = new Uint8Array(4096);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const n = await conn.read(buf);
      if (n === null) break;
      chunks.push(buf.slice(0, n));
    }
    return new TextDecoder().decode(
      new Uint8Array(chunks.flatMap((c) => [...c])),
    );
  } finally {
    conn.close();
  }
}

Deno.test("an Origin is judged against the launcher's own names, and a Host refusal on /api is the API's JSON", async () => {
  const host = {
    url: "http://127.0.0.1:1/",
    token: "deadbeef",
    kernelPorts: [1, 2, 3, 4, 5] as [number, number, number, number, number],
    bootMs: 1,
    request: () => Promise.reject(new Error("not asked in this test")),
    sessions: true,
    stop() {},
  };
  const dist = await fakeDist();
  const server = startDesktopServer(dist, host, { apiToken: "tok" });
  const port = new URL(server.url).port;
  const bearer = { authorization: "Bearer tok" };
  try {
    // The page reached as either loopback name is the launcher's own page.
    for (
      const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]
    ) {
      const res = await fetch(`${server.url}desktop.json`, {
        headers: { ...bearer, origin },
      });
      assertEquals(res.status, 200, origin);
      await res.body?.cancel();
      const api = await fetch(`${server.url}api/status`, {
        headers: { ...bearer, origin },
      });
      assertEquals(api.status, 200, `api ${origin}`);
      await api.body?.cancel();
    }
    // Another port on loopback (another local server's page) is not ours,
    // for the sandbox endpoints and for the API alike.
    const foreign = `http://127.0.0.1:${Number(port) + 1}`;
    // Other forms that are not exactly one of the launcher's origins: the
    // literal "null" a sandboxed page sends, an uppercase scheme and host, and
    // a trailing slash.
    const notOurs = [
      foreign,
      "null",
      `HTTP://127.0.0.1:${port}`,
      `http://127.0.0.1:${port}/`,
    ];
    for (const path of ["desktop.json", "ws/tty"]) {
      for (const origin of notOurs) {
        const res = await fetch(`${server.url}${path}`, {
          headers: { origin },
        });
        assertEquals(res.status, 403, `${path} ${origin}`);
        await res.body?.cancel();
      }
    }
    for (const origin of notOurs) {
      const api = await fetch(`${server.url}api/status`, {
        headers: { ...bearer, origin },
      });
      assertEquals(api.status, 403, `api ${origin}`);
      assertEquals((await api.json()).code, "Forbidden", `api ${origin}`);
    }

    // A refused Host under /api carries the API's {error, code} body; elsewhere
    // it stays plain text.
    const refused = await rawWithHost(
      server.url,
      "/api/status",
      "rebind.example",
    );
    assertStringIncludes(refused, " 403 ");
    assertStringIncludes(
      refused.toLowerCase(),
      "content-type: application/json",
    );
    assertEquals(
      JSON.parse(refused.slice(refused.indexOf("\r\n\r\n") + 4)),
      { error: "not this host", code: "Forbidden" },
    );
    const plain = await rawWithHost(server.url, "/", "rebind.example");
    assertStringIncludes(plain, " 403 ");
    assertStringIncludes(plain, "not this host");
    assertEquals(plain.toLowerCase().includes("application/json"), false);
  } finally {
    await server.shutdown();
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("allowed Hosts: both loopback names on the port, bare as well on port 80", () => {
  assertEquals(
    [...allowedHostsFor(4321)].sort(),
    ["127.0.0.1:4321", "localhost:4321"],
  );
  assertEquals(
    [...allowedHostsFor(80)].sort(),
    ["127.0.0.1", "127.0.0.1:80", "localhost", "localhost:80"],
  );
});

Deno.test("desktop server applies Pages' directory rule to the Jupyter apps", async () => {
  // Notebook 7 opens "New Console for Notebook" at `consoles?path=…` — no
  // index.html, no trailing slash — and its assets are relative, so the
  // directory must redirect to its slash form (query kept) and that form
  // must serve the index, exactly as Cloudflare Pages does (#73).
  const dist = await fakeDist();
  try {
    const handle = handleDistRequest(dist);
    const bare = await handle(
      new Request("http://desktop/jupyter/lab?path=welcome.ipynb"),
    );
    assertEquals(bare.status, 308);
    assertEquals(
      bare.headers.get("location"),
      "/jupyter/lab/?path=welcome.ipynb",
    );
    assertIsolated(bare);
    await bare.body?.cancel();
    const slash = await handle(
      new Request("http://desktop/jupyter/lab/?path=welcome.ipynb"),
    );
    assertEquals(slash.status, 200);
    assertEquals(slash.headers.get("content-type"), "text/html; charset=utf-8");
    assertStringIncludes(
      slash.headers.get("Content-Security-Policy")!,
      "'unsafe-eval'",
    );
    assertStringIncludes(await slash.text(), "window.lab = 1");
  } finally {
    await Deno.remove(dist, { recursive: true });
  }
});

Deno.test("the launcher's command line: --help, --port, --no-open", () => {
  // Any flag used to boot the sandbox (yurt-playground#90); a script that
  // starts the launcher needs a fixed port and no browser.
  assertEquals(parseLauncherArgs([]), {
    help: false,
    version: false,
    port: 0,
    open: true,
  });
  assertEquals(parseLauncherArgs(["--version"]).version, true);
  assertEquals(parseLauncherArgs(["--help"]).help, true);
  assertEquals(parseLauncherArgs(["-h"]).help, true);
  assertEquals(parseLauncherArgs(["--port", "8765"]).port, 8765);
  assertEquals(parseLauncherArgs(["--port=8765"]).port, 8765);
  assertEquals(parseLauncherArgs(["--no-open"]).open, false);
  assertThrows(() => parseLauncherArgs(["--port", "zero"]), Error, "--port");
  assertThrows(() => parseLauncherArgs(["--bogus"]), Error, "--bogus");
});

Deno.test("yurt-playground --version names the release train and what it pins", async () => {
  const pins = JSON.parse(
    await Deno.readTextFile(
      new URL("../artifacts/pins.json", import.meta.url),
    ),
  );
  const text = launcherVersion();
  assertStringIncludes(text, `yurt-playground ${pins.train}`);
  assertStringIncludes(text, pins.kernelWasm.release);
  assertStringIncludes(text, pins.image.release);
  assertStringIncludes(text, pins.desktopHost.release);
});

Deno.test("the desktop server binds the port it is given", async () => {
  const dist = await Deno.makeTempDir();
  await Deno.writeTextFile(join(dist, "index.html"), "<!doctype html>hi");
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  const server = startDesktopServer(dist, undefined, { port });
  try {
    assertEquals(server.url, `http://127.0.0.1:${port}/`);
    const response = await fetch(server.url);
    assertEquals(response.status, 200);
    await response.body?.cancel();
  } finally {
    await server.shutdown();
  }
});

Deno.test("the desktop launch hooks start the kernel as a host session and poll its file through /api", async () => {
  // yurt-playground#82: the kernel is a process of the page's own, not a
  // job typed into the user's shell; a restart sees the previous one out.
  const calls: { path: string; method: string; body?: unknown }[] = [];
  const files = new Map<string, Uint8Array>();
  // The previous kernel's session: complete only after the stop's SIGKILL
  // has landed, which takes a poll or two; a close before that is a 409.
  let pollsUntilDead = 2;
  let lastSessionId = "";
  const fetchApi: typeof fetch = (input, rawInit) => {
    const init = rawInit as RequestInit | undefined;
    const url = new URL(String(input), "http://127.0.0.1:1");
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== "Bearer t0k3n") {
      return Promise.resolve(new Response("", { status: 401 }));
    }
    calls.push({
      path: url.pathname + url.search,
      method,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (url.pathname === "/api/sessions" && method === "POST") {
      lastSessionId = `s${calls.length}`;
      return Promise.resolve(
        Response.json({ id: lastSessionId, pid: 40 }, { status: 201 }),
      );
    }
    if (url.pathname.startsWith("/api/sessions/") && method === "GET") {
      pollsUntilDead--;
      return Promise.resolve(Response.json({ complete: pollsUntilDead <= 0 }));
    }
    if (url.pathname.startsWith("/api/sessions/") && method === "DELETE") {
      if (pollsUntilDead > 0) {
        return Promise.resolve(
          Response.json({ error: "still running", code: "Conflict" }, {
            status: 409,
          }),
        );
      }
      return Promise.resolve(Response.json({ exitCode: 137 }));
    }
    const target = url.searchParams.get("path") ?? "";
    if (url.pathname === "/api/fs/stat") {
      const bytes = files.get(target);
      if (bytes === undefined) {
        return Promise.resolve(
          Response.json({ error: target, code: "NotFound" }, { status: 404 }),
        );
      }
      return Promise.resolve(Response.json({ size: bytes.byteLength }));
    }
    if (url.pathname === "/api/fs/content") {
      const bytes = files.get(target);
      if (bytes === undefined) {
        return Promise.resolve(
          Response.json({ error: "no such file", code: "NotFound" }, {
            status: 404,
          }),
        );
      }
      return Promise.resolve(new Response(bytes as BodyInit));
    }
    return Promise.resolve(
      Response.json({ error: "nope", code: "NoSuchRoute" }, { status: 404 }),
    );
  };
  let contentStatus: number | undefined;
  const contentGate: typeof fetch = (input, init) => {
    const url = new URL(String(input), "http://127.0.0.1:1");
    if (url.pathname === "/api/fs/content" && contentStatus !== undefined) {
      return Promise.resolve(
        Response.json({ error: "busy", code: "TooManyExecutions" }, {
          status: contentStatus,
        }),
      );
    }
    return fetchApi(input, init);
  };
  const hooks = nativeLaunchHooks("t0k3n", contentGate, { pollMs: 1 });
  await hooks.spawn("echo $$ > /tmp/pid; exec python3 -m ipykernel_launcher");
  assertEquals(calls.map((c) => `${c.method} ${c.path}`), [
    "POST /api/sessions",
  ]);
  assertEquals(calls[0].body, {
    command: "echo $$ > /tmp/pid; exec python3 -m ipykernel_launcher",
  });
  // Not there yet is `undefined` from a stat alone -- no read, so no guest
  // process for a poll that comes up empty; then a stat and the bytes.
  assertEquals(await hooks.readFile("/tmp/conn.json"), undefined);
  assertEquals(calls.at(-1)?.path, "/api/fs/stat?path=%2Ftmp%2Fconn.json");
  files.set("/tmp/conn.json", new Uint8Array([123, 125]));
  assertEquals(
    await hooks.readFile("/tmp/conn.json"),
    new Uint8Array([123, 125]),
  );
  assertEquals(calls.slice(-2).map((c) => c.path), [
    "/api/fs/stat?path=%2Ftmp%2Fconn.json",
    "/api/fs/content?path=%2Ftmp%2Fconn.json",
  ]);
  // The read is an execution: no slot (429) is "not yet", not a failure.
  contentStatus = 429;
  assertEquals(await hooks.readFile("/tmp/conn.json"), undefined);
  contentStatus = undefined;
  // A restart's spawn sees the previous kernel's session out first: it
  // polls until the process is gone, then closes, then starts the next.
  const before = calls.length;
  await hooks.spawn("exec python3 -m ipykernel_launcher");
  assertEquals(calls.slice(before).map((c) => `${c.method} ${c.path}`), [
    "GET /api/sessions/s1",
    "GET /api/sessions/s1",
    "DELETE /api/sessions/s1",
    "POST /api/sessions",
  ]);
  // A close that fails leaves the restart failed and the session still
  // remembered: the next spawn closes it, never starts a second kernel
  // on the same ports beside it.
  pollsUntilDead = 1000;
  const failing = nativeLaunchHooks("t0k3n", fetchApi, {
    pollMs: 1,
    closeWaitMs: 5,
  });
  await failing.spawn("first");
  const firstId = lastSessionId;
  let refused: Error | undefined;
  try {
    await failing.spawn("second");
  } catch (error) {
    refused = error as Error;
  }
  assertEquals(refused?.message.includes("still running"), true);
  assertEquals(
    calls.filter((c) => c.method === "POST").length,
    3,
    "the second kernel was not started",
  );
  pollsUntilDead = 1;
  await failing.spawn("second");
  assertEquals(calls.slice(-3).map((c) => `${c.method} ${c.path}`), [
    `GET /api/sessions/${firstId}`,
    `DELETE /api/sessions/${firstId}`,
    "POST /api/sessions",
  ]);
});

// The desktop release job (.github/workflows/release-desktop.yml) checks out
// this repository alone: `deno compile scripts/desktop.ts` type-checks its
// whole graph and the app acceptance runs tests/desktop_e2e.ts, so neither
// may reach into ../yurtos-kernel, even for a type (run 41202812144 failed
// both jobs with TS2307 on the kernel host's mod.ts).
for (const entry of ["scripts/desktop.ts", "tests/desktop_e2e.ts"]) {
  Deno.test(`${entry} imports nothing outside this repository`, async () => {
    const repo = dirname(dirname(fileURLToPath(import.meta.url)));
    const { success, stdout, stderr } = await new Deno.Command(
      Deno.execPath(),
      { args: ["info", "--json", entry], cwd: repo },
    ).output();
    assertEquals(success, true, new TextDecoder().decode(stderr));
    const graph = JSON.parse(new TextDecoder().decode(stdout)) as {
      modules: { specifier: string }[];
    };
    const outside = graph.modules
      .map((module) => module.specifier)
      .filter((specifier) => specifier.startsWith("file:"))
      .map((specifier) => fileURLToPath(specifier))
      .filter((path) => !path.startsWith(repo + "/"));
    assertEquals(outside, []);
  });
}
