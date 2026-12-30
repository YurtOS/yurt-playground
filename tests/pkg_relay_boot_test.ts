/**
 * The package relay (src/pkg_relay.ts) in a booted sandbox: the guest
 * connects to a listener the page owns, and the guest's own `pkg` reaches
 * the repository through it. Booting needs the pinned artifacts; without
 * them each test skips, as boot_test.ts's do.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "node:path";
import { bootAshSession, repoRoot, typeCommand } from "./ash_harness.ts";
import { choosePackageEntry } from "../src/boot.ts";
import {
  IMAGE_TRUSTED_REPOS_PATH,
  PACKAGE_REPO_URL,
  PKG_RELAY_URL,
  sha256Hex,
  TRUSTED_REPOS_PATH,
} from "../src/packages.ts";
import type { RelayFetch } from "../src/pkg_relay.ts";

const FIXTURE = join(repoRoot, "tests/fixtures/yurt-packages");

/** Answers like raw.githubusercontent.com would, from `files`: a 404 for
 * anything else, and every URL asked for recorded. */
function fakeUpstream(files: Record<string, Uint8Array>) {
  const asked: string[] = [];
  const fetch: RelayFetch = (url) => {
    asked.push(url);
    const path = url.slice(PACKAGE_REPO_URL.length);
    const body = files[path];
    return Promise.resolve(
      body === undefined
        ? new Response("404: Not Found", { status: 404 })
        : new Response(body.slice(), {
          headers: { "content-length": String(body.byteLength) },
        }),
    );
  };
  return { fetch, asked };
}

const clean = (text: string) => text.replace(/\r/g, "");

Deno.test({
  name: "pkg relay: the guest reaches the page's listener, eight at a time",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const upstream = fakeUpstream({
      "index.json": new TextEncoder().encode("index-bytes\n"),
      ...Object.fromEntries(
        Array.from({ length: 8 }, (_, i) => [
          `packages/p${i}.json`,
          new TextEncoder().encode(`metadata ${i}\n`),
        ]),
      ),
    });
    const session = await bootAshSession({
      pkgRelay: { fetch: upstream.fetch },
    });
    if (!session) return;
    try {
      const one = await typeCommand(
        session.term,
        `wget -q -O - ${PKG_RELAY_URL}index.json`,
        30_000,
      );
      assertStringIncludes(clean(one), "\nindex-bytes\n");
      assertEquals(upstream.asked, [`${PACKAGE_REPO_URL}index.json`]);

      // pkg fetches up to 8 files at once.
      const many = await typeCommand(
        session.term,
        `for i in 0 1 2 3 4 5 6 7; do wget -q -O /tmp/p$i ${PKG_RELAY_URL}packages/p$i.json & done; wait; cat /tmp/p0 /tmp/p1 /tmp/p2 /tmp/p3 /tmp/p4 /tmp/p5 /tmp/p6 /tmp/p7`,
        60_000,
      );
      for (let i = 0; i < 8; i++) {
        assertStringIncludes(clean(many), `metadata ${i}\n`);
      }

      // Outside the repository: refused, and nothing fetched.
      const before = upstream.asked.length;
      const refused = await typeCommand(
        session.term,
        `wget -q -O - ${PKG_RELAY_URL}a/../../x || echo refused-$?`,
        30_000,
      );
      assertStringIncludes(clean(refused), "refused-");
      const missing = await typeCommand(
        session.term,
        `wget -q -O - ${PKG_RELAY_URL}nothing.json || echo missing-$?`,
        30_000,
      );
      assertStringIncludes(clean(missing), "missing-");
      assertEquals(upstream.asked.slice(before), [
        `${PACKAGE_REPO_URL}nothing.json`,
      ]);

      // pkg's conditional GET of the index: the relay's ETag, then a 304.
      const etag = `"sha256-${await sha256Hex(
        new TextEncoder().encode("index-bytes\n"),
      )}"`;
      const head = clean(
        await typeCommand(
          session.term,
          `wget -S -O /dev/null ${PKG_RELAY_URL}index.json 2>&1; ` +
            `wget -S -O /dev/null --header 'If-None-Match: ${etag}' ${PKG_RELAY_URL}index.json 2>&1`,
          30_000,
        ),
      );
      assertStringIncludes(head, `ETag: ${etag}`);
      assertStringIncludes(head, "304 Not Modified");

      // The configuration pkg reads names the relay, root's and 0644.
      const conf = clean(
        await typeCommand(
          session.term,
          "ls -l /etc/yurt-pkg/trusted-repos.toml; grep '^url' /etc/yurt-pkg/trusted-repos.toml",
          30_000,
        ),
      );
      assertStringIncludes(conf, "-rw-r--r--");
      assertStringIncludes(conf, `url = "${PKG_RELAY_URL}"`);
    } finally {
      session.dispose();
    }
  },
});

Deno.test({
  name:
    "pkg relay: on a server's page pkg gets one entry, and the image's file is kept",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const upstream = fakeUpstream({});
    const files = "cd /etc/yurt-pkg; ";
    const boot = (repoId: string) =>
      bootAshSession({
        pkgRelay: {
          fetch: upstream.fetch,
          repoId: () => Promise.resolve(repoId),
        },
      });
    const session = await boot("official");
    if (!session) return;
    try {
      const said = clean(
        await typeCommand(
          session.term,
          `${files}grep -c '^.*repo..$' trusted-repos.toml; ` +
            "grep '^url' trusted-repos.toml; echo image:; " +
            "grep '^url' trusted-repos.image.toml",
          30_000,
        ),
      );
      const [selected, image] = said.split("\nimage:");
      assertStringIncludes(selected, "\n1\n");
      assertStringIncludes(selected, `url = "${PKG_RELAY_URL}"`);
      assertStringIncludes(image, "https://packages.yurtos.com/");
      assert(!image.includes(PKG_RELAY_URL), image);
    } finally {
      session.dispose();
    }
    // An id the image does not have: said, no entry, and no relay.
    const without = (await boot("nobody"))!;
    try {
      assertStringIncludes(
        clean(without.term.output()),
        'has no repository "nobody"',
      );
      const said = clean(
        await typeCommand(
          without.term,
          `${files}wc -c < trusted-repos.toml; ` +
            `wget -q -O - ${PKG_RELAY_URL}index.json || echo refused-$((6 * 7))`,
          30_000,
        ),
      );
      assertStringIncludes(said, "\n0\n");
      assertStringIncludes(said, "refused-42");
      assertEquals(upstream.asked, []);
    } finally {
      without.dispose();
    }
  },
});

Deno.test({
  name:
    "pkg relay: a saved sandbox takes the entry the server names now, or none",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const pkgRelay = { fetch: fakeUpstream({}).fetch };
    // Saved by a page that is no server's: the entry is at that page's relay.
    const first = await bootAshSession({ pkgRelay });
    if (!first) return;
    await typeCommand(
      first.term,
      'printf \'\\n[[repo]]\\nid = "corp"\\nurl = "https://corp.example/"\\n' +
        'signing_subject = "s"\\nsigning_issuer = "i"\\n\' | ' +
        "sudo tee -a /etc/yurt-pkg/trusted-repos.toml >/dev/null",
      30_000,
    );
    let saved = await first.seal();
    first.dispose();
    for (
      const [repoId, entry] of [["corp", 1], ["nobody", 0], [
        "official",
        1,
      ]] as const
    ) {
      const session = (await bootAshSession({
        pkgRelay: { ...pkgRelay, repoId: () => Promise.resolve(repoId) },
        saved,
      }))!;
      try {
        const said = clean(
          await typeCommand(
            session.term,
            "cd /etc/yurt-pkg; cat trusted-repos.toml; echo image:; cat trusted-repos.image.toml",
            30_000,
          ),
        );
        const [selected, image] = said.split("\nimage:");
        assertEquals(selected.split(`id = "${repoId}"`).length - 1, entry);
        assertEquals(selected.split("[[repo]]").length - 1, entry, selected);
        assertEquals(image.split("[[repo]]").length - 1, 2, image);
        assert(!image.includes(PKG_RELAY_URL), image);
        saved = await session.seal();
      } finally {
        session.dispose();
      }
      // Opened by an ordinary page: both entries, Yurt's at its relay.
      const ordinary = (await bootAshSession({ pkgRelay, saved }))!;
      try {
        const said = clean(
          await typeCommand(
            ordinary.term,
            "cd /etc/yurt-pkg; cat trusted-repos.toml; echo image:; wc -c < trusted-repos.image.toml",
            30_000,
          ),
        );
        const [toml, image] = said.split("\nimage:");
        assertEquals(toml.split("[[repo]]").length - 1, 2, toml);
        assertEquals(toml.split(`url = "${PKG_RELAY_URL}"`).length - 1, 1);
        assertStringIncludes(toml, 'url = "https://corp.example/"');
        assertStringIncludes(image, "\n0\n");
      } finally {
        ordinary.dispose();
      }
    }
  },
});

Deno.test({
  name:
    "pkg relay: a page that cannot keep or restore the image's file loses nothing",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const pkgRelay = { fetch: fakeUpstream({}).fetch };
    const first = await bootAshSession();
    if (!first) return;
    await typeCommand(
      first.term,
      "sudo mkdir /etc/yurt-pkg/trusted-repos.image.toml; echo mine > ~/file",
      30_000,
    );
    const saved = await first.seal();
    first.dispose();
    const session = (await bootAshSession({
      pkgRelay: { ...pkgRelay, repoId: () => Promise.resolve("official") },
      saved,
    }))!;
    try {
      assertStringIncludes(clean(session.term.output()), "No packages: ");
      const said = clean(
        await typeCommand(
          session.term,
          "cat ~/file /etc/yurt-pkg/trusted-repos.toml",
          30_000,
        ),
      );
      assertStringIncludes(said, "\nmine\n");
      assertStringIncludes(said, "[[repo]]");
      assert(!said.includes(PKG_RELAY_URL), said);
    } finally {
      session.dispose();
    }
    // Nor does an ordinary page that cannot put it back.
    const server = (await bootAshSession({
      pkgRelay: { ...pkgRelay, repoId: () => Promise.resolve("official") },
    }))!;
    await typeCommand(
      server.term,
      "cd /etc/yurt-pkg; sudo rm trusted-repos.toml; sudo mkdir trusted-repos.toml; echo mine > ~/file",
      30_000,
    );
    const cut = await server.seal();
    server.dispose();
    const ordinary = (await bootAshSession({ pkgRelay, saved: cut }))!;
    try {
      assertStringIncludes(clean(ordinary.term.output()), "No packages: ");
      const said = clean(
        await typeCommand(
          ordinary.term,
          "cat ~/file /etc/yurt-pkg/trusted-repos.image.toml",
          30_000,
        ),
      );
      assertStringIncludes(said, "\nmine\n");
      assertStringIncludes(said, "[[repo]]");
    } finally {
      ordinary.dispose();
    }
  },
});

Deno.test({
  name:
    "pkg relay: a server's page with no usable entry says why and keeps the image's file",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const pkgRelay = { fetch: fakeUpstream({}).fetch };
    const first = await bootAshSession();
    if (!first) return;
    await typeCommand(
      first.term,
      "echo 'enabled = true' | sudo tee -a /etc/yurt-pkg/trusted-repos.toml >/dev/null",
      30_000,
    );
    const saved = await first.seal();
    first.dispose();
    const cases = [
      [() => Promise.resolve("official"), "cannot read"],
      [
        () => Promise.reject(new Error("the server did not say")),
        "the server did not say",
      ],
    ] as const;
    for (const [repoId, why] of cases) {
      const session = (await bootAshSession({
        pkgRelay: { ...pkgRelay, repoId },
        saved,
      }))!;
      try {
        assertStringIncludes(clean(session.term.output()), "No packages: ");
        assertStringIncludes(clean(session.term.output()), why);
        const said = clean(
          await typeCommand(
            session.term,
            "cd /etc/yurt-pkg; wc -c < trusted-repos.toml; cat trusted-repos.image.toml",
            30_000,
          ),
        );
        assertStringIncludes(said, "\n0\n");
        assertStringIncludes(said, "[[repo]]");
        assertStringIncludes(said, "\nenabled = true");
      } finally {
        session.dispose();
      }
    }
  },
});

Deno.test("pkg relay: a trust file written short is not kept, and the whole one survives", async () => {
  // A kernel that is only these two files, whose writes may stop short: the
  // real one then throws, and a short one that says nothing is caught too.
  for (const throws of [true, false]) {
    const files = new Map<string, string>();
    let room = Infinity;
    const mk = {
      scratchLen: 1 << 16,
      registerRamfsFile(path: Uint8Array, bytes: Uint8Array) {
        files.set(
          new TextDecoder().decode(path),
          new TextDecoder().decode(bytes.subarray(0, room)),
        );
        if (throws && bytes.length > room) throw new Error("no space");
      },
      syscall(_method: number, request: Uint8Array) {
        const text = files.get(new TextDecoder().decode(request.subarray(8)));
        return text === undefined ? { rc: -2n, response: new Uint8Array() } : {
          rc: BigInt(text.length),
          response: new TextEncoder().encode(text),
        };
      },
    } as unknown as Parameters<typeof choosePackageEntry>[1];
    const entry = (id: string, url: string) =>
      `[[repo]]\nid = "${id}"\nurl = "${url}"\n` +
      'signing_subject = "s"\nsigning_issuer = "i"\n';
    const official = entry("official", PACKAGE_REPO_URL);
    const both = official + entry("corp", "https://corp.example/");
    let said = "";
    const choose = (id?: string) =>
      choosePackageEntry(
        { write: (text) => said += text },
        mk,
        { repoId: () => Promise.resolve(id) },
      );
    // The copy a server's page keeps: cut after its first entry.
    files.set(TRUSTED_REPOS_PATH, both);
    room = official.length;
    assertEquals(await choose("official"), undefined);
    assertEquals(files.get(TRUSTED_REPOS_PATH), both);
    assertEquals(files.get(IMAGE_TRUSTED_REPOS_PATH), "");
    assertStringIncludes(said, `cannot write ${IMAGE_TRUSTED_REPOS_PATH}`);
    // The one an ordinary page puts back: the kept copy goes last.
    files.set(TRUSTED_REPOS_PATH, official);
    files.set(IMAGE_TRUSTED_REPOS_PATH, both);
    room = both.length;
    assertEquals(await choose(), undefined);
    assertEquals(files.get(TRUSTED_REPOS_PATH), official);
    assertEquals(files.get(IMAGE_TRUSTED_REPOS_PATH), both);
    room = Infinity;
    assertEquals(await choose(), true);
    assertStringIncludes(
      files.get(TRUSTED_REPOS_PATH)!,
      "https://corp.example/",
    );
    assertEquals(files.get(IMAGE_TRUSTED_REPOS_PATH), "");
    // No kept copy: the file is as it was.
    files.set(TRUSTED_REPOS_PATH, both);
    room = both.length;
    assertEquals(await choose(), undefined);
    assertEquals(files.get(TRUSTED_REPOS_PATH), both);
    // Nor room to put it back: no sandbox starts on what is left of it.
    room = official.length;
    await assertRejects(() => choose(), Error, "could not be put back");
  }
});

/** MB/s for `command`, which moves `size` bytes and prints its count:
 * the prompt's own round trip is taken off. */
async function rate(
  term: Parameters<typeof typeCommand>[0],
  command: string,
  size: number,
): Promise<number> {
  const t0 = performance.now();
  await typeCommand(term, "true", 30_000);
  const roundTrip = performance.now() - t0;
  const t1 = performance.now();
  const out = await typeCommand(term, command, 120_000);
  const seconds = (performance.now() - t1 - roundTrip) / 1000;
  assertStringIncludes(clean(out), `\n${size}\n`);
  return size / seconds / 1e6;
}

Deno.test({
  name: "pkg relay: an archive passes at a pipe's pace, not a timer's",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const size = 10 * 1024 * 1024;
    const archive = new Uint8Array(size).map((_, i) => (i * 31) & 0xff);
    const upstream = fakeUpstream({ "artifacts/big.yurtpkg": archive });
    const session = await bootAshSession({
      pkgRelay: { fetch: upstream.fetch },
    });
    if (!session) return;
    try {
      // The same bytes through a guest pipe alone: what this machine can
      // do at all. A relay that waits on timers between its 64 KiB
      // loopback buffers falls well behind it; a slow runner slows both.
      // Each relay run is compared with the pipe run just before it, and
      // the median pair counts: load that starts between two runs spoils
      // one pair, not most of them.
      const pairs: { pipe: number; relay: number }[] = [];
      for (let i = 0; i < 5; i++) {
        const pipe = await rate(
          session.term,
          `dd if=/dev/zero bs=65536 count=160 2>/dev/null | wc -c`,
          size,
        );
        const relay = await rate(
          session.term,
          `wget -q -O - ${PKG_RELAY_URL}artifacts/big.yurtpkg | wc -c`,
          size,
        );
        pairs.push({ pipe, relay });
      }
      const said = pairs.map(({ pipe, relay }) =>
        `${relay.toFixed(1)}/${pipe.toFixed(1)}`
      ).join(", ");
      console.log(
        `pkg relay: MB/s for a 10 MiB archive, relay/guest pipe: ${said}`,
      );
      const ratios = pairs.map(({ pipe, relay }) => relay / pipe)
        .sort((a, b) => a - b);
      const median = ratios[2];
      assert(
        median >= 1 / 2,
        `the relay's median pace is ${median.toFixed(2)} of the pipe's, ` +
          `under half (relay/pipe MB/s: ${said})`,
      );
      // The absolute bar, on a developer machine (CI runners are slower).
      if (Deno.env.get("PLAYGROUND_PKG_PERF") === "1") {
        const best = Math.max(...pairs.map(({ relay }) => relay));
        assert(best >= 5, `${best.toFixed(1)} MB/s is under 5 MB/s`);
      }
    } finally {
      session.dispose();
    }
  },
});

Deno.test({
  name: "pkg relay: the guest's own pkg update reaches the repository",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    // The published snapshot of the repository whose signatures are
    // placeholders: pkg must get every file through the relay, then
    // refuse the index. Before the relay it never got that far
    // ("HTTP request failed").
    const files: Record<string, Uint8Array> = {};
    for (const path of ["index.json", "index.json.bundle"]) {
      files[path] = await Deno.readFile(join(FIXTURE, path));
    }
    const upstream = fakeUpstream(files);
    const session = await bootAshSession({
      pkgRelay: { fetch: upstream.fetch },
    });
    if (!session) return;
    try {
      const out = clean(
        await typeCommand(session.term, "sudo pkg update", 120_000),
      );
      assert(!out.includes("HTTP request failed"), out);
      assertStringIncludes(out, "failed to update official");
      assertStringIncludes(out, "verif");
      // pkg asks for the signature of the very index it got, by its sha256,
      // and takes index.json.bundle from a repository without that one.
      const digest = await sha256Hex(files["index.json"]);
      assertEquals(upstream.asked, [
        `${PACKAGE_REPO_URL}index.json`,
        `${PACKAGE_REPO_URL}index-bundles/${digest}.bundle`,
        `${PACKAGE_REPO_URL}index.json.bundle`,
      ]);
    } finally {
      session.dispose();
    }
  },
});

Deno.test({
  name: "pkg relay: sudo pkg update and install from the live repository",
  // The network and the live repository: run by hand, not in CI.
  ignore: Deno.env.get("PLAYGROUND_PKG_LIVE") !== "1",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const name = Deno.env.get("PLAYGROUND_PKG_NAME") ?? "pkgconf";
    const session = await bootAshSession({
      requireArtifacts: true,
      pkgRelay: {},
    });
    try {
      const term = session!.term;
      const run = async (command: string) => {
        const t0 = performance.now();
        const out = clean(await typeCommand(term, command, 300_000));
        console.log(
          `${command}: ${Math.round(performance.now() - t0)} ms\n${out}`,
        );
        return out;
      };
      assertStringIncludes(await run("sudo pkg update"), "updated official");
      // The relay's ETag: the same index again is current, not a rollback.
      assertStringIncludes(
        await run("sudo pkg update"),
        "official already current",
      );
      assertStringIncludes(
        await run(`sudo pkg install ${name}`),
        `install ${name} `,
      );
      assertStringIncludes(await run("sudo pkg list"), `\n${name} `);
    } finally {
      session!.dispose();
    }
  },
});
