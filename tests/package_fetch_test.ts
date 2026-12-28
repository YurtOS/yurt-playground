import { assert, assertEquals, assertRejects } from "@std/assert";
import { contentSecurityPolicy, cspSources } from "../src/csp.ts";
import { type PackageMirror, packageMirror } from "../src/package_fetch.ts";
import {
  DEFAULT_PACKAGE_REPO_URL as GITHUB,
  PACKAGE_MIRROR_URL,
  packageSources,
} from "../src/package_repo.ts";
import {
  fetchWithProgress,
  loadCatalog,
  PACKAGE_SOURCES,
  sha256Hex,
} from "../src/packages.ts";
import { type RelayFetch, relayReply } from "../src/pkg_relay.ts";

const MIRROR = "https://mirror.test/";
const ARCHIVE = "artifacts/x/1/x-1-yurt_0.yurtpkg";

const mirrorAt = (more: Partial<PackageMirror> = {}): PackageMirror => ({
  ...packageMirror(MIRROR)!,
  answerMs: 50,
  stallMs: 50,
  ...more,
});

const index = (version: number, expiresInMs = 60_000) =>
  JSON.stringify({
    schema: 1,
    index_version: version,
    expires_at: new Date(Date.now() + expiresInMs).toISOString(),
    packages: {},
  });

/** What one host answers for a path: a body, a status, a hang, or an
 * archive that sends some bytes and then breaks, ends or hangs. */
type Answer = string | number | "HANG" | {
  sends: string;
  of: number;
  then: "break" | "end" | "hang";
};

/** Both hosts, and every URL asked of them. An unlisted path is a 404; a
 * host that is `undefined` cannot be reached. */
function hosts(
  mirror: Record<string, Answer> | undefined,
  github: Record<string, Answer> | undefined,
) {
  const asked: string[] = [];
  const fetch = (url: string, init: RequestInit = {}): Promise<Response> => {
    const [name, base, files] = url.startsWith(MIRROR)
      ? ["mirror", MIRROR, mirror] as const
      : ["github", GITHUB, github] as const;
    const path = url.slice(base.length);
    asked.push(`${name} ${path}`);
    const signal = init.signal;
    if (files === undefined) return Promise.reject(new TypeError("down"));
    const answer = files[path] ?? 404;
    if (typeof answer === "number") {
      return Promise.resolve(new Response("no", { status: answer }));
    }
    if (answer === "HANG") {
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason))
      );
    }
    if (typeof answer === "string") {
      return Promise.resolve(
        new Response(answer, {
          headers: { "Content-Length": String(answer.length) },
        }),
      );
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(answer.sends));
        if (answer.then === "end") controller.close();
        signal?.addEventListener(
          "abort",
          () => controller.error(signal.reason),
        );
      },
      pull(controller) {
        if (answer.then === "break") controller.error(new Error("reset"));
      },
    });
    return Promise.resolve(
      new Response(body, { headers: { "Content-Length": String(answer.of) } }),
    );
  };
  return { asked, fetch };
}

/** The page's own download of `path`. */
async function page(
  net: ReturnType<typeof hosts>,
  path: string,
  mirror: PackageMirror | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const real = globalThis.fetch;
  globalThis.fetch = net.fetch as typeof fetch;
  try {
    return new TextDecoder().decode(
      await fetchWithProgress(
        `${GITHUB}${path}`,
        1000,
        undefined,
        signal,
        [],
        mirror,
      ),
    );
  } finally {
    globalThis.fetch = real;
  }
}

/** The guest `pkg`'s download of `path`, through the relay. */
async function guest(
  net: ReturnType<typeof hosts>,
  path: string,
  mirror: PackageMirror | undefined,
  { held, passed }: { held?: string; passed?: { index?: string } } = {},
): Promise<{ status: number; text: string }> {
  const headers = new Map<string, string>();
  if (held !== undefined) {
    const sha256 = await sha256Hex(new TextEncoder().encode(held));
    headers.set("if-none-match", `"sha256-${sha256}"`);
  }
  const reply = await relayReply(
    { method: "GET", target: `/${path}`, headers },
    { tablet: false, fetch: net.fetch as RelayFetch, mirror, passed },
  );
  if ("body" in reply) {
    return {
      status: reply.status,
      text: new TextDecoder().decode(reply.body),
    };
  }
  let text = "";
  for await (const chunk of reply.chunks) {
    text += new TextDecoder().decode(chunk);
  }
  assertEquals(text.length, reply.length);
  return { status: reply.status, text };
}

const both = [
  ["page", page],
  ["guest", async (...args: Parameters<typeof page>) => {
    const { status, text } = await guest(args[0], args[1], args[2]);
    assertEquals(status, 200, text);
    return text;
  }],
] as const;

Deno.test("no mirror is set: GitHub alone is asked, and the policy is as before", async () => {
  assertEquals(PACKAGE_MIRROR_URL, undefined);
  assertEquals(PACKAGE_SOURCES, [
    "https://raw.githubusercontent.com/YurtOS/yurt-packages/",
  ]);
  for (const [who, get] of both) {
    const net = hosts({}, { "index.json": "not checked", [ARCHIVE]: "abc" });
    assertEquals(await get(net, "index.json", undefined), "not checked", who);
    assertEquals(await get(net, ARCHIVE, undefined), "abc", who);
    assertEquals(net.asked, ["github index.json", `github ${ARCHIVE}`], who);
  }
});

Deno.test("a set mirror is a source of the policy; another repository has none", () => {
  assertEquals(packageSources(GITHUB, MIRROR), [
    "https://raw.githubusercontent.com/YurtOS/yurt-packages/",
    MIRROR,
  ]);
  assertEquals(packageSources("https://mine.test/", MIRROR), [
    "https://mine.test/",
  ]);
  assertEquals(packageMirror(MIRROR, "https://mine.test/"), undefined);
  assertEquals(packageMirror(undefined), undefined);
  // The one constant, once it is set: a directory a CSP source can hold.
  const set = PACKAGE_MIRROR_URL as string | undefined;
  assert(
    set === undefined || /^https:\/\/[a-z0-9.-]+\/([\w./-]+\/)?$/.test(set),
  );
  const sources = cspSources(contentSecurityPolicy(), "connect-src");
  assertEquals(sources.filter((s) => s === set).length, set ? 1 : 0);
});

Deno.test("the mirror answers: GitHub is not asked", async () => {
  for (const [who, get] of both) {
    const files = { "index.json": index(5), "p.json": "{}", [ARCHIVE]: "abc" };
    const net = hosts(files, undefined);
    const mirror = mirrorAt();
    for (const [path, body] of Object.entries(files)) {
      assertEquals(await get(net, path, mirror), body, who);
    }
    assertEquals(net.asked.filter((a) => a.startsWith("github")), [], who);
  }
});

Deno.test("the mirror is down, busy, slow or misses the file: GitHub's answer, for every kind of file", async () => {
  const files = { "index.json": index(5), "p.json": "{}", [ARCHIVE]: "abc" };
  const all = (answer: Answer) =>
    Object.fromEntries(Object.keys(files).map((path) => [path, answer]));
  const cases: [string, Record<string, Answer> | undefined, boolean][] = [
    ["down", undefined, true],
    ["busy", all(503), true],
    ["slow", all("HANG"), true],
    ["404", all(404), false],
    ["403", all(403), false],
  ];
  for (const [who, get] of both) {
    for (const [what, answers, rests] of cases) {
      for (const [path, body] of Object.entries(files)) {
        const net = hosts(answers, files);
        const mirror = mirrorAt();
        assertEquals(await get(net, path, mirror), body, `${who} ${what}`);
        assertEquals(net.asked, [`mirror ${path}`, `github ${path}`]);
        // One that failed is left alone for a while; one that only lacks
        // a file is asked for the next.
        await get(net, path, mirror);
        assertEquals(net.asked.length, rests ? 3 : 4, `${who} ${what}`);
      }
    }
  }
});

Deno.test("neither host has it: GitHub's answer stands", async () => {
  const net = hosts({}, {});
  await assertRejects(() => page(net, "p.json", mirrorAt()), Error, "HTTP 404");
  assertEquals((await guest(net, "p.json", mirrorAt())).status, 404);
});

Deno.test("an archive the mirror breaks off is finished from GitHub, byte for byte", async () => {
  for (const [who, get] of both) {
    for (const then of ["break", "end", "hang"] as const) {
      const net = hosts(
        { [ARCHIVE]: { sends: "abc", of: 8, then } },
        { [ARCHIVE]: "abcdefgh" },
      );
      const mirror = mirrorAt();
      assertEquals(
        await get(net, ARCHIVE, mirror),
        "abcdefgh",
        `${who} ${then}`,
      );
      assertEquals(net.asked, [`mirror ${ARCHIVE}`, `github ${ARCHIVE}`]);
      assert(mirror.restsUntil > Date.now());
    }
  }
});

Deno.test("an expired index, or one that is none, is not the mirror's to give", async () => {
  for (const [who, get] of both) {
    for (const old of [index(4, -1000), "<html>", '{"index_version":9}']) {
      const fresh = index(5);
      const net = hosts({ "index.json": old }, { "index.json": fresh });
      assertEquals(await get(net, "index.json", mirrorAt()), fresh, who);
    }
    // GitHub out of reach: pkg has its own grace for an expired index.
    const old = index(4, -1000);
    const net = hosts({ "index.json": old }, undefined);
    assertEquals(await get(net, "index.json", mirrorAt()), old, who);
  }
});

Deno.test("a mirror that lags never takes the page back to an older index", async () => {
  for (const [who, get] of both) {
    const [old, fresh] = [index(4), index(5)];
    const mirror = mirrorAt({ restsUntil: Date.now() + 60_000 });
    const net = hosts({ "index.json": old }, { "index.json": fresh });
    assertEquals(await get(net, "index.json", mirror), fresh, who);
    mirror.restsUntil = 0;
    assertEquals(await get(net, "index.json", mirror), fresh, who);
    assertEquals(net.asked.slice(1), [
      "mirror index.json",
      "github index.json",
    ]);
  }
});

Deno.test("a guest that holds another index gets the newer of the two hosts'", async () => {
  const [old, fresh] = [index(4), index(5)];
  // A restored sandbox: this page has seen no index yet.
  const lagging = hosts({ "index.json": old }, { "index.json": fresh });
  assertEquals(
    (await guest(lagging, "index.json", mirrorAt(), { held: fresh })).status,
    304,
  );
  // GitHub's cache may be the one behind.
  const ahead = hosts({ "index.json": fresh }, { "index.json": old });
  assertEquals(
    await guest(ahead, "index.json", mirrorAt(), { held: old }),
    { status: 200, text: fresh },
  );
  const same = hosts({ "index.json": old }, undefined);
  assertEquals(
    (await guest(same, "index.json", mirrorAt(), { held: old })).status,
    304,
  );
  assertEquals(same.asked, ["mirror index.json"]);
});

Deno.test("the guest gets the signature of the index it was given, whichever host has it", async () => {
  const old = index(4);
  const sha256 = await sha256Hex(new TextEncoder().encode(old));
  // The mirror mid-upload: the new signature, still the old index.
  const net = hosts(
    { "index.json": old, "index.json.bundle": "new" },
    { [`index-bundles/${sha256}.bundle`]: "old", "index.json.bundle": "new" },
  );
  const mirror = mirrorAt();
  const passed = {};
  assertEquals((await guest(net, "index.json", mirror, { passed })).text, old);
  assertEquals(
    (await guest(net, "index.json.bundle", mirror, { passed })).text,
    "old",
  );
});

Deno.test("an index from the mirror works with files only GitHub has", async () => {
  const file = '{"name":"x","versions":[]}';
  const listed = JSON.stringify({
    ...JSON.parse(index(5)),
    packages: { x: { url: "packages/by-hash/x.json", size: file.length } },
  });
  const net = hosts(
    { "index.json": listed, "index.json.bundle": "{}" },
    { "packages/by-hash/x.json": file },
  );
  const mirror = mirrorAt();
  const catalog = await loadCatalog(async (url) =>
    new TextEncoder().encode(
      await page(net, url.slice(GITHUB.length), mirror),
    ), GITHUB);
  assertEquals([...catalog.metadata.keys()], ["x"]);
  assert(net.asked.includes("github packages/by-hash/x.json"));
});

Deno.test("a caller that gives up is not sent to GitHub", async () => {
  const net = hosts({ "p.json": "HANG" }, { "p.json": "{}" });
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("stopped")), 5);
  const mirror = mirrorAt({ answerMs: 5000 });
  await assertRejects(
    () => page(net, "p.json", mirror, stop.signal),
    Error,
    "stopped",
  );
  assertEquals([net.asked, mirror.restsUntil], [["mirror p.json"], 0]);
});
