import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
  fail,
} from "@std/assert";
import {
  type ArchiveCache,
  browserTrustedRepos,
  CACHE_ROOT,
  type Catalog,
  type Fetcher,
  fetchWithProgress,
  IMAGE_TRUSTED_REPOS_PATH,
  INSTALL_RUN_CEILING_MS,
  INSTALL_STALL_MS,
  installPackage,
  installScript,
  InstallStalled,
  latestRelease,
  loadCatalog,
  markInstalled,
  NOT_LISTED,
  onlyStaged,
  PACKAGE_REPO_URL,
  type PackageFile,
  type PackageHost,
  packagesInImage,
  type PackageVersion,
  parseIndex,
  parsePackageFile,
  pkgSpec,
  plannedInstalls,
  relayedInstallPlan,
  relayedInstallScript,
  resolveSet,
  SetNotOffered,
  sha256Hex,
  sizeRefusal,
  type StagedFile,
  STAGING_DIR,
  stalledSandboxWhy,
  TABLET_MAX_BYTES,
  TRUSTED_REPOS_PATH,
} from "../src/packages.ts";
import { TOOL_PACKAGES } from "../src/snapshot_pin.ts";
import {
  INSTALLED_DB_PATH,
  INSTALLED_LIST_PATH,
} from "../src/installed_list.ts";

const SUBJECT =
  "https://github.com/YurtOS/yurt-packages/.github/workflows/release.yml@refs/heads/main";
const ISSUER = "https://token.actions.githubusercontent.com";

const TRUSTED = `# written at image build time
[[repo]]
id              = "official"
url             = "https://api.github.com/repos/YurtOS/yurt-packages/contents/"
priority        = 0
signing_subject = "${SUBJECT}"
signing_issuer  = "${ISSUER}"

[[repo]]
id = "other"
url = "https://example.test/repo/"
signing_subject = "someone"
signing_issuer = "somewhere"
`;

function version(
  v: string,
  build: string,
  extra: Partial<PackageVersion> = {},
): PackageVersion {
  return {
    version: v,
    build,
    url: `artifacts/x/${v}/x-${v}-${build}.yurtpkg`,
    sha256: "",
    size: 1,
    depends: [],
    yanked: false,
    ...extra,
  };
}

Deno.test("the list shows the highest version, then build, never yanked", () => {
  const file: PackageFile = {
    name: "x",
    versions: [
      version("1.2.0", "yurt_3"),
      version("1.10.0", "yurt_0"),
      version("1.10.0", "yurt_2"),
      version("1.10.0", "yurt_9", { yanked: true }),
      version("1.9.9", "yurt_7"),
    ],
  };
  const picked = latestRelease(file)!;
  assertEquals([picked.version, picked.build], ["1.10.0", "yurt_2"]);
  // A pre-release sorts below its release, whatever its build (semver).
  const pre = latestRelease({
    name: "x",
    versions: [
      version("2.0.0-rc.2", "yurt_5"),
      version("2.0.0", "yurt_1"),
      version("2.0.0-rc.10", "yurt_9"),
    ],
  })!;
  assertEquals(pre.version, "2.0.0");
  const rc = latestRelease({
    name: "x",
    versions: [
      version("2.0.0-rc.2", "yurt_5"),
      version("2.0.0-rc.10", "yurt_0"),
      version("2.0.0-beta", "yurt_9"),
    ],
  })!;
  assertEquals(rc.version, "2.0.0-rc.10");
  assertEquals(
    latestRelease({
      name: "y",
      versions: [version("1.0.0", "yurt_0", { yanked: true })],
    }),
    undefined,
  );
});

Deno.test("the install's trust config is the image's identity, pointed at the copy", () => {
  const derived = browserTrustedRepos(TRUSTED, "file:///var/cache/x/repo/");
  assertEquals(derived.id, "official");
  assertEquals(
    derived.toml,
    [
      "[[repo]]",
      'id = "official"',
      'url = "file:///var/cache/x/repo/"',
      "priority = 0",
      `signing_subject = "${SUBJECT}"`,
      `signing_issuer = "${ISSUER}"`,
      "",
    ].join("\n"),
  );
  assertThrows(
    () =>
      browserTrustedRepos(
        '[[repo]]\nid = "o"\nurl = "https://example.test/"\n',
        "file:///x/",
      ),
    Error,
    "does not trust YurtOS/yurt-packages",
  );
  assertThrows(
    () =>
      browserTrustedRepos(
        '[[repo]]\nid = "o"\nurl = "https://x/YurtOS/yurt-packages/"\nsigning_issuer = "i"\n',
        "file:///x/",
      ),
    Error,
    "no signing_subject",
  );
  assertThrows(
    () => browserTrustedRepos("[[repo]]\nurl = [1, 2]\n", "file:///x/"),
    Error,
    "cannot read",
  );
  assertThrows(
    () => browserTrustedRepos('[[repo]]\nid = "a\\U0001F600"\n', "file:///x/"),
    Error,
    "cannot read",
  );
});

Deno.test("paths the repository names stay inside the staged copy", () => {
  const enc = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  for (
    const url of [
      "../etc/passwd",
      "/etc/passwd",
      "packages/../../x.json",
      "file:///etc/passwd",
      "packages//x.json",
      "packages/%2e%2e/x.json",
      "packages/x.json#a",
      "packages/x.json?a",
      "a:b/x.json",
      "packages/.\t./x.json",
      "packages/x .json",
    ]
  ) {
    assertThrows(
      () =>
        parseIndex(enc({
          schema: 1,
          index_version: 1,
          packages: { x: { sha256: "", size: 1, url } },
        })),
      Error,
      "unsupported path",
    );
  }
  assertThrows(
    () =>
      parseIndex(enc({
        schema: 1,
        index_version: 1,
        packages: { "x;rm": { sha256: "", size: 1, url: "packages/x.json" } },
      })),
    Error,
    "bad package name",
  );
});

Deno.test("a tablet refuses what a desktop browser installs", () => {
  assertEquals(sizeRefusal(TABLET_MAX_BYTES, true), undefined);
  assertEquals(
    sizeRefusal(TABLET_MAX_BYTES + 1, true)?.includes("tablet"),
    true,
  );
  assertEquals(sizeRefusal(40 * 1024 * 1024, false), undefined);
  assertEquals(
    sizeRefusal(1024 * 1024 * 1024, false)?.includes("desktop app"),
    true,
  );
});

Deno.test("pkg update runs unless pkg's cache holds this index; the copy is removed", () => {
  const script = installScript("zsh", "official");
  const lines = script.split("\n");
  assertEquals(
    lines[0],
    `cleanup() { sudo rm -rf '${STAGING_DIR}'; rm -f "$err"; }`,
  );
  assertEquals(lines[1], "trap cleanup EXIT");
  assertEquals(
    lines.filter((line) => line.includes("sudo pkg --etc-root")),
    [
      `  sudo pkg --etc-root '${STAGING_DIR}/etc' --cache-root '${CACHE_ROOT}' update || exit 1`,
      `sudo pkg --etc-root '${STAGING_DIR}/etc' --cache-root '${CACHE_ROOT}' install 'zsh' 2>"$err"`,
      // Once more, after an update, when pkg says the signer changed.
      `  sudo pkg --etc-root '${STAGING_DIR}/etc' --cache-root '${CACHE_ROOT}' update || exit 1`,
      `  sudo pkg --etc-root '${STAGING_DIR}/etc' --cache-root '${CACHE_ROOT}' install 'zsh'`,
    ],
  );
  assertEquals(
    lines.includes(
      `if ! sudo cmp -s '${CACHE_ROOT}/official/current/index.json' '${STAGING_DIR}/repo/index.json'; then`,
    ),
    true,
  );
});

/** A repository of one package, served from memory. */
async function fakeRepo(
  archive: Uint8Array,
  extra: Partial<PackageVersion> = {},
  /** Further releases of greet the index lists. */
  more: PackageVersion[] = [],
) {
  const enc = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const url = "artifacts/greet/0.1.0/greet-0.1.0-yurt_0.yurtpkg";
  const meta = enc({
    name: "greet",
    versions: [
      version("0.1.0", "yurt_0", {
        url,
        size: archive.byteLength,
        sha256: await sha256Hex(archive),
        ...extra,
      }),
      ...more,
    ],
  });
  const files: Record<string, Uint8Array> = {
    "index.json": enc({
      schema: 1,
      index_version: 4,
      expires_at: "2099-01-01T00:00:00Z",
      packages: {
        greet: {
          sha256: await sha256Hex(meta),
          size: 1,
          url: "packages/greet.json",
        },
      },
    }),
    "index.json.bundle": enc("index bundle"),
    "packages/greet.json": meta,
    [url]: archive,
    [`${url}.bundle`]: enc("archive bundle"),
  };
  return (requested: string) => {
    const bytes = files[requested.slice(PACKAGE_REPO_URL.length)];
    return bytes === undefined
      ? Promise.reject(new Error(`404 ${requested}`))
      : Promise.resolve(bytes);
  };
}

/** The plan run fails at the first archive, as `pkg` does with none
 * staged; the install run gets `install`. */
const PLAN = {
  code: 1,
  stdout: "install greet 0.1.0-yurt_0\n",
  stderr: "Error: failed to fetch archive for greet\n",
};
const INSTALLED = {
  code: 0,
  stdout: "install greet 0.1.0-yurt_0\n",
  stderr: "",
};

function fakeHost(
  ...results: { code: number; stdout: string; stderr: string }[]
) {
  const runs: { files: StagedFile[]; script: string; dir: string }[] = [];
  // Every run stages at the one staging dir.
  const host: PackageHost = {
    readFile: () => Promise.resolve(new TextEncoder().encode(TRUSTED)),
    stageAndRun: (files, script) => {
      runs.push({ files, script, dir: STAGING_DIR });
      return Promise.resolve(results[runs.length - 1]);
    },
  };
  return { host, runs };
}

Deno.test("pkg plans the install; the page stages exactly what it names", async () => {
  const archive = new Uint8Array([1, 2, 3, 4, 5]);
  const fetcher = await fakeRepo(archive);
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  const messages: string[] = [];
  const output = await installPackage("greet", {
    host,
    tablet: false,
    fetcher,
    progress: (m) => messages.push(m),
    installing: () => messages.push(`installing: run ${runs.length + 1}`),
  });
  assertEquals(output, "install greet 0.1.0-yurt_0");
  assertEquals(runs.length, 2);
  const metadata = [
    "etc/yurt-pkg/trusted-repos.toml",
    "repo/index.json",
    "repo/index.json.bundle",
    "repo/packages/greet.json",
  ];
  const archives = [
    "repo/artifacts/greet/0.1.0/greet-0.1.0-yurt_0.yurtpkg",
    "repo/artifacts/greet/0.1.0/greet-0.1.0-yurt_0.yurtpkg.bundle",
  ];
  for (const [i, { files, script, dir }] of runs.entries()) {
    assertEquals(dir, STAGING_DIR);
    const staged = Object.fromEntries(
      files.map((f) => [f.path.slice(dir.length + 1), f.bytes]),
    );
    assertEquals(
      Object.keys(staged).sort(),
      (i === 0 ? metadata : [...metadata, ...archives]).sort(),
    );
    for (const [path, bytes] of Object.entries(staged)) {
      if (!path.startsWith("repo/")) continue;
      assertEquals(bytes, await fetcher(`${PACKAGE_REPO_URL}${path.slice(5)}`));
    }
    assertEquals(
      new TextDecoder().decode(staged["etc/yurt-pkg/trusted-repos.toml"])
        .includes(`url = "file://${dir}/repo/"`),
      true,
    );
    assertEquals(script, installScript("greet", "official"));
  }
  // Told of the installing run after the downloads, right before it.
  assertEquals(messages.at(-3)?.startsWith("greet: downloading"), true);
  assertEquals(messages.slice(-2), [
    "installing: run 2",
    "greet: verifying and installing (pkg install greet)",
  ]);
});

Deno.test("a relayed install by name runs the user's own pkg commands and stages nothing", async () => {
  const archive = new Uint8Array([1, 2, 3, 4, 5]);
  const fetcher = await fakeRepo(archive);
  const runs: { files: StagedFile[]; script: string }[] = [];
  const read: string[] = [];
  const host: PackageHost = {
    readFile: (path) => {
      read.push(path);
      return Promise.reject(new Error("no such file"));
    },
    stageAndRun: (files, script) => {
      runs.push({ files, script });
      return Promise.resolve(INSTALLED);
    },
  };
  const messages: string[] = [];
  const output = await installPackage("greet", {
    host,
    tablet: false,
    fetcher,
    progress: (m) => messages.push(m),
    relayed: true,
  });
  assertEquals(output, "install greet 0.1.0-yurt_0");
  assertEquals(runs, [{ files: [], script: relayedInstallScript("greet") }]);
  // Its installed list, for the size estimate; not the trust config.
  assertEquals(read, [INSTALLED_LIST_PATH]);
  const script = relayedInstallScript("greet");
  assertStringIncludes(script, "sudo pkg update || exit 1");
  assertStringIncludes(script, "sudo pkg install 'greet'; exit $?");
  assert(!script.includes("exec "), script);
  assert(!script.includes("--etc-root") && !script.includes("--cache-root"));
  assertEquals(
    messages.at(-1),
    "greet: installing (sudo pkg update && sudo pkg install greet)",
  );
});

Deno.test("a relayed install names pkg's cause when it fails", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1]));
  const host: PackageHost = {
    readFile: () => Promise.resolve(new Uint8Array()),
    stageAndRun: () =>
      Promise.resolve({
        code: 1,
        stdout: "",
        stderr:
          "failed to update official: fetch failed: HTTP fetch returned status 502\nError: one or more repository updates failed\n",
      }),
  };
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        relayed: true,
      }),
    Error,
    "pkg install greet failed: failed to update official",
  );
});

Deno.test("a relayed install on a tablet refuses what its estimate says is too big", async () => {
  const fetcher = await fakeRepo(new Uint8Array(TABLET_MAX_BYTES + 1));
  let ran = false;
  const host: PackageHost = {
    readFile: () => Promise.resolve(new Uint8Array()),
    stageAndRun: () => {
      ran = true;
      return Promise.resolve(INSTALLED);
    },
  };
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: true,
        fetcher,
        progress: () => {},
        relayed: true,
      }),
    Error,
    "tablet",
  );
  assertEquals(ran, false);
});

Deno.test("relayedInstallPlan adds the dependencies not installed yet, once each", () => {
  const meta = (name: string, size: number, depends: string[] = []) => ({
    bytes: new Uint8Array(),
    file: {
      name,
      versions: [
        version("1.0.0", "yurt_0", {
          size,
          depends: depends.map((dep) => ({ name: dep, req: "*" })),
        }),
      ],
    },
  });
  const catalog = {
    metadata: new Map([
      ["app", meta("app", 1, ["lib", "python"])],
      ["lib", meta("lib", 10, ["python", "app"])],
      ["python", meta("python", 100)],
    ]),
  } as unknown as Catalog;
  const names = (installed: string[]) =>
    relayedInstallPlan(catalog, "app", new Set(installed)).map((r) =>
      `${r.name}:${r.size}`
    );
  assertEquals(names([]), ["app:1", "lib:10", "python:100"]);
  assertEquals(names(["python"]), ["app:1", "lib:10"]);
  assertEquals(names(["app"]), []);
});

Deno.test("a relayed install with a broken installed list still runs, estimating high", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1]));
  let ran = false;
  const host: PackageHost = {
    readFile: () => Promise.resolve(new TextEncoder().encode("not a list")),
    stageAndRun: () => {
      ran = true;
      return Promise.resolve(INSTALLED);
    },
  };
  await installPackage("greet", {
    host,
    tablet: false,
    fetcher,
    progress: () => {},
    relayed: true,
  });
  assertEquals(ran, true);
});

Deno.test("a relayed install that goes silent is a stall, and runs pkg recover", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1]));
  const recovered: string[] = [];
  const host: PackageHost = {
    observesProgress: true,
    readFile: () => Promise.resolve(new Uint8Array()),
    // Never beats and never answers until given up on.
    stageAndRun: (_files, _script, watch) =>
      new Promise((_, reject) =>
        watch!.signal.addEventListener(
          "abort",
          () => reject(new Error("stopped watching")),
        )
      ),
    recover: () => {
      recovered.push("recover");
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  };
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        relayed: true,
        stallMs: 100,
        progressEveryMs: 10,
      }),
    InstallStalled,
  );
  assert(error.inSandbox);
  assertEquals(recovered, ["recover"]);
});

/** A host whose guest is watched (src/session_packages.ts): each run
 * beats `beats` times, `everyMs` apart, then answers; with `beats`
 * Infinity it never beats -- a sandbox that stopped answering
 * (yurtos-kernel#4170) -- and answers only after 3 s. */
function watchedHost(
  runs: { beats: number; everyMs: number; result: typeof PLAN }[],
) {
  const aborted: boolean[] = [];
  let n = 0;
  const host: PackageHost = {
    readFile: () => Promise.resolve(new TextEncoder().encode(TRUSTED)),
    observesProgress: true,
    stageAndRun: (_files, _script, watch) => {
      const { beats, everyMs, result } = runs[n++];
      const index = aborted.push(false) - 1;
      return new Promise((resolve, reject) => {
        let settled = false;
        watch?.signal.addEventListener("abort", () => {
          if (settled) return;
          aborted[index] = true;
          clearInterval(timer);
          clearTimeout(late);
          reject(new Error("stopped watching"));
        });
        let beaten = 0;
        // A hung run does answer, much later (3 s), so a broken stall check
        // fails the test rather than hanging it.
        const late = beats === Infinity
          ? setTimeout(() => {
            settled = true;
            clearInterval(timer);
            resolve(result);
          }, 3000)
          : undefined;
        const timer = setInterval(() => {
          if (beats === Infinity) return;
          if (beaten++ < beats) {
            watch?.alive();
            return;
          }
          clearInterval(timer);
          settled = true;
          resolve(result);
        }, everyMs);
      });
    },
  };
  return { host, aborted };
}

Deno.test("an install whose sandbox stops answering fails as stalled, not forever", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  // The plan answers; the install run hangs with no heartbeat.
  const { host, aborted } = watchedHost([
    { beats: 0, everyMs: 5, result: PLAN },
    { beats: Infinity, everyMs: 5, result: INSTALLED },
  ]);
  const messages: string[] = [];
  const started = Date.now();
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: (m) => messages.push(m),
        stallMs: 100,
      }),
    InstallStalled,
  );
  // A host that cannot run pkg recover: the sandbox needs a reload.
  assertEquals(
    error.message,
    "greet: the install stopped making progress (the sandbox's pkg did nothing for 0 s); pkg recover was not run (this sandbox cannot run it), so this sandbox may hold a half-installed package and takes no more installs",
  );
  assertEquals(error.recovered, false);
  // In the guest's run: the retry needs a fresh sandbox.
  assertEquals(error.inSandbox, true);
  // It gave up at the stall, and told the host to stop watching the run.
  assertEquals(Date.now() - started < 2000, true);
  assertEquals(aborted, [false, true]);
  assertEquals(
    messages.at(-1),
    "greet: verifying and installing (pkg install greet)",
  );
});

Deno.test("a download that stops is a stall outside the sandbox, and the install does nothing after it", async () => {
  const archive = new Uint8Array([1, 2, 3]);
  const repo = await fakeRepo(archive);
  // The archive's download sends nothing for 300 ms; the window is 100.
  const fetcher: Fetcher = (url) =>
    url.endsWith(".yurtpkg")
      ? new Promise((resolve) => setTimeout(() => resolve(repo(url)), 300))
      : repo(url);
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  const messages: string[] = [];
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: (m) => messages.push(m),
        stallMs: 100,
      }),
    InstallStalled,
  );
  assertEquals(error.inSandbox, false);
  assertEquals(
    error.message,
    "greet: the download stopped making progress (nothing arrived for 0 s)",
  );
  const said = messages.length;
  // The download finishes later: nothing is staged, run or said.
  await new Promise((resolve) => setTimeout(resolve, 400));
  assertEquals(runs.length, 1);
  assertEquals(messages.length, said);
});

Deno.test("a slow install that keeps beating is not stalled, however long", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  // The install run takes ~6x the stall window, beating all along.
  const { host } = watchedHost([
    { beats: 0, everyMs: 5, result: PLAN },
    { beats: 60, everyMs: 10, result: INSTALLED },
  ]);
  const output = await installPackage("greet", {
    host,
    tablet: false,
    fetcher,
    progress: () => {},
    stallMs: 100,
  });
  assertEquals(output, "install greet 0.1.0-yurt_0");
});

Deno.test("a run that beats but never finishes ends at the ceiling", async () => {
  // A pkg alive but blocked keeps the heartbeat going; the ceiling ends it.
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host, aborted } = watchedHost([
    { beats: 0, everyMs: 5, result: PLAN },
    { beats: 100, everyMs: 10, result: INSTALLED },
  ]);
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        stallMs: 100,
        runCeilingMs: 300,
      }),
    InstallStalled,
  );
  assertEquals(error.inSandbox, true);
  assertStringIncludes(
    error.message,
    "greet: the install ran past its time limit (the sandbox did not finish it in 0 s)",
  );
  assertEquals(aborted, [false, true]);
});

Deno.test("a host that cannot watch its runs is never called stalled during one", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  let n = 0;
  const host: PackageHost = {
    readFile: () => Promise.resolve(new TextEncoder().encode(TRUSTED)),
    // No observesProgress: a run longer than the window is no stall.
    stageAndRun: () =>
      new Promise((resolve) =>
        setTimeout(() => resolve(n++ === 0 ? PLAN : INSTALLED), 250)
      ),
  };
  const output = await installPackage("greet", {
    host,
    tablet: false,
    fetcher,
    progress: () => {},
    stallMs: 100,
  });
  assertEquals(output, "install greet 0.1.0-yurt_0");
});

Deno.test("pkg running out of memory (Safari) fails at once, with its own words", async () => {
  // pkg aborts: the Rust runtime's line, exit 134. Not a stall: the reason
  // reaches the page as it is, and the page offers Try again.
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host } = fakeHost(PLAN, {
    code: 134,
    stdout: "install greet 0.1.0-yurt_0\n",
    stderr: "memory allocation of 33554432 bytes failed\n",
  });
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
      }),
    Error,
    "pkg install greet failed: memory allocation of 33554432 bytes failed",
  );
});

Deno.test("a plan names only releases the index lists", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1]));
  const { host } = fakeHost({
    ...PLAN,
    stdout: "install greet 9.9.9-yurt_0\n",
  });
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
      }),
    Error,
    "pkg chose greet 9.9.9-yurt_0, which the index does not list",
  );
});

Deno.test("an install with nothing to install downloads nothing", async () => {
  let downloads = 0;
  const repo = await fakeRepo(new Uint8Array([1]));
  const fetcher = (url: string) => {
    if (url.endsWith(".yurtpkg")) downloads++;
    return repo(url);
  };
  const { host, runs } = fakeHost({
    code: 0,
    stdout: "nothing to install\n",
    stderr: "",
  });
  assertEquals(
    await installPackage("greet", {
      host,
      tablet: false,
      fetcher,
      progress: () => {},
      installing: () => fail("nothing is installed"),
    }),
    "nothing to install",
  );
  assertEquals([runs.length, downloads], [1, 0]);
});

Deno.test("a download that does not match the index is never handed over", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const corrupt = (url: string) =>
    url.endsWith(".yurtpkg")
      ? Promise.resolve(new Uint8Array([9, 9, 9]))
      : fetcher(url);
  const { host, runs } = fakeHost(PLAN);
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher: corrupt,
        progress: () => {},
      }),
    Error,
    "does not match its sha256",
  );
  // The plan only: the corrupt archive never reaches the guest.
  assertEquals(runs.length, 1);
});

Deno.test("a refusal from the guest's pkg names its cause, not its summary", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1]));
  const { host } = fakeHost({
    code: 1,
    stdout: "",
    stderr:
      "failed to update official: verification failed: invalid Sigstore bundle\n" +
      "Error: one or more repository updates failed\n",
  });
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
      }),
    Error,
    "pkg install greet failed: failed to update official: verification failed: invalid Sigstore bundle",
  );
});

Deno.test("the cause comes from pkg's errors, not from its other output", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1]));
  const { host } = fakeHost(PLAN, {
    code: 1,
    // pkg's warning says "failed" too, and comes first; a plan line in
    // stdout could name a package "...-error".
    stdout: "install greet 0.1.0-yurt_0\n",
    stderr: "warning: transaction t1 is failed; Repair the cause and run " +
      "pkg recover t1\nError: no space left on device\n",
  });
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
      }),
    Error,
    "pkg install greet failed: Error: no space left on device",
  );
});

Deno.test("a download larger than its limit stops before it is held whole", async () => {
  const real = globalThis.fetch;
  let pulled = 0;
  globalThis.fetch = () => {
    pulled = 0;
    return Promise.resolve(
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(1024));
            if (pulled === 100) controller.close();
          },
        }),
      ),
    );
  };
  try {
    await assertRejects(
      () => fetchWithProgress("https://example.test/x", 4096),
      Error,
      "larger than 4096 bytes",
    );
    assertEquals(pulled < 10, true, `pulled ${pulled} chunks`);
    const whole = await fetchWithProgress("https://example.test/x", 100 * 1024);
    assertEquals(whole.byteLength, 100 * 1024);
  } finally {
    globalThis.fetch = real;
  }
});

Deno.test("a release the page cannot fetch fails only its own install", async () => {
  for (
    const [extra, message] of [
      [{ url: "https://example.test/greet.yurtpkg" }, "unsupported path"],
      [{ url: "artifacts/%2e%2e/x.yurtpkg" }, "unsupported path"],
      [{ size: "big" as unknown as number }, "which the index does not list"],
    ] as const
  ) {
    const fetcher = await fakeRepo(new Uint8Array([1]), extra);
    const { host, runs } = fakeHost(PLAN);
    // The list still loads.
    await loadCatalog(fetcher);
    await assertRejects(
      () =>
        installPackage("greet", {
          host,
          tablet: false,
          fetcher,
          progress: () => {},
        }),
      Error,
      message,
    );
    assertEquals(runs.length, 1);
  }
});

Deno.test("a release the page cannot read is left out of the list, not fatal to it", () => {
  const file = parsePackageFile(
    new TextEncoder().encode(JSON.stringify({
      name: "x",
      versions: [
        null,
        { url: "a.yurtpkg" },
        version("2.0.0", "yurt_0", { size: -1 }),
        version("1.0.0", "yurt_0"),
      ],
    })),
  );
  assertEquals(file.versions.length, 1);
  assertEquals(latestRelease(file)?.version, "1.0.0");
});

Deno.test("the worker writes only inside the staging dir", () => {
  const file = (path: string) => ({ path, bytes: new Uint8Array() });
  assertEquals(onlyStaged([file(`${STAGING_DIR}/repo/index.json`)]), true);
  for (
    const path of [
      "/etc/passwd",
      STAGING_DIR,
      `${STAGING_DIR}-other/x`,
      `${STAGING_DIR}/repo/../../../etc/passwd`,
      `${STAGING_DIR}/./x`,
      `${STAGING_DIR}//x`,
      `${STAGING_DIR}/repo/`,
    ]
  ) {
    assertEquals(
      onlyStaged([file(`${STAGING_DIR}/repo/index.json`), file(path)]),
      false,
      path,
    );
  }
});

/** An {@link ArchiveCache} in memory, recording what it was asked. */
function memoryCache(seed: Record<string, Uint8Array> = {}) {
  const store = new Map(Object.entries(seed));
  const log: string[] = [];
  const cache: ArchiveCache = {
    get: (url) => {
      log.push(`get ${url}`);
      return Promise.resolve(store.get(url));
    },
    put: (url, bytes) => {
      log.push(`put ${url}`);
      store.set(url, bytes);
      return Promise.resolve();
    },
    delete: (url) => {
      log.push(`delete ${url}`);
      store.delete(url);
      return Promise.resolve();
    },
    keepOnly: (keys) => {
      for (const k of [...store.keys()]) if (!keys.includes(k)) store.delete(k);
      return Promise.resolve();
    },
  };
  return { cache, store, log };
}

/** A cache entry's key: the archive's sha256, as the index names it. */
const key = async (archive: Uint8Array) => `sha256:${await sha256Hex(archive)}`;

const GREET_URL =
  `${PACKAGE_REPO_URL}artifacts/greet/0.1.0/greet-0.1.0-yurt_0.yurtpkg`;

Deno.test("a pinned set is one exact `pkg install` and must plan exactly the pinned releases", async () => {
  const archive = new Uint8Array([1, 2, 3]);
  const fetcher = await fakeRepo(archive);
  const pin = {
    name: "greet",
    version: "0.1.0",
    build: "yurt_0",
    sha256: await sha256Hex(archive),
    size: archive.byteLength,
  };
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  const messages: string[] = [];
  await installPackage({ label: "Greet", releases: [pin] }, {
    host,
    tablet: false,
    fetcher,
    progress: (m) => messages.push(m),
  });
  for (const { script } of runs) {
    assertEquals(script, installScript(["greet@0.1.0-yurt_0"], "official"));
  }
  assertEquals(
    messages.at(-1),
    "Greet: verifying and installing (pkg install greet@0.1.0-yurt_0)",
  );
  // The repository's release is not the one this page pins.
  for (const other of [{ sha256: "f".repeat(64) }, { size: 99 }]) {
    const { host: refusing } = fakeHost(PLAN, INSTALLED);
    await assertRejects(
      () =>
        installPackage({ label: "Greet", releases: [{ ...pin, ...other }] }, {
          host: refusing,
          tablet: false,
          fetcher,
          progress: () => {},
        }),
      Error,
      "is not the 0.1.0-yurt_0 this install expects",
    );
  }
  // pkg chose a release (a dependency) the index lists but the page does
  // not pin.
  const enc = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const libx = enc({ name: "libx", versions: [version("1.0.0", "yurt_0")] });
  const withLibx = async (url: string) => {
    const path = url.slice(PACKAGE_REPO_URL.length);
    if (path === "packages/libx.json") return libx;
    const bytes = await fetcher(url);
    if (path !== "index.json") return bytes;
    const index = JSON.parse(new TextDecoder().decode(bytes));
    index.packages.libx = { sha256: "", size: 1, url: "packages/libx.json" };
    return enc(index);
  };
  const { host: extra } = fakeHost({
    ...PLAN,
    stdout: "install greet 0.1.0-yurt_0\ninstall libx 1.0.0-yurt_0\n",
  });
  await assertRejects(
    () =>
      installPackage({ label: "Greet", releases: [pin] }, {
        host: extra,
        tablet: false,
        fetcher: withLibx,
        progress: () => {},
      }),
    Error,
    "pkg chose libx 1.0.0-yurt_0, which this page does not pin",
  );
});

Deno.test("a cached archive that is still the release is used without a download", async () => {
  const archive = new Uint8Array([4, 5, 6]);
  const repo = await fakeRepo(archive);
  const fetched: string[] = [];
  const fetcher = (url: string) => {
    fetched.push(url);
    return repo(url);
  };
  const { cache, log } = memoryCache({
    [await key(archive)]: archive,
    [`${await key(archive)}.bundle`]: new TextEncoder().encode(
      '"archive bundle"',
    ),
  });
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  await installPackage("greet", {
    host,
    tablet: false,
    fetcher,
    cache,
    progress: () => {},
  });
  assertEquals(fetched.includes(GREET_URL), false);
  assertEquals(fetched.includes(`${GREET_URL}.bundle`), false);
  const staged = runs[1].files.find((f) => f.path.endsWith(".yurtpkg"));
  assertEquals(staged?.bytes, archive);
  assertEquals(log.some((l) => l.startsWith("put")), false);
});

Deno.test("a server's page installs by the entry's id, never with a cached signature", async () => {
  // The same archive may carry another signature once the operator points
  // the id, or its signer, at another repository.
  const archive = new Uint8Array([4, 5, 6]);
  const bundle = `${await key(archive)}.bundle`;
  const { cache, log } = memoryCache({
    [await key(archive)]: archive,
    [bundle]: new TextEncoder().encode('"another signer\'s bundle"'),
  });
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  // The image's own file, not the one the boot left pkg.
  const readFile = host.readFile;
  host.readFile = (path) =>
    path === IMAGE_TRUSTED_REPOS_PATH
      ? readFile(path)
      : Promise.resolve(new Uint8Array());
  await installPackage("greet", {
    host,
    tablet: false,
    fetcher: await fakeRepo(archive),
    cache,
    repoId: "official",
    progress: () => {},
  });
  const staged = (end: string) =>
    new TextDecoder().decode(
      runs[1].files.find((f) => f.path.endsWith(end))?.bytes,
    );
  assertEquals(staged(".yurtpkg.bundle"), '"archive bundle"');
  assertEquals(log.filter((line) => line.endsWith(bundle)), []);
  assertStringIncludes(staged("trusted-repos.toml"), 'id = "official"');
  await assertRejects(
    async () =>
      installPackage("greet", {
        host: fakeHost(PLAN, INSTALLED).host,
        tablet: false,
        fetcher: await fakeRepo(archive),
        repoId: "corp",
        progress: () => {},
      }),
    Error,
    'has no repository "corp"',
  );
});

Deno.test("a server's page installs a name only by the image's own file, and forgets no signature", async () => {
  // As when the boot could not keep that file: the terminal has no packages.
  const without = fakeHost(PLAN, INSTALLED);
  const readFile = without.host.readFile;
  without.host.readFile = (path) =>
    path === IMAGE_TRUSTED_REPOS_PATH
      ? Promise.reject(new Error("is a directory"))
      : readFile(path);
  const archive = new Uint8Array([4, 5, 6]);
  const { cache, log } = memoryCache();
  const install = async (host: PackageHost) =>
    await installPackage("greet", {
      host,
      tablet: false,
      fetcher: await fakeRepo(archive),
      cache,
      repoId: "official",
      // The relay is up; the entry is picked again all the same.
      relayed: true,
      progress: () => {},
    });
  await assertRejects(
    () => install(without.host),
    Error,
    "trusted-repos.image.toml",
  );
  assertEquals(without.runs.length, 0);
  const refused = fakeHost(PLAN, { code: 1, stdout: "", stderr: "no" });
  await assertRejects(() => install(refused.host));
  assertStringIncludes(
    new TextDecoder().decode(
      refused.runs[0].files.find((f) => f.path.endsWith("trusted-repos.toml"))
        ?.bytes,
    ),
    'id = "official"',
  );
  assertEquals(log.filter((line) => line.endsWith(".bundle")), []);
  // The Suspend/Resume check's sandbox: no page chose an entry in it, so it
  // names the file that holds them all.
  const check = fakeHost(PLAN, INSTALLED);
  check.host.readFile = without.host.readFile;
  await installPackage("greet", {
    host: check.host,
    tablet: false,
    fetcher: await fakeRepo(archive),
    repoId: "official",
    trustedReposPath: TRUSTED_REPOS_PATH,
    progress: () => {},
  });
  assertEquals(check.runs.length, 2);
});

Deno.test("a cached archive that is not the release is dropped and downloaded again", async () => {
  const archive = new Uint8Array([7, 8, 9]);
  const fetcher = await fakeRepo(archive);
  const { cache, store, log } = memoryCache({
    [await key(archive)]: new Uint8Array([0, 0, 0]),
  });
  const { host } = fakeHost(PLAN, INSTALLED);
  await installPackage("greet", {
    host,
    tablet: false,
    fetcher,
    cache,
    progress: () => {},
  });
  assertEquals(log.includes(`delete ${await key(archive)}`), true);
  assertEquals(store.get(await key(archive)), archive);
});

Deno.test("what pkg refused is not kept for the next try", async () => {
  const archive = new Uint8Array([1]);
  const fetcher = await fakeRepo(archive);
  const { cache, store } = memoryCache({
    [await key(archive)]: archive,
    [`${await key(archive)}.bundle`]: new Uint8Array([9]),
  });
  const { host } = fakeHost(PLAN, {
    code: 1,
    stdout: "",
    stderr: "Error: archive signature verification failed for greet\n",
  });
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        cache,
        progress: () => {},
      }),
    Error,
    "signature",
  );
  assertEquals(store.size, 0);
});

Deno.test("a signature downloaded on a failed try is not kept for the next", async () => {
  const archive = new Uint8Array([2]);
  const fetcher = await fakeRepo(archive);
  const { cache, store } = memoryCache();
  const { host } = fakeHost(PLAN, {
    code: 1,
    stdout: "",
    stderr: "Error: archive signature verification failed for greet\n",
  });
  await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        cache,
        progress: () => {},
      }),
    Error,
    "signature",
  );
  assertEquals(store.has(`${await key(archive)}.bundle`), false);
  // The archive matched its sha256, so it may stay.
  assertEquals(store.get(await key(archive)), archive);
});

/** A catalog of these packages' releases, as `version-build` strings
 * (`!` marks a yanked one). */
function catalogOf(releases: Record<string, string[]>): Catalog {
  const metadata = new Map<string, { bytes: Uint8Array; file: PackageFile }>();
  const packages: Record<
    string,
    { sha256: string; size: number; url: string }
  > = {};
  for (const [name, list] of Object.entries(releases)) {
    const versions = list.map((r) => {
      const yanked = r.startsWith("!");
      const [v, b] = r.replace("!", "").split("@");
      return {
        ...version(v, b, {
          sha256: `${name}${v}${b}`.padEnd(64, "0").slice(0, 64),
          size: 10,
        }),
        yanked,
      };
    });
    metadata.set(name, { bytes: new Uint8Array(), file: { name, versions } });
    packages[name] = { sha256: "", size: 0, url: `packages/${name}.json` };
  }
  return {
    index: { schema: 1, index_version: 1, expires_at: "", packages },
    indexBytes: new Uint8Array(),
    indexBundle: new Uint8Array(),
    metadata,
  };
}

const SET = ["python", "numpy", "pyzmq", "jupyter-kernel"];

Deno.test("the newest complete set wins; a partly published newer one is ignored", () => {
  const catalog = catalogOf({
    python: ["3.14.7@yurt_0", "3.14.7@yurt_1", "3.14.8@yurt_2"],
    numpy: ["2.5.0@yurt_0", "2.5.0@yurt_1", "2.5.1@yurt_2"],
    pyzmq: ["26.4.0@yurt_0", "26.4.0@yurt_1", "26.4.0@yurt_2"],
    // Set 2 is not complete: jupyter-kernel's is still to be published.
    "jupyter-kernel": ["0.0.1@yurt_0", "0.0.1@yurt_1"],
  });
  const set = resolveSet(catalog, SET);
  assertEquals(set.map((r) => `${r.name}@${r.version}-${r.build}`), [
    "python@3.14.7-yurt_1",
    "numpy@2.5.0-yurt_1",
    "pyzmq@26.4.0-yurt_1",
    "jupyter-kernel@0.0.1-yurt_1",
  ]);
});

Deno.test("a package on its own: a newer version beats an older one's higher build", () => {
  // go 1.28.0-rc1's builds start again at yurt_1, and 1.28.0-devel had six.
  const go = catalogOf({ go: ["1.28.0-devel@yurt_6", "1.28.0-rc1@yurt_1"] });
  assertEquals(resolveSet(go, ["go"]).map(pkgSpec), ["go@1.28.0-rc1-yurt_1"]);
  // Packages of one set keep to their common build: numpy's yurt_1 was built
  // for an older Python than 3.15.0.
  const python = catalogOf({
    python: ["3.14.7@yurt_1", "3.14.7@yurt_11", "3.15.0@yurt_1"],
    numpy: ["2.5.0@yurt_1", "2.5.0@yurt_11"],
  });
  assertEquals(
    resolveSet(python, ["python", "numpy"]).map(pkgSpec),
    ["python@3.14.7-yurt_11", "numpy@2.5.0-yurt_11"],
  );
});

Deno.test("the command line tools resolve on their own, whatever their build is called", () => {
  const catalog = catalogOf({
    python: ["3.14.7@yurt_0", "3.14.7@yurt_1"],
    // yurt_N builds that differ from the set's, and a build "1": none of
    // them takes part in the set's common build.
    zsh: ["5.9.0@yurt_0", "5.9.0@yurt_3"],
    make: ["4.4.1@yurt_0"],
    jq: ["1.8.1@1", "1.8.2@1"],
    sqlite: ["3.53.1@yurt_2"],
    zstd: ["1.5.7@1"],
    xz: ["5.8.1@1", "!5.9.0@1"],
  });
  assertEquals(
    resolveSet(catalog, ["python", ...TOOL_PACKAGES]).map((r) =>
      `${r.name}@${r.version}-${r.build}`
    ),
    [
      "python@3.14.7-yurt_1",
      "zsh@5.9.0-yurt_3",
      "make@4.4.1-yurt_0",
      "jq@1.8.2-1",
      "sqlite@3.53.1-yurt_2",
      "zstd@1.5.7-1",
      "xz@5.8.1-1",
    ],
  );
  // pkg splits a build off a spec only when it is yurt_N: jq@1.8.2-1
  // would read as a semver prerelease no release is.
  assertEquals(
    resolveSet(catalog, ["python", ...TOOL_PACKAGES]).map(pkgSpec),
    [
      "python@3.14.7-yurt_1",
      "zsh@5.9.0-yurt_3",
      "make@4.4.1-yurt_0",
      "jq@1.8.2",
      "sqlite@3.53.1-yurt_2",
      "zstd@1.5.7",
      "xz@5.8.1",
    ],
  );
  // A tool the repository lacks is a set it does not offer.
  const noXz = { ...catalog, metadata: new Map(catalog.metadata) };
  noXz.metadata.delete("xz");
  assertThrows(
    () => resolveSet(noXz, ["python", ...TOOL_PACKAGES]),
    SetNotOffered,
  );
});

Deno.test("a yanked member takes its set out; no complete set is an error", () => {
  const catalog = catalogOf({
    python: ["3.14.7@yurt_0", "!3.14.7@yurt_1"],
    numpy: ["2.5.0@yurt_0", "2.5.0@yurt_1"],
    pyzmq: ["26.4.0@yurt_0", "26.4.0@yurt_1"],
    "jupyter-kernel": ["0.0.1@yurt_0", "0.0.1@yurt_1"],
  });
  assertEquals(resolveSet(catalog, SET)[0].build, "yurt_0");
  assertThrows(
    () =>
      resolveSet(
        catalogOf({
          python: ["3.14.7@yurt_1"],
          numpy: ["2.5.0@yurt_0"],
          pyzmq: ["26.4.0@yurt_0"],
          "jupyter-kernel": ["0.0.1@yurt_0"],
        }),
        SET,
      ),
    Error,
    "no complete set",
  );
});

Deno.test("a set member the page cannot fetch takes its set out", () => {
  const catalog = catalogOf({
    python: ["3.14.7@yurt_0", "3.14.7@yurt_1"],
    numpy: ["2.5.0@yurt_0", "2.5.0@yurt_1"],
    pyzmq: ["26.4.0@yurt_0", "26.4.0@yurt_1"],
    "jupyter-kernel": ["0.0.1@yurt_0", "0.0.1@yurt_1"],
  });
  catalog.metadata.get("numpy")!.file.versions[1].url =
    "https://elsewhere.example/numpy.yurtpkg";
  const set = resolveSet(catalog, SET);
  assertEquals(set.map((r) => r.build), [
    "yurt_0",
    "yurt_0",
    "yurt_0",
    "yurt_0",
  ]);
  assertEquals(
    set[0].url,
    catalog.metadata.get("python")!.file.versions[0].url,
  );
});

Deno.test("a set's install keeps only its own cache entries", async () => {
  const archive = new Uint8Array([3, 1, 4]);
  const fetcher = await fakeRepo(archive);
  const { cache, store } = memoryCache({
    "sha256:old": new Uint8Array([1]),
    "sha256:old.bundle": new Uint8Array([1]),
  });
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  await installPackage({ label: "Greet", set: ["greet"] }, {
    host,
    tablet: false,
    fetcher,
    cache,
    progress: () => {},
  });
  assertEquals(
    runs[0].script,
    installScript(["greet@0.1.0-yurt_0"], "official"),
  );
  assertEquals(
    [...store.keys()].sort(),
    [await key(archive), `${await key(archive)}.bundle`].sort(),
  );
});

Deno.test("a set's install lets pkg add a dependency outside the set; a pinned list does not", async () => {
  const archive = new Uint8Array([5, 5]);
  const { fetcher } = await withLibx(await fakeRepo(archive));
  const plan = {
    ...PLAN,
    stdout: "install libx 1.0.0-yurt_0\ninstall greet 0.1.0-yurt_0\n",
  };
  const { host, runs } = fakeHost(plan, INSTALLED);
  const messages: string[] = [];
  await installPackage({ label: "Greet", set: ["greet"] }, {
    host,
    tablet: false,
    fetcher,
    progress: (m) => messages.push(m),
  });
  // The dependency is named, with its size, before anything downloads.
  const also = messages.indexOf("Greet: also installs libx (1 B)");
  assertEquals(
    also > 0 && also < messages.findIndex((m) => m.includes("downloading")),
    true,
  );
  // Its download says it is one, so the line that stays says so too.
  assertEquals(
    messages.some((m) =>
      m.startsWith("Greet: downloading libx (a dependency) ")
    ),
    true,
  );
  assertEquals(
    messages.some((m) => m.startsWith("Greet: downloading greet (")),
    false,
  );
  assertEquals(
    runs[1].files.some((f) => f.path.endsWith("libx-1.0.0-yurt_0.yurtpkg")),
    true,
  );
});

/** `base`'s repository with a dependency, libx 1.0.0-yurt_0, added. */
async function withLibx(base: (url: string) => Promise<Uint8Array>) {
  const enc = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const depArchive = new Uint8Array([6]);
  const depUrl = "artifacts/libx/1.0.0/libx-1.0.0-yurt_0.yurtpkg";
  const libx = enc({
    name: "libx",
    versions: [version("1.0.0", "yurt_0", {
      url: depUrl,
      size: 1,
      sha256: await sha256Hex(depArchive),
    })],
  });
  const fetcher = async (url: string) => {
    const path = url.slice(PACKAGE_REPO_URL.length);
    if (path === "packages/libx.json") return libx;
    if (path === depUrl) return depArchive;
    if (path === `${depUrl}.bundle`) return enc("bundle");
    const bytes = await base(url);
    if (path !== "index.json") return bytes;
    const index = JSON.parse(new TextDecoder().decode(bytes));
    index.packages.libx = { sha256: "", size: 1, url: "packages/libx.json" };
    return enc(index);
  };
  return { fetcher, depArchive };
}

Deno.test("a pinned list that must verify all: others allowed, no plan may skip a pin", async () => {
  const archive = new Uint8Array([5, 5]);
  const { fetcher, depArchive } = await withLibx(await fakeRepo(archive));
  const pin = {
    name: "greet",
    version: "0.1.0",
    build: "yurt_0",
    sha256: await sha256Hex(archive),
    size: archive.byteLength,
  };
  const request = {
    label: "Greet",
    releases: [pin],
    othersAllowed: true,
    verifyAll: true,
  };
  const options = (host: PackageHost) => ({
    host,
    tablet: false,
    fetcher,
    progress: () => {},
  });
  // pkg adds a dependency the page does not pin: allowed, and kept in
  // the cache with the pins; the set before is dropped.
  const { host, runs } = fakeHost({
    ...PLAN,
    stdout: "install libx 1.0.0-yurt_0\ninstall greet 0.1.0-yurt_0\n",
  }, INSTALLED);
  const { cache, store } = memoryCache({
    "sha256:old": new Uint8Array([1]),
    "sha256:old.bundle": new Uint8Array([1]),
  });
  await installPackage(request, { ...options(host), cache });
  assertEquals(
    runs[1].files.some((f) => f.path.endsWith("libx-1.0.0-yurt_0.yurtpkg")),
    true,
  );
  assertEquals(
    [...store.keys()].sort(),
    [
      await key(archive),
      `${await key(archive)}.bundle`,
      await key(depArchive),
      `${await key(depArchive)}.bundle`,
    ].sort(),
  );
  // A run that installs nothing verified nothing.
  const { host: done } = fakeHost({
    code: 0,
    stdout: "nothing to install\n",
    stderr: "",
  });
  await assertRejects(
    () => installPackage(request, options(done)),
    Error,
    "Greet: pkg verified nothing: greet@0.1.0-yurt_0 is already installed",
  );
  // A planning run pkg refused names pkg's cause, not the pins.
  const { host: refused } = fakeHost({
    code: 1,
    stdout: "",
    stderr: "Error: index signature verification failed\n",
  });
  await assertRejects(
    () => installPackage(request, options(refused)),
    Error,
    "pkg install Greet failed: Error: index signature verification failed",
  );
  // A plan that leaves a pin out would not verify it.
  const { host: partial } = fakeHost({
    ...PLAN,
    stdout: "install libx 1.0.0-yurt_0\n",
  });
  await assertRejects(
    () => installPackage(request, options(partial)),
    Error,
    "Greet: pkg's plan does not fetch greet@0.1.0-yurt_0, so it would not verify them",
  );
});

Deno.test("a checked catalog refuses metadata the index does not name, and an expired index", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1]));
  // fakeRepo's index names each metadata file's real sha256.
  await loadCatalog(fetcher, PACKAGE_REPO_URL, true, new Date("2026-10-27"));
  const tampered = async (url: string) => {
    const bytes = await fetcher(url);
    if (!url.endsWith("packages/greet.json")) return bytes;
    const file = JSON.parse(new TextDecoder().decode(bytes));
    file.versions[0].sha256 = "0".repeat(64);
    return new TextEncoder().encode(JSON.stringify(file));
  };
  await assertRejects(
    () => loadCatalog(tampered, PACKAGE_REPO_URL, true),
    Error,
    "does not match the index's sha256",
  );
  // Unchecked, as for an install the guest's pkg verifies: accepted.
  await loadCatalog(tampered);
  // fakeRepo's index expires 2099-01-01; 30 days' grace past it, no more.
  await loadCatalog(fetcher, PACKAGE_REPO_URL, true, new Date("2099-01-30"));
  await assertRejects(
    () => loadCatalog(fetcher, PACKAGE_REPO_URL, true, new Date("2099-02-01")),
    Error,
    "expired",
  );
});

/** A package's row as the panel makes it, with its Install button. */
function packageRow(name: string) {
  return {
    row: { hidden: false },
    button: {
      dataset: { package: name } as { package?: string },
      textContent: "Install" as string | null,
      disabled: false,
    },
  };
}

/** The rows listed, as the user sees them: name, button text, clickable. */
function shown(rows: ReturnType<typeof packageRow>[]) {
  return rows.filter(({ row }) => !row.hidden).map(({ button }) => [
    button.dataset.package,
    button.textContent,
    !button.disabled,
  ]);
}

Deno.test("markInstalled marks the known packages Installed, disabled, and the rest Install", () => {
  const rows = [packageRow("git"), packageRow("rtk"), packageRow("numpy")];
  markInstalled(rows, new Set(["numpy", "git"]), new Set(), false);
  assertEquals(shown(rows), [
    ["git", "Installed", false],
    ["rtk", "Install", true],
    ["numpy", "Installed", false],
  ]);
  // While an install runs, none can be clicked; what is installed stays so.
  markInstalled(rows, new Set(["numpy", "git", "rtk"]), new Set(), true);
  assertEquals(shown(rows), [
    ["git", "Installed", false],
    ["rtk", "Installed", false],
    ["numpy", "Installed", false],
  ]);
  markInstalled(rows, new Set(), new Set(), true);
  assertEquals(shown(rows), [
    ["git", "Install", false],
    ["rtk", "Install", false],
    ["numpy", "Install", false],
  ]);
});

Deno.test("markInstalled leaves out what the image has outside pkg, and python-seal", () => {
  const rows = ["busybox", "python-dev", "python-seal", "rtk", "zsh"].map(
    packageRow,
  );
  markInstalled(rows, new Set(), new Set(["zsh", "busybox"]), false);
  assertEquals(shown(rows), [
    ["python-dev", "Install", true],
    ["rtk", "Install", true],
  ]);
  // pkg's list wins over the image: a command pkg put there is listed
  // Installed. python-seal stays out, even once installed.
  markInstalled(
    rows,
    new Set(["rtk", "python-seal"]),
    new Set(["zsh", "rtk"]),
    false,
  );
  assertEquals(shown(rows), [
    ["busybox", "Install", true],
    ["python-dev", "Install", true],
    ["rtk", "Installed", false],
  ]);
  // Each package left out by name says why.
  assertEquals([...NOT_LISTED.keys()], ["python-seal", "python-browser"]);
  for (const why of NOT_LISTED.values()) assert(why.length > 0);
});

/** Runs a probe with the host's own shell. */
async function hostExec(cmd: string) {
  const out = await new Deno.Command("/bin/sh", {
    args: ["-c", cmd],
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { code: out.code, stdout: new TextDecoder().decode(out.stdout) };
}

Deno.test("packagesInImage finds the packages whose command the image has outside pkg", async () => {
  // An image with commands outside pkg: zsh, make and pkg in /bin, zstd in
  // /usr/bin, BusyBox's applets as symlinks (the slim image has curl and
  // pkg there, since yurt-ports#369); and
  // pkg's list naming what it installed.
  const root = await Deno.makeTempDir({ prefix: "packages-in-image-" });
  try {
    for (
      const dir of [
        "bin",
        "usr/bin",
        "usr/local/bin",
        "etc",
        "var/lib/yurt-pkg",
      ]
    ) {
      await Deno.mkdir(`${root}/${dir}`, { recursive: true });
    }
    for (
      const path of [
        "bin/busybox",
        "bin/make",
        "bin/zsh",
        "usr/bin/zstd",
        "usr/bin/git",
        "usr/local/bin/rtk",
        "etc/pkg",
      ]
    ) {
      await Deno.writeTextFile(`${root}/${path}`, "");
    }
    // An applet: a package `wget` would install beside it, not over it.
    await Deno.symlink("busybox", `${root}/bin/wget`);
    await Deno.symlink("python3", `${root}/usr/local/bin/python`);
    await Deno.writeTextFile(
      `${root}${INSTALLED_LIST_PATH}`,
      "git\t2.55.0\tyurt_0\nrtk\t0.50.0\t1\n",
    );
    const ran: string[] = [];
    const exec = (cmd: string) => {
      ran.push(cmd);
      return hostExec(cmd);
    };
    const names = [
      "busybox",
      "git",
      "make",
      "pkg",
      "python",
      "rtk",
      "wget",
      "zsh",
      "zstd",
    ];
    // git and rtk are pkg's; pkg here is in /etc, no command directory.
    assertEquals(
      [...await packagesInImage(names, exec, root)].sort(),
      ["busybox", "make", "zsh", "zstd"],
    );
    assertEquals(ran.length, 1);
    // No names, no process.
    assertEquals((await packagesInImage([], exec, root)).size, 0);
    assertEquals(ran.length, 1);
    // No pkg state at all: nothing is pkg's.
    await Deno.remove(`${root}${INSTALLED_LIST_PATH}`);
    assertEquals(
      [...await packagesInImage(names, exec, root)].sort(),
      ["busybox", "git", "make", "rtk", "zsh", "zstd"],
    );
    // pkg's database without its list: what pkg manages is unknown.
    await Deno.writeTextFile(`${root}${INSTALLED_DB_PATH}`, "");
    assertEquals((await packagesInImage(names, exec, root)).size, 0);
    // A list that cannot be read is a failed probe, not an empty list.
    await Deno.mkdir(`${root}${INSTALLED_LIST_PATH}`);
    await assertRejects(
      () => packagesInImage(names, exec, root),
      Error,
      "exit 3",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("packagesInImage refuses a name that is not a package name, and a failed probe", async () => {
  const exec = () => Promise.resolve({ code: 0, stdout: "" });
  await assertRejects(
    () => packagesInImage(["zsh", "a;rm -rf /"], exec),
    Error,
    "not a package name",
  );
  await assertRejects(
    () =>
      packagesInImage(
        ["zsh"],
        () => Promise.resolve({ code: 2, stdout: "zsh\n" }),
      ),
    Error,
    "exit 2",
  );
  // Only names asked about count, whatever else the output says.
  const found = await packagesInImage(
    ["zsh"],
    () => Promise.resolve({ code: 0, stdout: "zsh\nrtk\n\n" }),
  );
  assertEquals([...found], ["zsh"]);
});

Deno.test("plannedInstalls is the package and what pkg's plan installed with it", () => {
  assertEquals(
    plannedInstalls(
      "install libx 1.0.0-yurt_0\ninstall greet 0.1.0-yurt_0\n",
      "greet",
    ),
    ["libx", "greet"],
  );
  // Already there: no plan, but it is installed.
  assertEquals(plannedInstalls("nothing to install\n", "greet"), ["greet"]);
  // Only pkg's own plan lines, anchored.
  assertEquals(
    plannedInstalls("will install foo next\n  install bar 1\n", "greet"),
    ["greet"],
  );
});

Deno.test("a set's install says which releases its own index read resolved to", async () => {
  const fetcher = await fakeRepo(new Uint8Array([3, 1, 4]));
  const { host } = fakeHost(PLAN, INSTALLED);
  const resolved: string[][] = [];
  await installPackage({ label: "Greet", set: ["greet"] }, {
    host,
    tablet: false,
    fetcher,
    cache: memoryCache({}).cache,
    progress: () => {},
    resolved: (releases) =>
      resolved.push(releases.map((r) => `${r.name}@${r.version}-${r.build}`)),
  });
  assertEquals(resolved, [["greet@0.1.0-yurt_0"]]);
});

Deno.test("the run ceiling leaves a slowed tab's run room: twenty minutes", () => {
  // Hidden desktop Safari ran Python's install run in 538 s, past the old
  // five minutes, while pkg was still working; the no-progress check
  // stays the fast guard against a sandbox that stopped.
  assertEquals(INSTALL_RUN_CEILING_MS, 20 * 60_000);
  assertEquals(INSTALL_STALL_MS, 60_000);
});

/** `watchedHost`, with pkg's recovery answering `recover` (or hanging). */
function recoveringHost(
  runs: Parameters<typeof watchedHost>[0],
  recover:
    | { code: number; stdout: string; stderr: string }
    | "hang"
    // Beats every `everyMs`, `beats` times (or forever), then answers.
    | { beats: number; everyMs: number; result: typeof PLAN },
) {
  const watched = watchedHost(runs);
  const events: string[] = [];
  const host: PackageHost = {
    ...watched.host,
    stageAndRun: (files, script, watch) => {
      events.push("run");
      watch?.signal.addEventListener("abort", () => events.push("abort"));
      return watched.host.stageAndRun(files, script, watch);
    },
    recover: (watch) => {
      events.push("recover");
      if (recover !== "hang" && "code" in recover) {
        return Promise.resolve(recover);
      }
      return new Promise((resolve, reject) => {
        let beaten = 0;
        const timer = recover === "hang" ? undefined : setInterval(() => {
          if (beaten++ < recover.beats) return watch.alive();
          clearInterval(timer);
          resolve(recover.result);
        }, recover.everyMs);
        watch.signal.addEventListener("abort", () => {
          clearInterval(timer);
          reject(new Error("stopped watching"));
        });
      });
    },
  };
  return { host, events };
}

Deno.test("a run past the ceiling, still beating, runs no recovery: it would wait on pkg's lock", async () => {
  // The run's pkg is alive and holds pkg's lock; pkg recover would wait
  // for it, beating, for another whole ceiling.
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host, events } = recoveringHost([
    { beats: 0, everyMs: 5, result: PLAN },
    { beats: 100, everyMs: 10, result: INSTALLED },
  ], { code: 0, stdout: "", stderr: "" });
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        stallMs: 100,
        runCeilingMs: 300,
      }),
    InstallStalled,
  );
  assertEquals(events.includes("recover"), false);
  assertEquals(error.ceiling, true);
  assertEquals(error.recovered, false);
  assertStringIncludes(error.message, "did not finish it in 0 s");
  assertStringIncludes(error.message, "holds pkg's lock");
  // It says recovery was not run, not that it ran and failed.
  assertStringIncludes(error.message, "pkg recover was not run");
  assertEquals(error.recoveryRan, false);
  assertStringIncludes(stalledSandboxWhy(error), "past its time limit");
  assertStringIncludes(error.message, "takes no more installs");
});

const HUNG_RUN = [
  { beats: 0, everyMs: 5, result: PLAN },
  { beats: Infinity, everyMs: 5, result: INSTALLED },
];

Deno.test("a silent recovery past both limits did nothing; a failed one's reason is its last line", async () => {
  // A late timer can find both limits passed at once (equal here): a
  // recovery that went silent did nothing, whatever the clock says.
  {
    const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
    const { host } = recoveringHost(HUNG_RUN, "hang");
    const error = await assertRejects(
      () =>
        installPackage("greet", {
          host,
          tablet: false,
          fetcher,
          progress: () => {},
          stallMs: 100,
          runCeilingMs: 100,
        }),
      InstallStalled,
    );
    assertStringIncludes(error.message, "(it did nothing for 0 s)");
  }
  // stdout without a final newline does not run into stderr.
  {
    const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
    const { host } = recoveringHost(HUNG_RUN, {
      code: 1,
      stdout: "recovering 0001",
      stderr: "Error: recovery incomplete\n",
    });
    const error = await assertRejects(
      () =>
        installPackage("greet", {
          host,
          tablet: false,
          fetcher,
          progress: () => {},
          stallMs: 100,
        }),
      InstallStalled,
    );
    assertStringIncludes(error.message, "(Error: recovery incomplete)");
  }
});

Deno.test("a run silent for the stall window when the ceiling also passes is a stall, and recovery runs", async () => {
  // A late timer can find both limits passed at once (here they are
  // equal): a silent run is no live pkg holding the lock, so it is
  // treated as a stall, and pkg recover runs.
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host, events } = recoveringHost(HUNG_RUN, {
    code: 0,
    stdout: "",
    stderr: "",
  });
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        stallMs: 100,
        runCeilingMs: 100,
      }),
    InstallStalled,
  );
  assertEquals(error.ceiling, false);
  assertEquals(events.includes("recover"), true);
  assertEquals(error.recovered, true);
});

Deno.test("a sandbox thrown away after the install runs no recovery after a stall", async () => {
  // The Suspend/Resume check's sandbox goes when the check ends: there is
  // nothing to recover, and nothing for a reload to fix.
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host, events } = recoveringHost(HUNG_RUN, {
    code: 0,
    stdout: "",
    stderr: "",
  });
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        stallMs: 100,
        recoverAfterStall: false,
      }),
    InstallStalled,
  );
  assertEquals(events.includes("recover"), false);
  assertEquals(error.recovered, undefined);
  assertEquals(
    error.message,
    "greet: the install stopped making progress (the sandbox's pkg did nothing for 0 s)",
  );
});

Deno.test("a recovery killed by a signal, saying nothing, says so", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host } = recoveringHost(HUNG_RUN, {
    code: null as unknown as number,
    stdout: "",
    stderr: "",
  });
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        stallMs: 100,
      }),
    InstallStalled,
  );
  assertEquals(error.recovered, false);
  assertStringIncludes(error.message, "(it was killed by a signal)");
});

Deno.test("after the page gives up on a pkg run, pkg recover runs before the failure is said", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host, events } = recoveringHost(HUNG_RUN, {
    code: 0,
    stdout: "",
    stderr: "",
  });
  const messages: string[] = [];
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: (m) => messages.push(m),
        stallMs: 100,
      }),
    InstallStalled,
  );
  // The run is given up on (every run's listener hears it), then pkg
  // recover runs, then the failure is said.
  assertEquals(events.filter((e) => e !== "abort"), ["run", "run", "recover"]);
  assertEquals(events.indexOf("abort") < events.indexOf("recover"), true);
  assertEquals(error.inSandbox, true);
  assertEquals(error.recovered, true);
  assertStringIncludes(error.message, "pkg recover");
  // Recovery speaks for pkg's transactions only: the install itself did
  // not complete.
  assertStringIncludes(
    error.message,
    "pkg recover then left none of pkg's transactions unfinished, but the page did not see the install finish, so this sandbox takes no more installs",
  );
  assertStringIncludes(messages.at(-1)!, "pkg recover");
});

Deno.test("a recovery that fails or stops making progress says the sandbox takes no more installs", async () => {
  for (
    const recover of [
      { code: 1, stdout: "", stderr: "recovery incomplete" },
      "hang" as const,
    ]
  ) {
    const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
    const { host, events } = recoveringHost(HUNG_RUN, recover);
    const error = await assertRejects(
      () =>
        installPackage("greet", {
          host,
          tablet: false,
          fetcher,
          progress: () => {},
          stallMs: 100,
        }),
      InstallStalled,
    );
    assertEquals(events.at(-1), "recover", JSON.stringify(recover));
    assertEquals(error.recovered, false);
    assertStringIncludes(error.message, "half-installed");
    assertStringIncludes(error.message, "takes no more installs");
  }
});

Deno.test("a download that stalls runs no recovery: pkg never started", async () => {
  const archive = new Uint8Array([1, 2, 3]);
  const repo = await fakeRepo(archive);
  const fetcher: Fetcher = (url) =>
    url.endsWith(".yurtpkg")
      ? new Promise((resolve) => setTimeout(() => resolve(repo(url)), 300))
      : repo(url);
  const { host, events } = recoveringHost([
    { beats: 0, everyMs: 5, result: PLAN },
  ], { code: 0, stdout: "", stderr: "" });
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        stallMs: 100,
      }),
    InstallStalled,
  );
  assertEquals(error.inSandbox, false);
  assertEquals(events.includes("recover"), false);
  await new Promise((resolve) => setTimeout(resolve, 400));
});

Deno.test("a sandbox whose stalled install pkg could not recover says a package may be half installed", () => {
  const stall = new InstallStalled("greet", 60_000, true);
  assertStringIncludes(
    stalledSandboxWhy(stall.withRecovery(false, "exit 1")),
    "half installed",
  );
  assertEquals(
    stalledSandboxWhy(stall.withRecovery(false, "cannot", false)),
    "an earlier install stopped part way, so a package may be half installed",
  );
  assertEquals(
    stalledSandboxWhy(stall.withRecovery(true)),
    "an earlier install stopped making progress",
  );
});

Deno.test("a live recovery keeps telling the page it is still going", async () => {
  // The page's own silence deadline (src/install_request.ts) must not fire
  // while pkg recover waits on a lock, beating.
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host } = recoveringHost(HUNG_RUN, {
    beats: 20,
    everyMs: 20,
    result: { code: 0, stdout: "", stderr: "" },
  });
  const messages: string[] = [];
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: (m) => messages.push(m),
        stallMs: 100,
        progressEveryMs: 100,
      }),
    InstallStalled,
  );
  assertEquals(error.recovered, true);
  const ticks = messages.filter((m) =>
    /^greet: running pkg recover after the stopped install \(\d+ s\)$/.test(m)
  );
  assertEquals(ticks.length >= 2, true, JSON.stringify(messages));
});

Deno.test("a recovery that keeps beating past the ceiling is given up on", async () => {
  // A pkg recover alive but blocked keeps the heartbeat going; the run
  // ceiling ends it too. It does answer, much later (3 s): a missing
  // ceiling then says it recovered, rather than hanging the test.
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host } = recoveringHost(HUNG_RUN, {
    beats: 300,
    everyMs: 10,
    result: { code: 0, stdout: "", stderr: "" },
  });
  const started = Date.now();
  const error = await assertRejects(
    () =>
      installPackage("greet", {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
        stallMs: 100,
        runCeilingMs: 300,
      }),
    InstallStalled,
  );
  assertEquals(error.recovered, false);
  assertStringIncludes(error.message, "it did not finish in 0 s");
  assertEquals(Date.now() - started < 3000, true);
});

/** The slim image's python, from pkg's installed list: pkg never replaces
 * an installed package, so the set must be the one with this build. */
const SLIM_PYTHON = { name: "python", version: "3.14.7", build: "yurt_0" };

Deno.test("an installed python pins the set to its own build, even with a newer set live", () => {
  const catalog = catalogOf({
    python: ["3.14.7@yurt_0", "3.14.7@yurt_1"],
    numpy: ["2.5.0@yurt_0", "2.5.0@yurt_1"],
    pyzmq: ["26.4.0@yurt_0", "26.4.0@yurt_1"],
    "jupyter-kernel": ["0.0.1@yurt_0", "0.0.1@yurt_1"],
  });
  assertEquals(
    resolveSet(catalog, SET, [SLIM_PYTHON]).map((r) =>
      `${r.name}@${r.version}-${r.build}`
    ),
    [
      "python@3.14.7-yurt_0",
      "numpy@2.5.0-yurt_0",
      "pyzmq@26.4.0-yurt_0",
      "jupyter-kernel@0.0.1-yurt_0",
    ],
  );
  // What is installed outside the set pins nothing; with no python, the
  // newest set, as before.
  for (
    const installed of [
      [],
      [{ name: "git", version: "2.55.0", build: "yurt_0" }],
      undefined,
    ]
  ) {
    assertEquals(
      resolveSet(catalog, SET, installed).map((r) => r.build),
      ["yurt_1", "yurt_1", "yurt_1", "yurt_1"],
    );
  }
});

Deno.test("an installed python with no complete set at its build is a clear failure", () => {
  // Only yurt_1 is live: the set was republished and yurt_0's withdrawn.
  const newer = catalogOf({
    python: ["3.14.7@yurt_1"],
    numpy: ["2.5.0@yurt_0", "2.5.0@yurt_1"],
    pyzmq: ["26.4.0@yurt_1"],
    "jupyter-kernel": ["0.0.1@yurt_1"],
  });
  const error = assertThrows(
    () => resolveSet(newer, SET, [SLIM_PYTHON]),
    SetNotOffered,
  );
  assertStringIncludes(error.message, "python 3.14.7-yurt_0");
  assertStringIncludes(error.message, "installed");
  // The build is live, but not that python's version.
  assertThrows(
    () =>
      resolveSet(
        catalogOf({
          python: ["3.14.8@yurt_0"],
          numpy: ["2.5.0@yurt_0"],
          pyzmq: ["26.4.0@yurt_0"],
          "jupyter-kernel": ["0.0.1@yurt_0"],
        }),
        SET,
        [SLIM_PYTHON],
      ),
    SetNotOffered,
    "python 3.14.7-yurt_0",
  );
  // Two installed members of different builds: no set has both.
  assertThrows(
    () =>
      resolveSet(newer, SET, [SLIM_PYTHON, {
        name: "numpy",
        version: "2.5.0",
        build: "yurt_1",
      }]),
    SetNotOffered,
  );
});

Deno.test("a set's install asks pkg only for what is not installed, and says the whole set", async () => {
  const archive = new Uint8Array([5, 5]);
  const base = await fakeRepo(archive);
  const enc = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const libx = enc({
    name: "libx",
    versions: [
      version("1.0.0", "yurt_0"),
      version("1.0.0", "yurt_1"),
    ],
  });
  const fetcher = async (url: string) => {
    const path = url.slice(PACKAGE_REPO_URL.length);
    if (path === "packages/libx.json") return libx;
    const bytes = await base(url);
    if (path !== "index.json") return bytes;
    const index = JSON.parse(new TextDecoder().decode(bytes));
    index.packages.libx = { sha256: "", size: 1, url: "packages/libx.json" };
    return enc(index);
  };
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  let resolved: string[] = [];
  await installPackage(
    {
      label: "Set",
      set: ["libx", "greet"],
      installed: [{ name: "libx", version: "1.0.0", build: "yurt_0" }],
    },
    {
      host,
      tablet: false,
      fetcher,
      progress: () => {},
      resolved: (releases) => {
        resolved = releases.map((r) => `${r.name}@${r.version}-${r.build}`);
      },
    },
  );
  assertEquals(
    runs[0].script,
    installScript(["greet@0.1.0-yurt_0"], "official"),
  );
  assertEquals(resolved, ["libx@1.0.0-yurt_0", "greet@0.1.0-yurt_0"]);
});

Deno.test("a verify-all list with nothing to verify is refused before pkg runs, never passed as verified", async () => {
  const fetcher = await fakeRepo(new Uint8Array([1, 2, 3]));
  const { host, runs } = fakeHost(PLAN, INSTALLED);
  await assertRejects(
    () =>
      installPackage({ label: "Seal", releases: [], verifyAll: true }, {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
      }),
    Error,
    "not a package name: []",
  );
  assertEquals(runs.length, 0);
});

/** A pin whose build is not `yurt_N` is asked of pkg as `name@version`
 * (pkgSpec): greet 0.1.0 at build "1", the only build pkg cannot be told. */
async function bareSpecPin(archive: Uint8Array) {
  return {
    name: "greet",
    version: "0.1.0",
    build: "1",
    sha256: await sha256Hex(archive),
    size: archive.byteLength,
  };
}

/** {@link fakeHost}, with pkg's installed list (`undefined`: none). */
function hostWithInstalled(
  list: string | undefined,
  ...results: { code: number; stdout: string; stderr: string }[]
) {
  const { host, runs } = fakeHost(...results);
  const read = host.readFile;
  host.readFile = (path) =>
    path !== INSTALLED_LIST_PATH
      ? read(path)
      : list === undefined
      ? Promise.reject(new Error(`cannot read ${path}`))
      : Promise.resolve(new TextEncoder().encode(list));
  return { host, runs };
}

Deno.test("a bare-spec pin already installed at another build is refused, not taken as installed", async () => {
  const archive = new Uint8Array([1, 2, 3]);
  const fetcher = await fakeRepo(archive, { build: "1" });
  const pin = await bareSpecPin(archive);
  const options = (host: PackageHost) => ({
    host,
    tablet: false,
    fetcher,
    progress: () => {},
  });
  // greet@0.1.0 is satisfied by the installed 0.1.0-2: pkg plans nothing.
  const nothing = { code: 0, stdout: "nothing to install\n", stderr: "" };
  const { host } = hostWithInstalled("greet\t0.1.0\t2\n", nothing);
  await assertRejects(
    () => installPackage({ label: "Greet", releases: [pin] }, options(host)),
    Error,
    "Greet: greet is installed at 0.1.0-2, not the pinned 0.1.0-1",
  );
  // At the pinned build it is the pinned release, installed.
  const { host: same } = hostWithInstalled("greet\t0.1.0\t1\n", nothing);
  assertEquals(
    await installPackage({ label: "Greet", releases: [pin] }, options(same)),
    "nothing to install",
  );
  // An install that ran must have left the pinned build too.
  const plan = {
    ...PLAN,
    stdout: "install greet 0.1.0-1\n",
  };
  const installed = { ...INSTALLED, stdout: "install greet 0.1.0-1\n" };
  const { host: other } = hostWithInstalled(
    "greet\t0.1.0\t2\n",
    plan,
    installed,
  );
  await assertRejects(
    () => installPackage({ label: "Greet", releases: [pin] }, options(other)),
    Error,
    "Greet: greet is installed at 0.1.0-2, not the pinned 0.1.0-1",
  );
  const { host: good } = hostWithInstalled(
    "greet\t0.1.0\t1\n",
    plan,
    installed,
  );
  await installPackage({ label: "Greet", releases: [pin] }, options(good));
  // No list to check it by is a refusal, not a pass.
  const { host: unread } = hostWithInstalled(undefined, nothing);
  await assertRejects(
    () => installPackage({ label: "Greet", releases: [pin] }, options(unread)),
    Error,
    "Greet: cannot read pkg's installed list to check greet 0.1.0-1",
  );
  // A yurt_N pin is named in full; no list is read for it.
  const yurt = await fakeRepo(archive);
  const { host: full, runs } = hostWithInstalled(undefined, PLAN, INSTALLED);
  await installPackage(
    { label: "Greet", releases: [{ ...pin, build: "yurt_0" }] },
    { ...options(full), fetcher: yurt },
  );
  assertEquals(runs.length, 2);
});

Deno.test("a bare-spec pin's plan is held to the pinned build", async () => {
  const archive = new Uint8Array([1, 2, 3]);
  const sha256 = await sha256Hex(archive);
  // Build 2 of the same version, even with the same bytes, is not the pin.
  const fetcher = await fakeRepo(archive, { build: "1" }, [
    version("0.1.0", "2", {
      url: "artifacts/greet/0.1.0/greet-0.1.0-2.yurtpkg",
      size: archive.byteLength,
      sha256,
    }),
  ]);
  const pin = await bareSpecPin(archive);
  const { host, runs } = fakeHost({
    ...PLAN,
    stdout: "install greet 0.1.0-2\n",
  });
  await assertRejects(
    () =>
      installPackage({ label: "Greet", releases: [pin] }, {
        host,
        tablet: false,
        fetcher,
        progress: () => {},
      }),
    Error,
    "greet 0.1.0-2 in the repository is not the 0.1.0-1 this install expects",
  );
  assertEquals(runs[0].script, installScript(["greet@0.1.0"], "official"));
  assertEquals(runs.length, 1);
});

Deno.test("verify-all holds a bare-spec pin to pkg's plan", async () => {
  const archive = new Uint8Array([1, 2, 3]);
  const { fetcher } = await withLibx(await fakeRepo(archive, { build: "1" }));
  const pin = await bareSpecPin(archive);
  const request = {
    label: "Greet",
    releases: [pin],
    othersAllowed: true,
    verifyAll: true,
  };
  const options = (host: PackageHost) => ({
    host,
    tablet: false,
    fetcher,
    progress: () => {},
  });
  // A plan that fetches the pin verifies it.
  const { host } = hostWithInstalled(
    "greet\t0.1.0\t1\n",
    { ...PLAN, stdout: "install greet 0.1.0-1\n" },
    { ...INSTALLED, stdout: "install greet 0.1.0-1\n" },
  );
  await installPackage(request, options(host));
  // One that fetches only a dependency, not the pin, would not.
  const { host: partial } = hostWithInstalled("greet\t0.1.0\t1\n", {
    ...PLAN,
    stdout: "install libx 1.0.0-yurt_0\n",
  });
  await assertRejects(
    () => installPackage(request, options(partial)),
    Error,
    "Greet: pkg's plan does not fetch greet@0.1.0, so it would not verify them",
  );
  const { host: done } = hostWithInstalled("greet\t0.1.0\t1\n", {
    code: 0,
    stdout: "nothing to install\n",
    stderr: "",
  });
  await assertRejects(
    () => installPackage(request, options(done)),
    Error,
    "Greet: pkg verified nothing: greet@0.1.0 is already installed",
  );
});

/** A repository of command line tools (TOOL_PACKAGES), served from
 * memory: each release's archive is its own name. */
async function toolRepo(releases: Record<string, [string, string][]>) {
  const enc = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const files: Record<string, Uint8Array> = {
    "index.json.bundle": enc("index bundle"),
  };
  const packages: Record<string, unknown> = {};
  for (const [name, list] of Object.entries(releases)) {
    const versions = [];
    for (const [v, b] of list) {
      const url = `artifacts/${name}/${v}/${name}-${v}-${b}.yurtpkg`;
      const archive = enc(`${name} ${v}-${b}`);
      files[url] = archive;
      files[`${url}.bundle`] = enc("archive bundle");
      versions.push(version(v, b, {
        url,
        size: archive.byteLength,
        sha256: await sha256Hex(archive),
      }));
    }
    const meta = enc({ name, versions });
    files[`packages/${name}.json`] = meta;
    packages[name] = {
      sha256: await sha256Hex(meta),
      size: 1,
      url: `packages/${name}.json`,
    };
  }
  files["index.json"] = enc({
    schema: 1,
    index_version: 4,
    expires_at: "2099-01-01T00:00:00Z",
    packages,
  });
  return (requested: string) => {
    const bytes = files[requested.slice(PACKAGE_REPO_URL.length)];
    return bytes === undefined
      ? Promise.reject(new Error(`404 ${requested}`))
      : Promise.resolve(bytes);
  };
}

Deno.test("a set's tools of a non-yurt_N build are held to the set's releases by pkg's installed list", async () => {
  const fetcher = await toolRepo({
    jq: [["1.8.1", "1"], ["1.8.2", "1"]],
    zstd: [["1.5.7", "1"]],
  });
  const options = (host: PackageHost) => ({
    host,
    tablet: false,
    fetcher,
    progress: () => {},
  });
  const plan = (...lines: string[]) => ({
    ...PLAN,
    stdout: lines.map((l) => `install ${l}\n`).join(""),
  });
  const done = (...lines: string[]) => ({
    ...INSTALLED,
    stdout: lines.map((l) => `install ${l}\n`).join(""),
  });
  const request = { label: "Tools", set: ["jq", "zstd"] };
  // A fresh sandbox: the newest of each, asked for by version alone.
  const { host, runs } = hostWithInstalled(
    "jq\t1.8.2\t1\nzstd\t1.5.7\t1\n",
    plan("jq 1.8.2-1", "zstd 1.5.7-1"),
    done("jq 1.8.2-1", "zstd 1.5.7-1"),
  );
  await installPackage(request, options(host));
  assertEquals(
    runs[1].script,
    installScript(["jq@1.8.2", "zstd@1.5.7"], "official"),
  );
  // pkg kept an older jq the set was not told of: refused by name.
  const { host: older } = hostWithInstalled(
    "jq\t1.8.1\t1\nzstd\t1.5.7\t1\n",
    plan("zstd 1.5.7-1"),
    done("zstd 1.5.7-1"),
  );
  await assertRejects(
    () => installPackage(request, options(older)),
    Error,
    "Tools: jq is installed at 1.8.1-1, not the pinned 1.8.2-1",
  );
  // Told of it (the sandbox's installed list, as the Go fallback passes
  // it), the set keeps that jq and asks pkg for zstd alone.
  const jq = { name: "jq", version: "1.8.1", build: "1" };
  const { host: told, runs: toldRuns } = hostWithInstalled(
    "jq\t1.8.1\t1\nzstd\t1.5.7\t1\n",
    plan("zstd 1.5.7-1"),
    done("zstd 1.5.7-1"),
  );
  await installPackage({ ...request, installed: [jq] }, options(told));
  assertEquals(toldRuns[1].script, installScript(["zstd@1.5.7"], "official"));
});

Deno.test("loadCatalog takes the signature stored under the index's sha256 when index.json.bundle is another index's", async () => {
  const repo = await fakeRepo(new Uint8Array([1]));
  const indexBytes = await repo(`${PACKAGE_REPO_URL}index.json`);
  const bundleOf = async (signed: Uint8Array, note: string) => {
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", signed as BufferSource),
    );
    return new TextEncoder().encode(JSON.stringify({
      note,
      messageSignature: {
        messageDigest: {
          algorithm: "SHA2_256",
          digest: btoa(String.fromCharCode(...digest)),
        },
      },
    }));
  };
  const right = await bundleOf(indexBytes, "latest");
  const old = await bundleOf(new Uint8Array([0]), "old");
  const stored = await bundleOf(indexBytes, "stored");
  const html = new TextEncoder().encode("<html>not found</html>");
  const storedPath = `index-bundles/${await sha256Hex(indexBytes)}.bundle`;
  for (
    const [what, latest, atHash, expected, asked] of [
      ["a pair", right, stored, right, false],
      ["a mix", old, stored, stored, true],
      ["a mix, no stored copy", old, undefined, old, true],
      ["a mix, a page for a missing file", old, html, old, true],
      ["a mix, another index's stored copy", old, old, old, true],
      ["not a bundle", html, stored, html, false],
    ] as const
  ) {
    const fetched: string[] = [];
    const catalog = await loadCatalog((url) => {
      const path = url.slice(PACKAGE_REPO_URL.length);
      fetched.push(path);
      if (path === "index.json.bundle") return Promise.resolve(latest);
      if (path === storedPath && atHash !== undefined) {
        return Promise.resolve(atHash);
      }
      return repo(url);
    });
    assertEquals(catalog.indexBundle, expected, what);
    assertEquals(fetched.includes(storedPath), asked, what);
  }
});
