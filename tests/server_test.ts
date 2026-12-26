import { assert, assertEquals, assertRejects } from "@std/assert";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { createAccess, SESSION_MS } from "../server/access.ts";
import {
  newCode,
  readSettings,
  type Settings,
  SettingsError,
} from "../server/config.ts";
import { createLog, LIMITED_PER_MINUTE } from "../server/log.ts";
import {
  createServer,
  recordIndex,
  type ServerOptions,
} from "../server/server.ts";
import { cspSources } from "../src/csp.ts";
import { sha256Hex } from "../src/integrity.ts";
import { IMAGE_PART_BYTES } from "../src/image_parts.ts";
import { networkOf } from "../src/network_config.ts";

const ORIGIN = "https://yurt.example.com";
const CODE = "0123456789abcdef0123456789abcdef";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir();
  try {
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** A certificate for localhost and its key, in `dir` under those names. */
async function certificate(dir: string, certName: string, keyName: string) {
  const made = await new Deno.Command("openssl", {
    args: "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes "
      .concat("-days 1 -subj /CN=localhost -addext basicConstraints=CA:FALSE ")
      .concat("-addext subjectAltName=DNS:localhost ")
      .concat(`-keyout ${keyName} -out ${certName}`).split(" "),
    cwd: dir,
    stderr: "null",
  }).output();
  assert(made.success, "openssl made no certificate");
  const [cert, key] = await Promise.all(
    [certName, keyName].map((name) => Deno.readTextFile(join(dir, name))),
  );
  return { cert, key };
}

/** A built site, as small as one can be. */
async function site(
  dir: string,
  others: Record<string, string> = {},
): Promise<string> {
  const dist = join(dir, "dist");
  const files: Record<string, string> = {
    "index.html": "<script>1</script>home",
    "page.js": "page",
    "worker_bootstrap.js": "bootstrap",
    "jupyter/lab/index.html": "lab",
    "jupyter/build/lab.js": "lab code",
    "config/network.json": '{"relay":"the build\'s"}',
    "playground.yurtimg.parts.json": "the site's parts",
    "playground.yurtimg.0": "the site's image",
    "integrity.json": JSON.stringify({
      commit: "c0ffee",
      files: {
        "page.js": "aa",
        "playground.yurtimg": "bb",
        "playground-slim.yurtimg": "cc",
      },
    }),
    "pins.json": JSON.stringify({
      train: "t",
      kernelWasm: { sha256: "dd" },
      image: { sha256: "bb" },
      browserImage: { sha256: "cc", chunkIndex: "ee" },
      snapshot: {},
      keptImageChunks: [],
    }),
    ...others,
  };
  for (const [path, text] of Object.entries(files)) {
    await Deno.mkdir(join(dist, path, ".."), { recursive: true });
    await Deno.writeTextFile(join(dist, path), text);
  }
  return dist;
}

type Ask = {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
};

/** A server on a small site, and a way to ask it with what a browser at
 * `origin` sends. */
async function testServer(
  dir: string,
  settings: Partial<Settings> = {},
  now?: () => number,
  others?: Record<string, string>,
  options: ServerOptions = {},
) {
  const origin = new URL(settings.origin ?? ORIGIN);
  const lines: string[] = [];
  const { handle, stop } = await createServer(
    { origin, code: CODE, packagesRepoId: "official", ...settings },
    await site(dir, others),
    { now, log: createLog((line) => lines.push(line), now), ...options },
  );
  const ask = (path: string, { method, headers, body }: Ask = {}) =>
    handle(
      new Request(new URL(path, origin), {
        method,
        headers: { host: origin.host, ...headers },
        body,
      }),
      "192.0.2.7",
    );
  const visit = (path: string, headers: Record<string, string> = {}) =>
    ask(path, { headers: { accept: "text/html,*/*;q=0.8", ...headers } });
  const send = (path: string, form: Record<string, string>, more = {}) =>
    ask(path, {
      method: "POST",
      headers: { origin: origin.origin, ...more },
      body: new URLSearchParams(form),
    });
  const signIn = async (code = CODE) =>
    cookieOf(await send("/signin", { code }));
  /** What was recorded, without the times, since this was last asked. */
  const record = () =>
    lines.splice(0).map((line) => {
      const { time, ...event } = JSON.parse(line);
      assert(!Number.isNaN(Date.parse(time)), line);
      return event;
    });
  return { ask, visit, send, signIn, record, handle, stop };
}

/** What the browser sends back of `response`'s cookie. */
const cookieOf = (response: Response) =>
  response.headers.get("set-cookie")!.split(";")[0];

Deno.test("server settings: each supported set-up starts", async () => {
  await withDir(async (dir) => {
    const file = async (name: string, text: string) => {
      await Deno.writeTextFile(join(dir, name), text);
      return join(dir, name);
    };
    const code = await file("code", `${newCode()}\n`);
    const tls = await certificate(dir, "cert", "key");
    const read = (env: Record<string, string>) =>
      readSettings({ PATH: "/bin", ...env }, dir);
    const local = await read({
      YURT_ORIGIN: "http://localhost:8080",
      YURT_ACCESS_CODE_FILE: code,
    });
    assertEquals(local.origin.host, "localhost:8080");
    assertEquals(local.code?.length, 32, "without the file's last newline");
    assertEquals([local.tls, local.image], [undefined, undefined]);
    // Other blocks before the ones that count, as some tools write them.
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    }).privateKey;
    const both = await file("both", `${tls.key}${tls.cert}`);
    const combined = await read({
      YURT_ORIGIN: ORIGIN,
      YURT_ACCESS: "open",
      YURT_TLS_CERT: both,
      YURT_TLS_KEY: await file("last", `${tls.cert}${tls.key}${rsa}`),
    });
    assertEquals(combined.tls?.cert, `${tls.key}${tls.cert}`, "whole");
    // Alone, or Deno could pick another key of the file's.
    assertEquals(combined.tls?.key, tls.key.trim());
    const image = await file("image.yurtimg", "an image");
    assertEquals(
      await read({
        YURT_ORIGIN: `${ORIGIN}/`,
        YURT_ACCESS: "open",
        YURT_TLS_CERT: join(dir, "cert"),
        YURT_TLS_KEY: join(dir, "key"),
      }),
      {
        origin: new URL(ORIGIN),
        code: undefined,
        tls: { ...tls, key: tls.key.trim() },
        image,
        packages: undefined,
        packagesRepoId: "official",
        relay: undefined,
      },
    );
    const open = { YURT_ORIGIN: ORIGIN, YURT_ACCESS: "open" };
    const passedOn = await read({
      ...open,
      YURT_PACKAGES: "yurt",
      YURT_PACKAGES_REPO_ID: "corp",
    });
    assertEquals(passedOn.packages, { from: undefined });
    assertEquals(passedOn.packagesRepoId, "corp");
    await Deno.mkdir(join(dir, "packages"));
    await file("packages/index.json", '{"expires_at":"2026-12-30T00:00:00Z"}');
    assertEquals((await read(open)).packages, {
      from: { dir: join(dir, "packages") },
    });
    const { relay } = await read({
      ...open,
      YURT_RELAY_ALLOW: "*.corp.example,a.example",
      YURT_RELAY_PORTS: "443",
      YURT_RELAY_PRIVATE_NETS: "10.0.0.0/8",
      YURT_RELAY_PRIVATE_NAMES: "git.corp.example",
    });
    assertEquals([...relay!.reach.ports], [443]);
    assert(relay!.reach.address("10.1.2.3"));
    assert(relay!.reach.names!.answer("git.corp.example", "10.1.2.3"));
    assert(!relay!.reach.names!.answer("a.example", "10.1.2.3"));
    assert((await read({ ...open, YURT_RELAY_ALLOW: "*" })).relay);
  });
  assert(newCode() !== newCode());
});

Deno.test("server settings: whatever is wrong stops the start and is named", async () => {
  await withDir(async (dir) => {
    const good = join(dir, "good");
    const short = join(dir, "short");
    const long = join(dir, "long");
    const two = join(dir, "two");
    await Deno.writeTextFile(long, "x".repeat(1025));
    const euros = join(dir, "euros");
    await Deno.writeTextFile(euros, "€".repeat(1024));
    await Deno.writeTextFile(good, CODE);
    await Deno.writeTextFile(short, CODE.slice(1));
    await Deno.writeTextFile(two, `${CODE}\n${CODE}`);
    await certificate(dir, "cert", "key");
    await certificate(dir, "cert2", "key2");
    const base = { YURT_ORIGIN: ORIGIN, YURT_ACCESS_CODE_FILE: good };
    const cases: [string, Record<string, string | undefined>][] = [
      ["YURT_ORIGIN is not set", { YURT_ORIGIN: undefined }],
      ["YURT_ORIGIN is empty", { YURT_ORIGIN: "" }],
      ["YURT_ORIGIN is not an address", { YURT_ORIGIN: "yurt.example.com" }],
      ["YURT_ORIGIN is not an address", { YURT_ORIGIN: `${ORIGIN}/path` }],
      ["YURT_ORIGIN is not an address", { YURT_ORIGIN: "ftp://a.example" }],
      ["YURT_ORIGIN is not an address", { YURT_ORIGIN: "https://u@a.example" }],
      ["only over https", { YURT_ORIGIN: "http://yurt.example.com" }],
      ["YURT_ACCESS_CODE_FILE is not set", {
        YURT_ACCESS_CODE_FILE: undefined,
      }],
      ["do not go together", { YURT_ACCESS: "open" }],
      ['only be "open"', { YURT_ACCESS: "closed" }],
      ["32 to 1024 ASCII characters", { YURT_ACCESS_CODE_FILE: short }],
      ["32 to 1024 ASCII characters", { YURT_ACCESS_CODE_FILE: long }],
      ["one code", { YURT_ACCESS_CODE_FILE: two }],
      ["one code", { YURT_ACCESS_CODE_FILE: euros }],
      ["YURT_ACCESS_CODE_FILE names no file", {
        YURT_ACCESS_CODE_FILE: join(dir, "none"),
      }],
      // The secret itself, in place of its file's name.
      ["YURT_ACCESS_CODE_FILE names no file", { YURT_ACCESS_CODE_FILE: CODE }],
      ["YURT_ACCESS_CODE_FILE names a file that cannot be read", {
        YURT_ACCESS_CODE_FILE: dir,
      }],
      ["go together", { YURT_TLS_CERT: good }],
      ["go together", { YURT_TLS_KEY: good }],
      ["YURT_TLS_KEY names no file", {
        YURT_TLS_CERT: good,
        YURT_TLS_KEY: `-----BEGIN PRIVATE KEY-----\n${CODE}`,
      }],
      ["YURT_ORIGIN is http", {
        YURT_ORIGIN: "http://localhost",
        YURT_TLS_CERT: join(dir, "cert"),
        YURT_TLS_KEY: join(dir, "key"),
      }],
      ...[["cert", "key2"], ["key", "cert"], ["good", "key"], ["cert", "good"]]
        .map(([cert, key]): [string, Record<string, string>] => [
          "do not hold a certificate and its key",
          { YURT_TLS_CERT: join(dir, cert), YURT_TLS_KEY: join(dir, key) },
        ]),
      ["YURT_RELAY_PRIVATE_NETS is empty", {
        YURT_RELAY_ALLOW: "*",
        YURT_RELAY_PRIVATE_NETS: " ",
      }],
      ["YURT_PASSWORD is not a setting", { YURT_PASSWORD: "x" }],
      ['YURT_PACKAGES can only be "yurt"', { YURT_PACKAGES: "https://a" }],
      ["YURT_PACKAGES_REPO_ID is not", { YURT_PACKAGES_REPO_ID: "../a" }],
      ["YURT_RELAY_ALLOW is not set", { YURT_RELAY_PORTS: "443" }],
      ["YURT_RELAY_ALLOW is not set", {
        YURT_RELAY_PRIVATE_NETS: "10.0.0.0/8",
      }],
      ["YURT_RELAY_ALLOW is not set", { YURT_RELAY_PRIVATE_NAMES: "a.b" }],
      ["not a name or *.suffix: a b", { YURT_RELAY_ALLOW: "a.example,a b" }],
      ["not a name or *.suffix: a b", { YURT_RELAY_ALLOW: "a\nb" }],
      ["not a port: 0", { YURT_RELAY_ALLOW: "*", YURT_RELAY_PORTS: "443,0" }],
      ["not an IPv4 network", {
        YURT_RELAY_ALLOW: "*",
        YURT_RELAY_PRIVATE_NETS: "10.0.0.1/8",
      }],
      ["private networks without private names", {
        YURT_RELAY_ALLOW: "a.example",
        YURT_RELAY_PRIVATE_NETS: "10.0.0.0/8",
      }],
      ["private names without private networks", {
        YURT_RELAY_ALLOW: "a.example",
        YURT_RELAY_PRIVATE_NAMES: "a.example",
      }],
      ["a private name that is not an allowed one", {
        YURT_RELAY_ALLOW: "a.example",
        YURT_RELAY_PRIVATE_NETS: "10.0.0.0/8",
        YURT_RELAY_PRIVATE_NAMES: "b.example",
      }],
    ];
    const read = (env: Record<string, string | undefined>) =>
      readSettings(
        Object.fromEntries(
          Object.entries({ ...base, ...env }).filter(([, v]) =>
            v !== undefined
          ),
        ) as Record<string, string>,
        dir,
      );
    await read({});
    for (const [why, env] of cases) {
      const error = await assertRejects(() => read(env), SettingsError, why);
      assert(!error.message.includes(CODE.slice(1)), "quotes the code");
      assert(!error.message.includes("\n"), "is one line");
    }
    await Deno.writeTextFile(join(dir, "image.yurtimg"), "");
    await assertRejects(() => read({}), SettingsError, "is empty");
    await Deno.remove(join(dir, "image.yurtimg"));
    await Deno.mkdir(join(dir, "image.yurtimg"));
    await assertRejects(() => read({}), SettingsError, "is not a file");
    await Deno.remove(join(dir, "image.yurtimg"));
    await Deno.mkdir(join(dir, "packages"));
    for (const index of [undefined, "{}", "no JSON"]) {
      if (index !== undefined) {
        await Deno.writeTextFile(join(dir, "packages/index.json"), index);
      }
      await assertRejects(() => read({}), SettingsError, "holds no index.json");
    }
    // Its index leads elsewhere, where no request for it is followed.
    const index = join(dir, "packages/index.json");
    await Deno.writeTextFile(join(dir, "index"), '{"expires_at":"2026-12-30"}');
    await Deno.remove(index);
    await Deno.symlink(join(dir, "index"), index);
    await assertRejects(() => read({}), SettingsError, "holds no index.json");
    await assertRejects(
      () => read({ YURT_PACKAGES: "yurt" }),
      SettingsError,
      "do not go together",
    );
  });
});

Deno.test("server: three public routes, and a session for all the others", async () => {
  await withDir(async (dir) => {
    let t = Date.now();
    const { ask, visit, signIn } = await testServer(dir, {}, () => t);
    const other = await testServer(dir);
    const open = ["/healthz", "/worker_bootstrap.js", "/signin"];
    const closed = [
      "/",
      "/page.js",
      "/pins.json",
      "/session",
      "/signout",
      "/config/network.json",
      "/config/packages.json",
      "/jupyter/lab/index.html",
      "/nothing/here",
    ];
    for (const path of open) {
      const response = await ask(path);
      assertEquals(response.status, 200, path);
      await response.body?.cancel();
    }
    const good = await signIn();
    const [name, value] = good.split("=");
    const [id, expires, mac] = value.split(".");
    const later = Number(expires) + 1;
    const bad = {
      none: "",
      "a later end": `${name}=${id}.${later}.${mac}`,
      "another id": `${name}=${"A".repeat(22)}.${expires}.${mac}`,
      "no signature": `${name}=${id}.${expires}.`,
      "another server's": await other.signIn(),
      "another name": `x${good}`,
    };
    for (const path of closed) {
      for (const [what, cookie] of Object.entries(bad)) {
        const response = await ask(path, { headers: { cookie } });
        assertEquals(response.status, 401, `${path}, ${what}`);
        const page = await visit(path, { cookie });
        assertEquals(page.status, 303, `${path}, ${what}`);
        assertEquals(
          page.headers.get("location"),
          `${ORIGIN}/signin?return=${encodeURIComponent(path)}`,
        );
      }
      const response = await ask(path, {
        headers: { cookie: `a=b; ${name}=junk; ${good}` },
      });
      assertEquals(response.status, path === "/nothing/here" ? 404 : 200, path);
      assert(
        /private|no-store/.test(response.headers.get("cache-control") ?? ""),
        path,
      );
      await response.body?.cancel();
    }
    t += SESSION_MS;
    assertEquals((await ask("/", { headers: { cookie: good } })).status, 401);
  });
});

Deno.test("server: the code signs in, once per session, and goes back where it was", async () => {
  await withDir(async (dir) => {
    const { ask, visit, send, signIn } = await testServer(dir);
    const form = await visit("/signin?return=%2Fa%3Fb%3D%22%3E%3Cscript%3E");
    const html = await form.text();
    assert(!html.includes("<script>"), html);
    const policy = form.headers.get("content-security-policy")!;
    assertEquals(cspSources(policy, "form-action"), ["'self'"]);
    assertEquals(cspSources(policy, "frame-ancestors"), ["'none'"]);
    const wrong = await Promise.all(
      Array.from({ length: 50 }, () => send("/signin", { code: `${CODE}x` })),
    );
    for (const response of wrong) {
      assertEquals(response.status, 403);
      assertEquals(response.headers.get("set-cookie"), null);
    }
    const right = await send("/signin", { code: `${CODE}\n`, return: "/a?b" });
    assertEquals(right.status, 303);
    assertEquals(right.headers.get("location"), `${ORIGIN}/a?b`);
    const [cookie, ...attributes] = right.headers.get("set-cookie")!
      .split("; ");
    assert(cookie.startsWith("__Host-"), cookie);
    assertEquals(attributes.sort(), [
      "HttpOnly",
      "Max-Age=43200",
      "Path=/",
      "SameSite=Lax",
      "Secure",
    ]);
    assert(await signIn() !== cookie, "another session each time");
    for (
      const [to, goes] of [
        ["https://evil.example/", "/"],
        ["//evil.example", "/"],
        ["/\\evil.example", "/"],
        ["javascript:alert(1)", "/"],
        ["https://", "/"],
        // On this server, however it looks.
        ["/.//evil.example", "//evil.example"],
      ]
    ) {
      const response = await send("/signin", { code: CODE, return: to });
      assertEquals(response.headers.get("location"), `${ORIGIN}${goes}`, to);
      const again = await visit(`/signin?return=${encodeURIComponent(to)}`, {
        cookie,
      });
      assertEquals(again.headers.get("location"), `${ORIGIN}${goes}`, to);
    }
    // Another site's form, and one too long to be one.
    for (const origin of ["https://evil.example", "null"]) {
      const response = await send("/signin", { code: CODE }, { origin });
      assertEquals(response.status, 403);
      assertEquals(response.headers.get("set-cookie"), null);
    }
    const long = await send("/signin", { code: CODE, x: "x".repeat(9000) });
    assertEquals(long.status, 413);
    const post = await ask("/page.js", { method: "POST", headers: { cookie } });
    assertEquals([post.status, post.headers.get("allow")], [405, "GET, HEAD"]);
  });
});

Deno.test("server: signing out ends the session for every copy of its cookie", async () => {
  await withDir(async (dir) => {
    const { ask, send, signIn } = await testServer(dir);
    const [mine, other] = [await signIn(), await signIn()];
    const works = async (cookie: string) =>
      (await ask("/session", { headers: { cookie } })).status === 200;
    // A link leads to a page that asks; another site's form does nothing.
    await ask("/signout", { headers: { cookie: mine } });
    const theirs = { cookie: mine, origin: "https://evil.example" };
    assertEquals((await send("/signout", {}, theirs)).status, 403);
    assertEquals(await works(mine), true);
    const out = await send("/signout", {}, { cookie: mine });
    assertEquals(out.status, 200);
    assert(out.headers.get("set-cookie")!.includes("; Max-Age=0;"));
    assertEquals([await works(mine), await works(other)], [false, true]);
  });
});

Deno.test("server: a session signed out is remembered until it would have ended", () => {
  let t = 1_000_000;
  const access = createAccess({ origin: new URL(ORIGIN), now: () => t });
  const session = (cookie: string) =>
    access.session(new Request(ORIGIN, { headers: { cookie } }));
  const first = access.signIn().cookie.split(";")[0];
  t += 1000;
  const second = access.signIn().cookie.split(";")[0];
  access.signOut(session(first)!);
  t += SESSION_MS - 1001;
  access.signOut(session(second)!);
  assertEquals([session(first), session(second)], [undefined, undefined]);
  t += 1;
  access.signOut({ id: "x", expires: t });
  assertEquals([session(first), session(second)], [undefined, undefined]);
});

Deno.test("server: open to all, a visit gets a session and keeps it", async () => {
  await withDir(async (dir) => {
    const { ask, visit } = await testServer(dir, {
      origin: new URL("http://localhost:8080"),
      code: undefined,
    });
    assertEquals((await ask("/page.js")).status, 401);
    const first = await visit("/?x=1");
    const signIn = await visit(first.headers.get("location")!);
    assertEquals(signIn.status, 303);
    assertEquals(signIn.headers.get("location"), "http://localhost:8080/?x=1");
    const cookie = cookieOf(signIn);
    assert(!signIn.headers.get("set-cookie")!.includes("Secure"));
    assert(cookie.startsWith("yurt-session="), cookie);
    const home = await visit("/?x=1", { cookie });
    assertEquals([home.status, home.headers.get("set-cookie")], [200, null]);
    await home.text();
  });
});

Deno.test("server: only its own name is answered", async () => {
  await withDir(async (dir) => {
    const { ask } = await testServer(dir, { code: undefined });
    for (const path of ["/", "/signin", "/worker_bootstrap.js", "/session"]) {
      for (
        const [url, host] of [
          [path, "evil.example"],
          [path, "yurt.example.com:8443"],
          [`https://evil.example${path}`, "yurt.example.com"],
        ]
      ) {
        const response = await ask(url, { headers: { host } });
        assertEquals(response.status, 421, `${url} for ${host}`);
      }
    }
    const plain = await ask("/worker_bootstrap.js", {
      headers: { host: "yurt.example.com:443" },
    });
    assertEquals(plain.status, 200, "with its scheme's own port");
    await plain.body?.cancel();
    const health = await ask("/healthz", { headers: { host: "10.0.0.1" } });
    assertEquals(health.status, 200);
  });
});

Deno.test("server: every page keeps to this server and is isolated", async () => {
  await withDir(async (dir) => {
    const { ask, signIn } = await testServer(dir);
    const cookie = await signIn();
    for (
      const path of [
        "/",
        "/page.js",
        "/jupyter/lab/",
        "/none",
        "/session",
        "/signout",
        "/signin?return=//",
      ]
    ) {
      const response = await ask(path, { headers: { cookie } });
      const { headers } = response;
      assertEquals(headers.get("cross-origin-opener-policy"), "same-origin");
      assertEquals(headers.get("cross-origin-embedder-policy"), "require-corp");
      const policy = headers.get("content-security-policy")!;
      if (path !== "/signout") {
        assertEquals(cspSources(policy, "connect-src"), ["'self'"], path);
      }
      assert(!/https?:/.test(policy), path);
      await response.body?.cancel();
    }
    // Whatever the files say, the server says whether it has a relay.
    const network = await ask("/config/network.json", { headers: { cookie } });
    assertEquals((await network.json()).relay, null);
  });
});

Deno.test("server: a file the browser has is not sent again, until a restart", async () => {
  await withDir(async (dir) => {
    const { ask, signIn } = await testServer(dir);
    const cookie = await signIn();
    const get = (path: string, tag?: string) =>
      ask(path, {
        headers: { cookie, ...(tag ? { "if-none-match": tag } : {}) },
      });
    for (const path of ["/", "/page.js", "/pins.json"]) {
      const first = await get(path);
      const tag = first.headers.get("etag")!;
      await first.text();
      // A proxy that compresses marks the tag as weak.
      for (const known of [tag, `W/${tag}`]) {
        const again = await get(path, known);
        assertEquals([again.status, await again.text()], [304, ""], path);
        // The browser keeps the page's own policy, with its scripts' hashes.
        assertEquals(again.headers.get("content-security-policy"), null);
        assertEquals(again.headers.get("cache-control"), "private, no-cache");
      }
      const other = await get(path, '"another"');
      assertEquals(other.status, 200);
      await other.text();
      assertEquals(
        (await ask(path, { headers: { "if-none-match": tag } })).status,
        401,
        "not without a session",
      );
      const restarted = await testServer(dir);
      const after = await restarted.ask(path, {
        headers: { cookie: await restarted.signIn(), "if-none-match": tag },
      });
      assertEquals(after.status, 200);
      await after.text();
    }
    const page = await get("/page.js");
    await page.body?.cancel();
    const tag = page.headers.get("etag")!;
    // What is not a file is no copy the browser has.
    assertEquals((await get("/none", tag)).status, 404);
    for (const path of ["/session", "/signout", "/none"]) {
      const response = await get(path);
      assertEquals(response.headers.get("etag"), null, path);
      await response.text();
    }
  });
});

Deno.test("server: a page can tell whose session and which settings it has", async () => {
  await withDir(async (dir) => {
    const about = async (server: Awaited<ReturnType<typeof testServer>>) => {
      const cookie = await server.signIn();
      const { id, settings } =
        await (await server.ask("/session", { headers: { cookie } })).json();
      assert(cookie.includes(`=${id}.`), cookie);
      return settings;
    };
    const images = ["one", "two"].map((name) => join(dir, name));
    for (const path of images) await Deno.writeTextFile(path, path);
    const stock = await about(await testServer(dir));
    const own = await about(await testServer(dir, { image: images[0] }));
    const other = await about(await testServer(dir, { image: images[1] }));
    assertEquals(new Set([stock, own, other]).size, 3);
    assertEquals(await about(await testServer(dir)), stock, "after a restart");
    // Another train.
    const later = await testServer(dir, {}, undefined, { "pins.json": "{}" });
    assert(await about(later) !== stock);
  });
});

Deno.test("server: an own image is served as the site's would be, and what goes with the site's is not", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "own.yurtimg");
    const bytes = new Uint8Array(IMAGE_PART_BYTES + 5).map((_, i) => i % 251);
    await Deno.writeFile(path, bytes);
    const stock = await testServer(dir);
    const own = await testServer(dir, { image: path });
    const from = async (server: typeof own) => {
      const cookie = await server.signIn();
      return {
        json: async (path: string) =>
          (await server.ask(path, { headers: { cookie } })).json(),
        bytes: async (path: string) =>
          (await server.ask(path, { headers: { cookie } })).bytes(),
        visit: (path: string) => server.visit(path, { cookie }),
        ask: (path: string) => server.ask(path, { headers: { cookie } }),
      };
    };
    const [a, b] = [await from(stock), await from(own)];
    const sha256 = await sha256Hex(bytes);
    const pins = await b.json("/pins.json");
    assertEquals(Object.keys(pins).sort(), ["image", "kernelWasm"]);
    assertEquals(pins.image.sha256, sha256);
    assertEquals(await b.json("/integrity.json"), {
      commit: "c0ffee",
      files: { "page.js": "aa", "playground.yurtimg": sha256 },
    });
    const list = await b.json("/playground.yurtimg.parts.json");
    assertEquals([list.size, list.parts.length], [bytes.length, 2]);
    const parts = [
      await b.bytes("/playground.yurtimg.0"),
      await b.bytes("/playground.yurtimg.1"),
    ];
    assertEquals(parts.map((p) => p.length), [IMAGE_PART_BYTES, 5]);
    assertEquals(
      await sha256Hex(new Uint8Array([...parts[0], ...parts[1]])),
      sha256,
    );
    const past = await b.ask("/playground.yurtimg.2");
    assertEquals(past.status, 404);
    // However the path is spelled, never the site's own image's.
    for (const path of ["/pins%2Ejson", "/%70ins.json"]) {
      assertEquals((await b.json(path)).image.sha256, sha256, path);
    }
    for (
      const path of [
        "/.//pins.json",
        "/%2E%2Fpins.json",
        "/pins.json%2F%2E",
        "/jupyter/lab%2F",
        "/pins.json/",
        "/pins.json/%2E",
        "/jupyter%2flab/index.html",
        "/%",
      ]
    ) {
      assertEquals((await b.ask(path)).status, 404, path);
    }
    const cookie = await own.signIn();
    const page = await own.ask("/page.js", { headers: { cookie } });
    await page.body?.cancel();
    const tag = page.headers.get("etag")!;
    const known = await own.visit("/jupyter/lab/index.html", {
      cookie,
      "if-none-match": tag,
    });
    assertEquals(known.status, 404, "though the browser has the site's");
    const head = await own.ask("/jupyter/lab/index.html", {
      method: "HEAD",
      headers: { cookie, accept: "text/html" },
    });
    assertEquals(head.status, 404, "as a GET is answered");
    // The stock image's own files and pages, with it and without.
    assertEquals((await a.json("/pins.json")).train, "t");
    const lab = [
      await a.visit("/jupyter/lab/index.html"),
      await b.visit("/jupyter/lab/index.html"),
    ];
    assertEquals(lab.map((page) => page.status), [200, 404]);
    assert((await lab[1].text()).includes("an image of its own"));
    await lab[0].text();
    assert(
      (await a.json("/session")).settings !==
        (await b.json("/session")).settings,
    );
    const corp = await from(await testServer(dir, { packagesRepoId: "corp" }));
    assertEquals(await corp.json("/config/packages.json"), { repoId: "corp" });
    assert(
      (await a.json("/session")).settings !==
        (await corp.json("/session")).settings,
    );
    // Another image in the same place.
    await Deno.writeFile(path, bytes.subarray(1));
    const other = await from(await testServer(dir, { image: path }));
    assert(
      (await b.json("/session")).settings !==
        (await other.json("/session")).settings,
    );
  });
});

Deno.test("server: a request without an address is refused", async () => {
  await withDir(async (dir) => {
    let handle = (_: Request) => Promise.resolve(new Response());
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      (request) => handle(request),
    );
    const { port } = server.addr;
    const origin = new URL(`http://127.0.0.1:${port}`);
    ({ handle } = await createServer(
      { origin, code: CODE, packagesRepoId: "official" },
      await site(dir),
      { log: createLog(() => {}) },
    ));
    using conn = await Deno.connect({ hostname: "127.0.0.1", port });
    await conn.write(
      new TextEncoder().encode(
        "GET / HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n",
      ),
    );
    const answer = await new Response(conn.readable).text();
    assert(answer.startsWith("HTTP/1.1 421"), answer.slice(0, 200));
    await server.shutdown();
  });
});

Deno.test("server: over https, as a browser asks it", async () => {
  await withDir(async (dir) => {
    const { cert, key } = await certificate(dir, "cert", "key");
    let handle = (_: Request) => Promise.resolve(new Response());
    const server = Deno.serve({
      port: 0,
      hostname: "127.0.0.1",
      cert,
      key,
      onListen: () => {},
    }, (request) => handle(request));
    const origin = new URL(`https://localhost:${server.addr.port}`);
    ({ handle } = await createServer(
      { origin, code: CODE, packagesRepoId: "official" },
      await site(dir),
      { log: createLog(() => {}) },
    ));
    // HTTP/2, which names the host outside the headers, and HTTP/1.1.
    for (const http2 of [true, false]) {
      using client = Deno.createHttpClient({ caCerts: [cert], http2 });
      const signIn = await fetch(new URL("/signin", origin), {
        client,
        method: "POST",
        headers: { origin: origin.origin },
        body: new URLSearchParams({ code: CODE }),
        redirect: "manual",
      });
      assertEquals(signIn.status, 303, `http2: ${http2}`);
      await signIn.body?.cancel();
      const home = await fetch(origin, {
        client,
        headers: { cookie: cookieOf(signIn) },
      });
      assertEquals(home.status, 200, `http2: ${http2}`);
      assert((await home.text()).endsWith("home"));
    }
    await server.shutdown();
  });
});

Deno.test("server: packages from a mounted copy, and nothing else that is there", async () => {
  await withDir(async (dir) => {
    const repo = join(dir, "packages");
    const files: Record<string, string> = {
      "index.json": '{"expires_at":"2026-12-01T00:00:00Z"}',
      "index.json.bundle": "signature",
      [`index-bundles/${"ab12".repeat(16)}.bundle`]: "signature by hash",
      "packages/zlib.json": "zlib",
      [`packages/by-hash/${"ab12".repeat(16)}.json`]: "by hash",
      "artifacts/a/1.2+b~3/a-1.2+b~3-1.yurtpkg": "archive",
      "artifacts/a/1.2+b~3/a-1.2+b~3-1.yurtpkg.bundle": "its signature",
      ".git/config": "a token",
      "notes.txt": "text",
      "packages/.hidden.json": "hidden",
      "packages/zlib.json.bundle": "not signed alone",
      "packages/by-hash/zlib.json": "a copy",
      "index-bundles/zlib.bundle": "not under a sha256",
      [`index-bundles/${"ab12".repeat(16)}.json`]: "not a bundle",
    };
    for (const [path, text] of Object.entries(files)) {
      await Deno.mkdir(join(repo, path, ".."), { recursive: true });
      await Deno.writeTextFile(join(repo, path), text);
    }
    await Deno.writeTextFile(join(dir, "code"), CODE);
    await Deno.symlink(join(dir, "code"), join(repo, "packages/code.json"));
    await Deno.symlink("zlib.json", join(repo, "packages/link.json"));
    await Deno.mkdir(join(repo, "packages/dir.json"));
    const own = await testServer(dir, { packages: { from: { dir: repo } } });
    const none = await testServer(dir);
    const cookie = await own.signIn();
    const session = cookie.split("=")[1].split(".")[0];
    const get = (path: string) => own.ask(path, { headers: { cookie } });
    own.record();
    const served = Object.keys(files).slice(0, 7);
    for (const path of [...served, "packages/link.json"]) {
      const response = await get(`/packages/${path}`);
      const text = files[path] ?? "zlib";
      assertEquals([response.status, await response.text()], [200, text], path);
      assertEquals(
        response.headers.get("content-length"),
        String(text.length),
        path,
      );
      assertEquals(own.record(), [
        {
          event: "package file",
          session,
          path,
          status: 200,
          size: text.length,
        },
      ]);
    }
    let refused = 0;
    for (
      const path of [
        ".git/config",
        "notes.txt",
        "packages/.hidden.json",
        "packages/code.json",
        "packages/zlib.json.bundle",
        "packages/by-hash/zlib.json",
        "index-bundles/zlib.bundle",
        `index-bundles/${"ab12".repeat(16)}.json`,
        "packages/dir.json",
        "packages/none.json",
        "packages/a/b.json",
        "",
        `packages/${"a".repeat(600)}.json`,
      ]
    ) {
      const response = await get(`/packages/${path}`);
      refused++;
      assertEquals(response.status, 404, path);
      await response.text();
      const [{ status, path: recorded }] = own.record();
      assertEquals([status, recorded], [404, path.slice(0, 512)]);
    }
    for (let i = 0; i < LIMITED_PER_MINUTE; i++) {
      await (await get("/packages/packages/none.json")).body?.cancel();
    }
    assertEquals(own.record().length, LIMITED_PER_MINUTE - refused);
    const second = await own.signIn();
    own.record();
    const theirs = await own.ask("/packages/packages/none.json", {
      headers: { cookie: second },
    });
    assertEquals([theirs.status, own.record().length], [404, 1]);
    assertEquals((await own.ask("/packages/index.json")).status, 401);
    const empty = await none.ask("/packages/index.json", {
      headers: { cookie: await none.signIn() },
    });
    assertEquals(empty.status, 404);
    // How long the copy lasts, whenever it was made.
    const lines: string[] = [];
    const log = createLog((line) => lines.push(line));
    await recordIndex(log, repo);
    await recordIndex(log, repo, true);
    const future = new Date(Date.now() + 60_000).toISOString();
    await Deno.writeTextFile(
      join(repo, "index.json"),
      JSON.stringify({ expires_at: future }),
    );
    await recordIndex(log, repo, true);
    assertEquals(lines.length, 2, "not of one that has not expired");
    const index = JSON.parse(lines[0]);
    assertEquals([index.expires, index.refused], [
      "2026-12-01T00:00:00.000Z",
      "2026-12-31T00:00:00.000Z",
    ]);
  });
});

Deno.test("server: Yurt's packages, passed on", async () => {
  await withDir(async (dir) => {
    const asked: [string, RequestInit | undefined][] = [];
    let answer: () => Response | Promise<Response> = () => new Response("x");
    const { ask, signIn } = await testServer(
      dir,
      { packages: { from: undefined } },
      undefined,
      undefined,
      {
        fetch: (url, init) => {
          asked.push([String(url), init]);
          return Promise.resolve().then(answer);
        },
      },
    );
    const cookie = await signIn();
    let size: string | null;
    const get = async (path: string) => {
      const response = await ask(`/packages/${path}`, { headers: { cookie } });
      size = response.headers.get("content-length");
      return [response.status, await response.text()];
    };
    const sized = (size: number | string, status = 200) => () =>
      new Response("bytes", {
        status,
        headers: { "content-length": String(size) },
      });
    const archive = "artifacts/a/1/a-1-1.yurtpkg";
    answer = sized(5);
    assertEquals(await get(archive), [200, "bytes"]);
    assertEquals(size!, "5");
    const [[url, init]] = asked.splice(0);
    assertEquals(
      url,
      `https://raw.githubusercontent.com/YurtOS/yurt-packages/main/${archive}`,
    );
    assertEquals(init?.redirect, "error");
    assertEquals(new Headers(init?.headers).get("accept-encoding"), "identity");
    for (
      const path of [
        "notes.txt",
        "packages/..%5C.json",
        "../other/index.json",
        `packages/${"a".repeat(600)}.json`,
      ]
    ) {
      assertEquals((await get(path))[0], 404, path);
    }
    assertEquals(asked, [], "only a repository's files are asked for");
    const mib = 1024 * 1024;
    answer = sized(5 * mib);
    assertEquals((await get(archive))[0], 200);
    assertEquals((await get("index.json"))[0], 502, "too long");
    answer = sized(257 * mib);
    assertEquals((await get(archive))[0], 502, "too long");
    answer = () => new Response("bytes");
    assertEquals((await get(archive))[0], 502, "without its length");
    answer = sized(5, 404);
    assertEquals((await get(archive))[0], 404);
    answer = () => {
      const failed = new ReadableStream({ start: (c) => c.error("reset") });
      return new Response(failed, { status: 404 });
    };
    assertEquals((await get(archive))[0], 404, "though its body failed");
    answer = sized(5, 429);
    assertEquals((await get(archive))[0], 502);
    answer = () => {
      throw new TypeError("a redirect");
    };
    assertEquals((await get(archive))[0], 502);
    // An upstream that never answers; its 30 seconds pass at once.
    const { setTimeout } = globalThis;
    globalThis.setTimeout = ((run: () => void, ms: number) =>
      setTimeout(run, ms === 30_000 ? 0 : ms)) as typeof setTimeout;
    try {
      let late: AbortSignal | null | undefined;
      answer = () => {
        late = asked.at(-1)![1]?.signal;
        return new Promise<Response>((_, reject) =>
          late!.addEventListener("abort", () =>
            reject(late!.reason))
        );
      };
      assertEquals((await get(archive))[0], 502);
      assert(late!.aborted);
    } finally {
      globalThis.setTimeout = setTimeout;
    }
  });
});

/** A server with a relay, on a port of its own, and what a tab does there. */
async function relayServer(
  dir: string,
  settings: Partial<Settings>,
  run: (server: {
    origin: string;
    signIn(): Promise<string>;
    ask(path: string, headers: Record<string, string>): Promise<Response>;
    /** The answer to `/tcp`: "ok" and what came back, or why it closed. */
    connect(query: string, headers: Record<string, string>): Promise<Socket>;
    record(): Record<string, unknown>[];
    stop(): void;
  }) => Promise<void>,
  options: ServerOptions = {},
) {
  let handle: Awaited<ReturnType<typeof createServer>>["handle"] = () =>
    Promise.resolve(new Response());
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (request, { remoteAddr }) => handle(request, remoteAddr.hostname),
  );
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const made = await testServer(
    dir,
    { origin: new URL(origin), ...settings },
    undefined,
    undefined,
    options,
  );
  handle = made.handle;
  const open: Socket[] = [];
  try {
    await run({
      origin,
      signIn: () => made.signIn(),
      ask: (path, headers) => fetch(`${origin}${path}`, { headers }),
      connect: async (query, headers) => {
        const socket = new Socket(`${origin}/tcp?${query}`, headers);
        open.push(socket);
        await socket.answered;
        return socket;
      },
      record: made.record,
      stop: made.stop,
    });
  } finally {
    for (const socket of open) await socket.close();
    await server.shutdown();
  }
}

/** A tab's end of `/tcp`. */
class Socket {
  readonly socket: WebSocket;
  readonly answered: Promise<void>;
  readonly closed: Promise<void>;
  said = "";
  code = 0;
  /** Its close, which must come soon. */
  async ended(): Promise<void> {
    let timer = 0;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("still open")), 5000);
    });
    await Promise.race([this.closed, late]).finally(() => clearTimeout(timer));
  }
  constructor(url: string, headers: Record<string, string>) {
    // Deno's own second argument, which the DOM's types do not have.
    const options = { headers } as unknown as string[];
    this.socket = new WebSocket(url.replace("http", "ws"), options);
    this.socket.binaryType = "arraybuffer";
    const answered = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    this.answered = answered.promise;
    this.closed = closed.promise;
    this.socket.onmessage = ({ data }) => {
      this.said += typeof data === "string"
        ? data
        : new TextDecoder().decode(data);
      answered.resolve();
    };
    this.socket.onerror = (event) => event.preventDefault();
    this.socket.onclose = ({ code }) => {
      this.code = code;
      answered.resolve();
      closed.resolve();
    };
  }
  async close() {
    this.socket.close();
    await this.closed;
  }
}

/** The relay's network in a test: one address, which echoes. */
const ECHO: ServerOptions["network"] = {
  resolve: () => Promise.resolve(["93.184.216.34"]),
  connect: () => {
    const { readable, writable } = new TransformStream<Uint8Array>();
    return Promise.resolve({ readable, writable, close: () => {} });
  },
};

Deno.test("server: without a relay setting there is no relay", async () => {
  await withDir(async (dir) => {
    const { ask, signIn } = await testServer(dir);
    const headers = { cookie: await signIn(), "sec-fetch-site": "same-origin" };
    for (const path of ["/token", "/dns", "/tcp"]) {
      assertEquals((await ask(path, { headers })).status, 404, path);
    }
    const network = await ask("/config/network.json", { headers });
    assertEquals((await network.json()).relay, null);
  });
});

Deno.test("server: a relay for whoever is signed in, from the server's own pages", async () => {
  await withDir(async (dir) => {
    const env = {
      YURT_ORIGIN: ORIGIN,
      YURT_ACCESS: "open",
      YURT_RELAY_ALLOW: "a.example",
      YURT_RELAY_PORTS: "443,8443",
      YURT_RELAY_PRIVATE_NETS: "10.0.0.0/8, 172.16.0.0/12",
      YURT_RELAY_PRIVATE_NAMES: "a.example",
    };
    const { relay } = await readSettings(env, dir);
    await relayServer(dir, { relay }, async (server) => {
      const { origin, ask, connect, record } = server;
      const cookie = await server.signIn();
      const other = await server.signIn();
      const session = cookie.split("=")[1].split(".")[0];
      const page = { cookie, "sec-fetch-site": "same-origin" };
      assertEquals(
        networkOf(await (await ask("/config/network.json", page)).json()),
        {
          relay: origin,
          ports: [443, 8443],
          privateNets: ["10.0.0.0/8", "172.16.0.0/12"],
        },
      );
      const events = record();
      assertEquals(events[0], {
        event: "start",
        version: "c0ffee",
        origin,
        access: "code",
        https: false,
        packagesRepoId: "official",
        relay: {
          allow: "a.example",
          ports: [443, 8443],
          privateNets: "10.0.0.0/8, 172.16.0.0/12",
          privateNames: "a.example",
        },
      });
      assertEquals(events[1], {
        event: "sign-in",
        session,
        address: "192.0.2.7",
      });
      const elsewhere = "http://127.0.0.1:1";
      const status = async (path: string, headers: Record<string, string>) => {
        const response = await ask(path, headers);
        await response.body?.cancel();
        return response.status;
      };
      for (const path of ["/token", "/dns?name=a.example"]) {
        assertEquals(await status(path, {}), 401, `${path}, signed out`);
        assertEquals(await status(path, { cookie }), 403, `${path}, a link`);
        for (const site of ["same-site", "cross-site", "none"]) {
          const from = { cookie, "sec-fetch-site": site };
          assertEquals(await status(path, from), 403, `${path}, ${site}`);
        }
        const forged = { ...page, origin: elsewhere };
        assertEquals(await status(path, forged), 403, `${path}, elsewhere`);
      }
      const { token } = await (await ask("/token", page)).json();
      const dns = (name: string, headers = page) =>
        ask(`/dns?name=${name}&token=${token}`, headers);
      const theirs = await dns("a.example", { ...page, cookie: other });
      assertEquals(theirs.status, 401, "a token is its session's");
      await theirs.body?.cancel();
      const refused = await dns("b.example");
      assertEquals(refused.status, 403);
      await refused.body?.cancel();
      assertEquals(record().map(({ event, allowed }) => [event, allowed]), [
        ["lookup", false],
      ]);
      for (let i = 0; i < LIMITED_PER_MINUTE + 5; i++) {
        await (await dns("b.example")).body?.cancel();
      }
      assertEquals(record().length, LIMITED_PER_MINUTE - 1);
      const query = `host=93.184.216.34&port=443&token=${token}`;
      const ws = { cookie, origin };
      assert((await connect(query, ws)).code >= 4000, "not looked up yet");
      assertEquals(record(), [], "a session that is refused too often");
      assertEquals(await (await dns("a.example")).json(), {
        addresses: ["93.184.216.34"],
      });
      const handshakes = [{ cookie, origin: elsewhere }, page, {
        origin,
      }];
      for (const headers of handshakes) {
        const socket = await connect(query, headers as Record<string, string>);
        assertEquals(socket.said, "", JSON.stringify(headers));
      }
      const socket = await connect(query, ws);
      assertEquals(socket.said, "ok");
      socket.socket.send(new TextEncoder().encode("hello"));
      while (socket.said !== "okhello") {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // Signing out ends it, and the token with it.
      const out = await fetch(`${origin}/signout`, {
        method: "POST",
        headers: ws,
      });
      assertEquals(out.status, 200);
      await out.body?.cancel();
      await socket.ended();
      assertEquals(socket.code, 4013);
      assertEquals(await status("/token", page), 401);
      const [lookup, connecting, connection, ...rest] = record();
      assertEquals(rest, []);
      // The token's id, and what the page calls the request: nothing yet.
      const asked = { token: lookup.token, request: "" };
      assert(typeof lookup.token === "string" && lookup.token !== token);
      assertEquals(lookup, {
        event: "lookup",
        session,
        ...asked,
        name: "a.example",
        allowed: true,
      });
      const to = {
        session,
        ...asked,
        address: "93.184.216.34",
        port: 443,
        names: ["a.example"],
      };
      assertEquals(connecting, { event: "connecting", ...to });
      const { durationMs, ...ended } = connection;
      assert(typeof durationMs === "number");
      assertEquals(ended, {
        event: "connection",
        ...to,
        refused: false,
        result: "the session is over",
        up: 5,
        down: 5,
      });
    }, { network: ECHO });
  });
});

Deno.test("server: a stop records what was open", async () => {
  await withDir(async (dir) => {
    const { relay } = await readSettings({
      YURT_ORIGIN: ORIGIN,
      YURT_ACCESS: "open",
      YURT_RELAY_ALLOW: "*",
    }, dir);
    await relayServer(dir, { relay }, async (server) => {
      const cookie = await server.signIn();
      const page = { cookie, "sec-fetch-site": "same-origin" };
      const { token } = await (await server.ask("/token", page)).json();
      const socket = await server.connect(
        `host=93.184.216.34&port=443&token=${token}`,
        { cookie, origin: server.origin },
      );
      assertEquals(socket.said, "ok");
      server.record();
      server.stop();
      const [{ event, address, result }] = server.record();
      assertEquals([event, address, result], [
        "connection",
        "93.184.216.34",
        "the server stopped",
      ]);
      await socket.ended();
    }, { network: ECHO });
  });
});

Deno.test("server: the relay lasts no longer than a session, and takes only so many", async () => {
  await withDir(async (dir) => {
    let t = Date.now();
    let looked = Promise.withResolvers<string[]>();
    const { relay } = await readSettings({
      YURT_ORIGIN: ORIGIN,
      YURT_ACCESS: "open",
      YURT_RELAY_ALLOW: "*",
    }, dir);
    const { ask, send, signIn } = await testServer(
      dir,
      { relay },
      () => t,
      undefined,
      { network: { resolve: () => looked.promise } },
    );
    const get = (path: string, cookie: string) =>
      ask(path, { headers: { cookie, "sec-fetch-site": "same-origin" } });
    const signOut = (cookie: string) =>
      send("/signout", {}, { cookie }).then((r) => r.body?.cancel());
    // A name still being looked up when its session is signed out.
    const cookie = await signIn();
    const { token } = await (await get("/token", cookie)).json();
    const answer = get(`/dns?name=a.example&token=${token}`, cookie);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await signOut(cookie);
    looked.resolve(["93.184.216.34"]);
    assertEquals((await answer).status, 401);
    looked = Promise.withResolvers();
    // A token near the session's end.
    const late = await signIn();
    t += SESSION_MS - 60_000;
    assertEquals((await (await get("/token", late)).json()).ttl, 60);
    t += 60_000;
    // Full: no relay for the next session, but the page.
    const cookies: string[] = [];
    for (let i = 0; i < 1000; i++) {
      cookies.push(await signIn());
      assertEquals((await get("/token", cookies[i])).status, 200);
    }
    const next = await signIn();
    assertEquals((await get("/token", next)).status, 503);
    const home = await get("/", next);
    assertEquals(home.status, 200);
    await home.body?.cancel();
    assertEquals((await get("/token", cookies[0])).status, 200);
    await signOut(cookies[1]);
    assertEquals((await get("/token", next)).status, 200);
  });
});

Deno.test("server: a record that cannot be written stops nothing", async () => {
  await withDir(async (dir) => {
    const log = createLog(() => {
      throw new Error("no space left on the disk");
    });
    const { signIn, stop } = await testServer(dir, {}, undefined, {}, { log });
    assert(await signIn());
    stop();
  });
});

Deno.test("server: open to all, a flood of sign-ins is counted", async () => {
  await withDir(async (dir) => {
    const server = await testServer(dir, { code: undefined });
    server.record();
    for (let i = 0; i < LIMITED_PER_MINUTE + 5; i++) {
      await server.visit("/signin");
    }
    assertEquals(server.record().length, LIMITED_PER_MINUTE);
    server.stop();
    const [{ event, count }] = server.record();
    assertEquals([event, count], ["not recorded", 5]);
  });
});

Deno.test("server: wrong codes are recorded, and a flood of them is counted", async () => {
  await withDir(async (dir) => {
    let t = Date.now();
    const lines: string[] = [];
    const log = createLog((line) => lines.push(line), () => t);
    const { send } = await testServer(dir, {}, () => t, {}, { log });
    lines.length = 0;
    const wrong = async (code: string) =>
      (await send("/signin", { code })).body?.cancel();
    for (let i = 0; i < LIMITED_PER_MINUTE + 7; i++) await wrong(`wrong ${i}`);
    assertEquals(lines.length, LIMITED_PER_MINUTE);
    assert(!lines.join().includes("wrong 1"), "never what was typed");
    const { event, address } = JSON.parse(lines[0]);
    assertEquals([event, address], ["refused sign-in", "192.0.2.7"]);
    log.flush();
    assertEquals(lines.length, LIMITED_PER_MINUTE, "the minute is not over");
    t += 60_000;
    await wrong("later");
    const [counted, next] = lines.slice(LIMITED_PER_MINUTE).map((line) =>
      JSON.parse(line)
    );
    assertEquals([counted.event, counted.source, counted.count], [
      "not recorded",
      "refused sign-in",
      7,
    ]);
    assertEquals(next.event, "refused sign-in");
  });
});
