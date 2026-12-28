import { assert, assertEquals, assertRejects } from "@std/assert";
import { contentSecurityPolicy, cspSources } from "../src/csp.ts";
import {
  fetchPackageFile,
  type PackageMirror,
  packageMirror,
} from "../src/package_fetch.ts";
import {
  DEFAULT_PACKAGE_REPO_URL as GITHUB,
  PACKAGE_MIRROR_URL,
  packageSources,
} from "../src/package_repo.ts";
import { fetchWithProgress, PACKAGE_SOURCES } from "../src/packages.ts";
import { type RelayFetch, relayReply } from "../src/pkg_relay.ts";

const MIRROR = "https://mirror.test/";
const ARCHIVE = "artifacts/x/1/x-1-yurt_0.yurtpkg";
const BYTES = "abcdefgh";
/** Everything but the archives. */
const METADATA = {
  "index.json": "the index",
  "index.json.bundle": "its signature",
  "packages/by-hash/x.json": "{}",
};

const mirrorAt = (more: Partial<PackageMirror> = {}): PackageMirror => ({
  ...packageMirror(MIRROR)!,
  answerMs: 50,
  stallMs: 50,
  ...more,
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
        path === ARCHIVE ? BYTES.length : 1000,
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
): Promise<{ status: number; text: string }> {
  const reply = await relayReply(
    { method: "GET", target: `/${path}`, headers: new Map() },
    { tablet: false, fetch: net.fetch as RelayFetch, mirror },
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
    const net = hosts({}, { ...METADATA, [ARCHIVE]: BYTES });
    assertEquals(await get(net, "index.json", undefined), "the index", who);
    assertEquals(await get(net, ARCHIVE, undefined), BYTES, who);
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

Deno.test("an archive comes from the mirror: GitHub is not asked", async () => {
  for (const [who, get] of both) {
    const net = hosts({ [ARCHIVE]: BYTES }, { [ARCHIVE]: BYTES });
    assertEquals(await get(net, ARCHIVE, mirrorAt()), BYTES, who);
    assertEquals(net.asked, [`mirror ${ARCHIVE}`], who);
  }
});

Deno.test("the mirror is down, busy, slow or misses an archive: GitHub's", async () => {
  const cases: [string, Record<string, Answer> | undefined, boolean][] = [
    ["down", undefined, true],
    ["busy", { [ARCHIVE]: 503 }, true],
    ["slow", { [ARCHIVE]: "HANG" }, true],
    // Not copied there yet, though GitHub's index lists it.
    ["404", {}, false],
    ["403", { [ARCHIVE]: 403 }, false],
  ];
  for (const [who, get] of both) {
    for (const [what, answers, rests] of cases) {
      const net = hosts(answers, { [ARCHIVE]: BYTES });
      const mirror = mirrorAt();
      assertEquals(await get(net, ARCHIVE, mirror), BYTES, `${who} ${what}`);
      assertEquals(net.asked, [`mirror ${ARCHIVE}`, `github ${ARCHIVE}`]);
      // One that failed is left alone for a while; one that only lacks
      // a file is asked for the next.
      await get(net, ARCHIVE, mirror);
      assertEquals(net.asked.length, rests ? 3 : 4, `${who} ${what}`);
    }
  }
});

Deno.test("the page takes no archive of another size than the index says from the mirror", async () => {
  const net = hosts({ [ARCHIVE]: "<html>" }, { [ARCHIVE]: BYTES });
  assertEquals(await page(net, ARCHIVE, mirrorAt()), BYTES);
});

Deno.test("the index, its signature and the metadata come from GitHub, whatever the mirror has", async () => {
  const old = Object.fromEntries(
    Object.keys(METADATA).map((path) => [path, "older"]),
  );
  for (const [who, get] of both) {
    const net = hosts(old, METADATA);
    for (const [path, body] of Object.entries(METADATA)) {
      assertEquals(await get(net, path, mirrorAt()), body, who);
    }
    assertEquals(net.asked.filter((a) => a.startsWith("mirror")), [], who);
  }
});

Deno.test("GitHub is down, busy, slow or refuses: the mirror's index, signature and metadata", async () => {
  const all = (answer: Answer) =>
    Object.fromEntries(Object.keys(METADATA).map((path) => [path, answer]));
  const cases: [string, Record<string, Answer> | undefined][] = [
    ["down", undefined],
    ["busy", all(503)],
    ["slow", all("HANG")],
    ["rate limit", all(429)],
  ];
  for (const [who, get] of both) {
    for (const [what, answers] of cases) {
      for (const [path, body] of Object.entries(METADATA)) {
        const net = hosts(METADATA, answers);
        assertEquals(
          await get(net, path, mirrorAt()),
          body,
          `${who} ${what}`,
        );
        assertEquals(net.asked, [`github ${path}`, `mirror ${path}`]);
      }
    }
  }
});

Deno.test("GitHub is slow and the mirror fails: GitHub again, without the mirror's time limit", async () => {
  const net = hosts(undefined, METADATA);
  let calls = 0;
  const response = await fetchPackageFile(
    `${GITHUB}index.json`,
    async (url, signal) => {
      if (url.startsWith(GITHUB)) {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 60));
        signal?.throwIfAborted();
      }
      return await net.fetch(url, { signal });
    },
    { mirror: mirrorAt({ answerMs: 20 }) },
  );
  assertEquals([await response.text(), calls], ["the index", 2]);
});

Deno.test("neither host has it: GitHub's answer stands", async () => {
  const net = hosts({}, {});
  await assertRejects(
    () => page(net, "index.json", mirrorAt()),
    Error,
    "HTTP 404",
  );
  assertEquals((await guest(net, "index.json", mirrorAt())).status, 404);
});

Deno.test("an archive the mirror breaks off is finished from GitHub, byte for byte", async () => {
  for (const [who, get] of both) {
    for (const then of ["break", "end", "hang"] as const) {
      const net = hosts(
        { [ARCHIVE]: { sends: "abc", of: 8, then } },
        { [ARCHIVE]: BYTES },
      );
      const mirror = mirrorAt();
      assertEquals(
        await get(net, ARCHIVE, mirror),
        BYTES,
        `${who} ${then}`,
      );
      assertEquals(net.asked, [`mirror ${ARCHIVE}`, `github ${ARCHIVE}`]);
      assert(mirror.restsUntil > Date.now());
    }
  }
});

Deno.test("an archive finished from GitHub does not hold the bytes it dropped", async () => {
  const [size, piece] = [64_000, 1000];
  const body = (pieces: number, breaks: boolean) => {
    let sent = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < pieces) controller.enqueue(new Uint8Array(piece));
          else if (breaks) controller.error(new Error("reset"));
          else controller.close();
        },
      }),
      { headers: { "Content-Length": String(size) } },
    );
  };
  const response = await fetchPackageFile(
    `${GITHUB}${ARCHIVE}`,
    (url) =>
      Promise.resolve(
        url.startsWith(MIRROR) ? body(60, true) : body(64, false),
      ),
    { mirror: mirrorAt() },
  );
  let [given, held] = [0, 0];
  for await (const chunk of response.body!) {
    given += chunk.byteLength;
    held += chunk.buffer.byteLength;
  }
  assertEquals([given, held], [size, size]);
});

Deno.test("a caller that gives up is not sent to the other host", async () => {
  for (const [path, first] of [[ARCHIVE, "mirror"], ["index.json", "github"]]) {
    const net = hosts({ [path]: "HANG" }, { [path]: "HANG" });
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("stopped")), 5);
    const mirror = mirrorAt({ answerMs: 5000 });
    await assertRejects(
      () => page(net, path, mirror, stop.signal),
      Error,
      "stopped",
    );
    assertEquals([net.asked, mirror.restsUntil], [[`${first} ${path}`], 0]);
  }
});

Deno.test("a download cancelled during the switch leaves GitHub's closed", async () => {
  let githubAnswers: (response: Response) => void = () => {};
  let githubClosed = false;
  const net = hosts({
    [ARCHIVE]: { sends: "abc", of: 8, then: "break" },
  }, {});
  const response = await fetchPackageFile(
    `${GITHUB}${ARCHIVE}`,
    (url, signal) =>
      url.startsWith(MIRROR)
        ? net.fetch(url, { signal })
        : new Promise((resolve) => githubAnswers = resolve),
    { mirror: mirrorAt() },
  );
  const reader = response.body!.getReader();
  await reader.read();
  const next = reader.read();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await reader.cancel();
  githubAnswers(
    new Response(
      new ReadableStream({ cancel: () => void (githubClosed = true) }),
    ),
  );
  await next;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert(githubClosed);
});
