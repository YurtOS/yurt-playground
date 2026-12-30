import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { parsePins, PinResolutionError } from "../src/pins.ts";
import {
  captureSetProblem,
  captureTimeoutMs,
  checkoutProblem,
  checkPin,
  mismatchOutcome,
  PIN_REFUSED_EXIT,
  pinsOutText,
  releaseNotes,
  releaseProblems,
  snapshotPinProblem,
  withoutGitVariables,
} from "../scripts/release-snapshot.ts";
import { sha256Hex } from "../src/integrity.ts";
import { livePythonSet, NO_COMPLETE_SET } from "../src/python_install.ts";
import {
  checkSnapshotFile,
  kernelRootIsStore,
} from "../scripts/lib/snapshot_file.ts";
import { encodeSandboxSnapshot } from "../src/sandbox_snapshot.ts";

const part = (i: number, sha: string, size = 10) => ({
  name: `sandbox.seal.zip.${i}`,
  sha256: sha.repeat(64),
  size,
});
const asset = (p: ReturnType<typeof part>) => ({
  name: p.name,
  size: p.size,
  digest: `sha256:${p.sha256}`,
});

Deno.test("an existing snapshot release counts only when it holds every part, by sha256 and size", () => {
  const parts = [part(0, "a"), part(1, "b"), part(2, "c", 4)];
  const name = "sandbox.seal.zip.sha256";
  const sidecar = { name, size: 83, digest: null };
  assertEquals(
    releaseProblems([...parts.map(asset), sidecar], parts, name),
    [],
  );
  assertEquals(
    releaseProblems([asset(parts[0]), asset(parts[2]), sidecar], parts, name),
    ["sandbox.seal.zip.1 is missing"],
  );
  assertEquals(
    releaseProblems(
      [
        asset(parts[0]),
        { ...asset(parts[1]), digest: `sha256:${"f".repeat(64)}` },
        { ...asset(parts[2]), size: 5 },
        sidecar,
      ],
      parts,
      name,
    ),
    [
      `sandbox.seal.zip.1 has sha256 ${"f".repeat(64)}, not ${"b".repeat(64)}`,
      "sandbox.seal.zip.2 is 5 bytes, not 4",
    ],
  );
  // An asset GitHub reports no digest for proves nothing.
  assertEquals(
    releaseProblems(
      [asset(parts[0]), asset(parts[1]), {
        ...asset(parts[2]),
        digest: null,
      }, sidecar],
      parts,
      name,
    ),
    [`sandbox.seal.zip.2 has sha256 (none), not ${"c".repeat(64)}`],
  );
  // A train's release of the earlier format (sandbox.seal.gz.*) holds no
  // zip sidecar: a refusal to report, not a `gh release download` to run.
  const gz = { name: "sandbox.seal.gz.sha256", size: 82, digest: null };
  assertEquals(releaseProblems([gz], parts, name), [
    "sandbox.seal.zip.sha256 is missing",
    "sandbox.seal.zip.0 is missing",
    "sandbox.seal.zip.1 is missing",
    "sandbox.seal.zip.2 is missing",
  ]);
});

Deno.test("the deploy fetches every snapshot, CI's jupyterlite and sandbox_file scenes only the desktop's, with the other blobs' retry", async () => {
  const read = (path: string) =>
    Deno.readTextFile(new URL(`../${path}`, import.meta.url));
  const script = await read("scripts/install-pinned-artifacts.sh");
  assertEquals(
    /YURT_INSTALL_SNAPSHOT:-\}" == 1 \|\| " \$\{YURT_INSTALL_SNAPSHOT:-\} " == \*" \$key "\* \]\]; then\s+if ! install_snapshot "\$key" "\$asset"; then/
      .test(script),
    true,
    "each snapshot is installed behind YURT_INSTALL_SNAPSHOT=1 or its key",
  );
  assertEquals(
    /install_snapshot\(\) \([^]*download "\$tag" "\$repo" "\$asset\.\[0-9\]\*"/
      .test(script),
    true,
    "through download(), the other blobs' retry",
  );
  // Every kind a release makes (src/snapshot_pin.ts RELEASE_KINDS).
  const { RELEASE_KINDS } = await import("../src/sandbox_snapshot.ts");
  for (const { pinKey, asset } of Object.values(RELEASE_KINDS)) {
    assertEquals(script.includes(`${pinKey}:${asset}`), true, pinKey);
  }
  assertEquals(
    (await read(".github/workflows/deploy-pages.yml")).includes(
      'YURT_INSTALL_SNAPSHOT: "1"',
    ),
    true,
  );
  // CI fetches the desktop's for the jupyterlite scene, whose notebook
  // cannot start without it (src/lite_bridge.ts), and for sandbox_file,
  // which saves and loads a sandbox with Jupyter in it; and the tablet's
  // for the memory budget scene, which restores it as an iPad.
  const ci = await read(".github/workflows/ci.yml");
  assertEquals(
    ci.match(/YURT_INSTALL_SNAPSHOT: .*/g),
    [
      "YURT_INSTALL_SNAPSHOT: ${{ (matrix.scene == 'jupyterlite' || matrix.scene == 'sandbox_file') && 'snapshot' || (matrix.scene == 'memory_budget' || matrix.scene == 'webkit') && 'tabletSnapshot' || '' }}",
    ],
  );
  assertEquals(
    (await read(".github/workflows/release-desktop.yml")).includes(
      "YURT_INSTALL_SNAPSHOT",
    ),
    false,
  );
});

Deno.test("a train keeps the snapshot pin only when --check-pin's checks pass", async () => {
  const { snapshotIdentity, FORMAT } = await import(
    "../src/sandbox_snapshot.ts"
  );

  const raw = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const pins = parsePins({ ...raw, snapshot: undefined });
  const set = "img/python@3.14.7-yurt_0:0123456789abcdef";
  const entry = {
    releaseRepo: "YurtOS/yurt-playground",
    release: "snapshot-t",
    format: FORMAT,
    sha256: "a".repeat(64),
    size: 1,
    parts: { bytes: 1, sha256: ["a".repeat(64)] },
    memoryBytes: 16,
    builtFrom: { ...snapshotIdentity(pins), pythonSet: set },
  };
  const check = (snapshot: unknown, answer: string | null | undefined) =>
    snapshotPinProblem({ ...pins, snapshot }, () => Promise.resolve(answer));
  assertEquals(await check(entry, set), undefined);
  // The index cannot be read in time: kept, as the page restores it then.
  assertEquals(await check(entry, undefined), undefined);
  // Read, but no complete set: the page refuses, so does the train.
  assertEquals(
    (await check(entry, NO_COMPLETE_SET))?.includes(NO_COMPLETE_SET),
    true,
  );
  assertEquals(
    (await check(entry, "img/python@3.14.8-yurt_0:fedcba9876543210"))
      ?.includes("the live index offers"),
    true,
  );
  assertEquals(
    (await check({ ...entry, format: FORMAT - 1 }, set))?.includes("format"),
    true,
  );
  assertEquals(
    (await check({
      ...entry,
      builtFrom: { ...entry.builtFrom, kernelRev: "0" },
    }, set))?.includes("kernelRev"),
    true,
  );
  assertEquals((await check("old shape", set))?.includes("malformed"), true);
  // On a kernel whose root is a store, a pin of a zip without it goes.
  const onStoreRoot = (snapshot: unknown) =>
    snapshotPinProblem(
      { ...pins, snapshot },
      () => Promise.resolve(set),
      "desktop",
      true,
    );
  assertEquals(
    (await onStoreRoot(entry))?.includes("holds the kernel memory alone"),
    true,
  );
  const identity = {
    lineage: "1".repeat(32),
    sequence: "7",
    hash: "2".repeat(64),
  };
  assertEquals(
    await onStoreRoot({
      ...entry,
      store: { identity, files: 2, bytes: 640, pieceBytes: 600 },
    }),
    undefined,
  );
  // A crash is no verdict: it is thrown, never a refusal.
  await assertRejects(
    () =>
      snapshotPinProblem(
        { ...pins, snapshot: entry },
        () => Promise.reject(new TypeError("crash")),
      ),
    TypeError,
    "crash",
  );
});

Deno.test("a snapshot is released only from the pinned kernel rev and a pushed playground head, both clean", async () => {
  const dir = await Deno.makeTempDir();
  const remote = await Deno.makeTempDir();
  const git = async (cwd: string, ...args: string[]) => {
    const out = await new Deno.Command("git", {
      args: ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
      stdout: "piped",
      stderr: "null",
      // A hook's GIT_DIR or GIT_INDEX_FILE would point elsewhere: every
      // other variable (an SSH agent, a proxy) is kept.
      clearEnv: true,
      env: withoutGitVariables(),
    }).output();
    return new TextDecoder().decode(out.stdout).trim();
  };
  const commit = async (content: string) => {
    await Deno.writeTextFile(`${dir}/a`, content);
    await git(dir, "add", "a", "deno.lock");
    await git(dir, "commit", "-q", "-m", content);
  };
  try {
    await git(dir, "init", "-q", "-b", "main");
    await Deno.writeTextFile(`${dir}/deno.lock`, "{}");
    await commit("1");
    const head = await git(dir, "rev-parse", "HEAD");
    // The kernel checkout: the pinned rev, its lockfile aside.
    assertEquals(await checkoutProblem(dir, head, ["deno.lock"]), undefined);
    await Deno.writeTextFile(`${dir}/deno.lock`, '{"npm":{}}');
    assertEquals(await checkoutProblem(dir, head, ["deno.lock"]), undefined);
    assertEquals(
      (await checkoutProblem(dir, head))?.includes("uncommitted changes"),
      true,
    );
    assertEquals(
      (await checkoutProblem(dir, "0".repeat(40)))?.includes(
        `is at ${head}, not the pinned ${"0".repeat(40)}`,
      ),
      true,
    );
    await Deno.writeTextFile(`${dir}/a`, "2");
    assertEquals(
      (await checkoutProblem(dir, head, ["deno.lock"]))?.includes(
        "uncommitted changes",
      ),
      true,
    );
    await git(dir, "checkout", "-q", "--", "a", "deno.lock");
    // The playground checkout: its pushed head.
    assertEquals(
      (await checkoutProblem(dir, "upstream"))?.startsWith(
        "cannot read the checkout",
      ),
      true,
      "no upstream",
    );
    await git(remote, "init", "-q", "--bare", "-b", "main");
    await git(dir, "remote", "add", "origin", remote);
    await git(dir, "push", "-q", "-u", "origin", "main");
    assertEquals(await checkoutProblem(dir, "upstream"), undefined);
    // Someone pushed since the last fetch: the remote's head counts.
    const other = await Deno.makeTempDir();
    await git(other, "clone", "-q", "-b", "main", remote, ".");
    await Deno.writeTextFile(`${other}/b`, "b");
    await git(other, "add", "b");
    await git(other, "commit", "-q", "-m", "b");
    await git(other, "push", "-q");
    await Deno.remove(other, { recursive: true });
    assertEquals(
      (await checkoutProblem(dir, "upstream"))?.includes("not its pushed head"),
      true,
      "a stale upstream is fetched first",
    );
    await git(dir, "pull", "-q", "--ff-only");
    const pulled = await git(dir, "rev-parse", "HEAD");
    await commit("3");
    assertEquals(
      (await checkoutProblem(dir, "upstream"))?.includes(
        `not its pushed head ${pulled}`,
      ),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(remote, { recursive: true });
  }
});

Deno.test("a damaged or missing snapshot file is a problem to report, never a throw", async () => {
  const built = {
    kernelSha256: "a".repeat(64),
    kernelRev: "r",
    sealVersion: 10,
    bootSetup: 1,
    imageSha256: "b".repeat(64),
    pythonSealSha256: null,
    pythonSet: null,
  };
  const seal = {
    version: 10 as const,
    kernelToken: 1n,
    kernelMemory: new Uint8Array(1 << 16).fill(7),
    processes: [],
    hostWaits: [],
    sharedBackings: [],
    tcpReceive: [],
    hostMounts: [],
    startupMounts: null,
    hostFiles: [],
    hostDirectories: [],
    hostHandleCounters: { file: 0n, selector: 0n },
    monotonicNs: 0n,
    realtimeOffsetNs: 0n,
    kernelBuildDigest: Uint8Array.from(
      built.kernelSha256.match(/../g)!,
      (h) => parseInt(h, 16),
    ),
    captureWallNs: 1n,
    realtimePinNs: null,
    executor: { contexts: [], freeScratch: [] },
  };
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot(seal, built)).arrayBuffer(),
  );
  const dir = await Deno.makeTempDir();
  const path = `${dir}/sandbox.seal.zip`;
  try {
    await Deno.writeFile(path, file);
    const good = await checkSnapshotFile(path, built, { decode: true });
    assertEquals(good, { ok: true, builtFrom: built });
    // A zip of the memory alone is no capture of a kernel whose root is a
    // store, by its manifest or in full.
    for (const decode of [false, true]) {
      const check = await checkSnapshotFile(path, built, {
        decode,
        rootStore: true,
      });
      assertEquals(check.ok, false);
      assertStringIncludes(
        (check as { problem: string }).problem,
        "holds the kernel memory alone",
      );
      assertEquals(
        (await checkSnapshotFile(path, built, { decode, rootStore: false }))
          .ok,
        true,
      );
    }
    // Cut after the header: the header check alone passes, a decode not.
    await Deno.writeFile(path, file.subarray(0, file.byteLength - 8));
    assertEquals((await checkSnapshotFile(path, built)).ok, true);
    assertEquals(
      (await checkSnapshotFile(path, built, { decode: true })).ok,
      false,
    );
    await Deno.writeFile(path, new TextEncoder().encode("not gzip at all"));
    assertEquals((await checkSnapshotFile(path, built)).ok, false);
    const missing = await checkSnapshotFile(`${dir}/none`, built);
    assertEquals(missing, { ok: false, problem: `${dir}/none is missing` });
    await Deno.writeFile(path, file);
    assertEquals(
      (await checkSnapshotFile(path, built, { sha256: "0".repeat(64) })).ok,
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** install-pinned-artifacts.sh run on its own tree, with a `gh` that
 * serves each release asset as its name's bytes ("<asset>" in UTF-8) and
 * fails for the snapshot when `failSnapshot` is set. `install` is the
 * YURT_INSTALL_SNAPSHOT it runs with. */
async function installWith(
  snapshot: unknown,
  { failSnapshot = false, install = "1" } = {},
) {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/scripts`);
    await Deno.mkdir(`${root}/artifacts`);
    await Deno.mkdir(`${root}/public/demo`, { recursive: true });
    await Deno.mkdir(`${root}/bin`);
    await Deno.copyFile(
      new URL("../scripts/install-pinned-artifacts.sh", import.meta.url),
      `${root}/scripts/install-pinned-artifacts.sh`,
    );
    const sha = async (text: string) =>
      [
        ...new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
        ),
      ].map((b) => b.toString(16).padStart(2, "0")).join("");
    const pin = async (asset: string) => ({
      release: "r",
      sha256: await sha(asset),
    });
    await Deno.writeTextFile(
      `${root}/artifacts/pins.json`,
      JSON.stringify({
        kernelWasm: await pin("kernel-wasm.wasm"),
        image: await pin("playground-image.yurtimg"),
        pythonSeal: await pin("python3-seal.wasm"),
        ...(snapshot === undefined ? {} : { snapshot }),
      }),
    );
    // gh release download TAG --repo R --pattern P --dir D --clobber
    await Deno.writeTextFile(
      `${root}/bin/gh`,
      `#!/usr/bin/env bash
pattern=$7; dir=$9; mkdir -p "$dir"
case $pattern in
  sandbox.seal.zip.*) ${
        failSnapshot ? 'echo "HTTP 404: Not Found" >&2; exit 1' : ""
      }
    printf 'sn' > "$dir/sandbox.seal.zip.0"; printf 'ap' > "$dir/sandbox.seal.zip.1" ;;
  *) printf '%s' "$pattern" > "$dir/$pattern" ;;
esac
`,
    );
    await Deno.chmod(`${root}/bin/gh`, 0o755);
    const out = await new Deno.Command("bash", {
      args: [`${root}/scripts/install-pinned-artifacts.sh`],
      env: {
        PATH: `${root}/bin:${Deno.env.get("PATH")}`,
        YURT_INSTALL_SNAPSHOT: install,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const installed = await Deno.stat(
      `${root}/public/snapshot/sandbox.seal.zip`,
    ).then(() => true, () => false);
    return {
      code: out.code,
      stderr: new TextDecoder().decode(out.stderr),
      installed,
      snapSha: await sha("snap"),
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("a deploy never fails on the optional snapshot: any problem is a warning and no snapshot", async () => {
  const good = (sha256: string) => ({
    releaseRepo: "YurtOS/yurt-playground",
    release: "snapshot-t",
    sha256,
  });
  const ok = await installWith(good((await installWith(undefined)).snapSha));
  assertEquals([ok.code, ok.installed], [0, true], ok.stderr);
  for (
    const [why, snapshot, options] of [
      ["a wrong sha256", good("0".repeat(64)), {}],
      ["a failed download", good("0".repeat(64)), { failSnapshot: true }],
      ["a malformed entry", { release: 7 }, {}],
      ["an older shape", "snapshot-t", {}],
    ] as const
  ) {
    const run = await installWith(snapshot, options);
    assertEquals(run.code, 0, `${why}: ${run.stderr}`);
    assertEquals(run.installed, false, why);
    assertEquals(run.stderr.includes("WARNING"), true, why);
  }
});

Deno.test("YURT_INSTALL_SNAPSHOT names the kinds it fetches by pin key", async () => {
  const snapSha = (await installWith(undefined)).snapSha;
  const pin = {
    releaseRepo: "YurtOS/yurt-playground",
    release: "snapshot-t",
    sha256: snapSha,
  };
  for (
    const [install, installed] of [
      ["snapshot", true],
      ["tabletSnapshot snapshot", true],
      ["tabletSnapshot", false],
      ["snap", false],
      ["", false],
    ] as const
  ) {
    const run = await installWith(pin, { install });
    assertEquals([run.code, run.installed], [0, installed], install);
  }
});

Deno.test("--check-pin reads the pins file and answers for its snapshot entry", async () => {
  const { snapshotIdentity, FORMAT } = await import(
    "../src/sandbox_snapshot.ts"
  );

  const raw = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const set = "img/python@3.14.7-yurt_0:0123456789abcdef";
  const entry = {
    releaseRepo: "YurtOS/yurt-playground",
    release: "snapshot-t",
    format: FORMAT,
    sha256: "a".repeat(64),
    size: 1,
    parts: { bytes: 1, sha256: ["a".repeat(64)] },
    memoryBytes: 16,
    builtFrom: {
      ...snapshotIdentity(parsePins({ ...raw, snapshot: undefined })),
      pythonSet: set,
    },
  };
  const dir = await Deno.makeTempDir();
  const path = `${dir}/pins.json`;
  const asked: unknown[] = [];
  const live = (answer: string | undefined) => (pins: unknown) => () => {
    asked.push(pins);
    return Promise.resolve(answer);
  };
  try {
    await Deno.writeTextFile(path, JSON.stringify({ ...raw, snapshot: entry }));
    assertEquals(await checkPin(path, live(set)), { ok: true });
    assertEquals(asked.length, 1, "the live set was asked for these pins");
    assertEquals(await checkPin(path, live(undefined)), { ok: true });
    const refused = await checkPin(path, live("another set"));
    assertEquals(
      !refused.ok && refused.problem.includes("the live index offers"),
      true,
    );
    // No entry at all: nothing to keep.
    await Deno.writeTextFile(
      path,
      JSON.stringify({ ...raw, snapshot: undefined }),
    );
    const none = await checkPin(path, live(set));
    assertEquals(!none.ok && none.problem.includes("pins no"), true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("git runs with the caller's environment but a hook's GIT_* variables", () => {
  const set = {
    GIT_INDEX_FILE: "/elsewhere/index",
    GIT_DIR: "/elsewhere/.git",
    GIT_SSH_COMMAND: "ssh -i key",
    GIT_ASKPASS: "/askpass",
    GIT_SSL_CAINFO: "/ca.pem",
    SSH_AUTH_SOCK: "/agent.sock",
  };
  const before = Object.fromEntries(
    Object.keys(set).map((name) => [name, Deno.env.get(name)]),
  );
  for (const [name, value] of Object.entries(set)) Deno.env.set(name, value);
  try {
    const env = withoutGitVariables();
    assertEquals(env.GIT_INDEX_FILE, undefined);
    assertEquals(env.GIT_DIR, undefined);
    assertEquals(env.GIT_SSH_COMMAND, "ssh -i key");
    assertEquals(env.GIT_ASKPASS, "/askpass");
    assertEquals(env.GIT_SSL_CAINFO, "/ca.pem");
    assertEquals(env.SSH_AUTH_SOCK, "/agent.sock");
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
});

Deno.test("an index that does not answer in time is 'cannot tell', not a hang", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch =
    ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal!.reason),
        );
      })) as typeof fetch;
  try {
    const started = performance.now();
    assertEquals(
      await livePythonSet({ set: ["python"], image: "img" }, 30),
      undefined,
    );
    assertEquals(performance.now() - started < 5_000, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("release-snapshot.ts --check-pin answers through its exit code and says why", async () => {
  const raw = JSON.parse(
    await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
  );
  const dir = await Deno.makeTempDir();
  const path = `${dir}/pins.json`;
  const run = async () => {
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        new URL("../scripts/release-snapshot.ts", import.meta.url).pathname,
        "--check-pin",
        "--pins",
        path,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
  };
  try {
    // Refused before the live index is asked: no network in this test.
    await Deno.writeTextFile(path, JSON.stringify({ ...raw, snapshot: "old" }));
    const malformed = await run();
    assertEquals(malformed.code, PIN_REFUSED_EXIT);
    assertEquals(
      /^snapshot pin refused: .*malformed/m.test(malformed.stderr),
      true,
      malformed.stderr,
    );
    await Deno.writeTextFile(
      path,
      JSON.stringify({ ...raw, snapshot: undefined }),
    );
    const none = await run();
    assertEquals(none.code, PIN_REFUSED_EXIT);
    assertEquals(none.stderr.includes("pins no"), true, none.stderr);
    // A pins file that cannot be read is no verdict: exit 1.
    await Deno.writeTextFile(path, "{");
    assertEquals((await run()).code, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** keep_snapshot_pin (scripts/lib/snapshot-pin.sh) on pins with a
 * snapshot entry, with a `deno` that runs `answer` (bash), or none. */
async function keepPin(
  answer: string | undefined,
  { readOnly = false, failingMv = false } = {},
) {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/artifacts`);
    await Deno.mkdir(`${root}/bin`);
    await Deno.writeTextFile(
      `${root}/artifacts/pins.json`,
      JSON.stringify({ train: "t", snapshot: { release: "snapshot-t" } }),
    );
    if (answer !== undefined) {
      await Deno.writeTextFile(
        `${root}/bin/deno`,
        `#!/usr/bin/env bash
[ "$*" = "run -A scripts/release-snapshot.ts --check-pin" ] || exit 9
[ "$(pwd -P)" = "$(cd ${JSON.stringify(root)} && pwd -P)" ] || exit 9
${answer}
`,
      );
      await Deno.chmod(`${root}/bin/deno`, 0o755);
    }
    // The tools the function uses, and no deno but the fake one.
    for (
      const tool of ["jq", "sed", "awk", "tail", "mv", "rm", "bash", "cat"]
    ) {
      if (tool === "mv" && failingMv) {
        await Deno.writeTextFile(
          `${root}/bin/mv`,
          "#!/bin/sh\necho 'mv: disk full' >&2\nexit 1\n",
        );
        await Deno.chmod(`${root}/bin/mv`, 0o755);
        continue;
      }
      const which = await new Deno.Command("which", {
        args: [tool],
        stdout: "piped",
      }).output();
      await Deno.symlink(
        new TextDecoder().decode(which.stdout).trim(),
        `${root}/bin/${tool}`,
      );
    }
    if (readOnly) await Deno.chmod(`${root}/artifacts`, 0o555);
    const out = await new Deno.Command(`${root}/bin/bash`, {
      args: [
        "-c",
        `source "$1"; keep_snapshot_pin "$2"; echo "$?|\${snapshot_dropped:-0}|\${snapshot_why:-}"; echo "\${snapshot_error:-}" >&2`,
        "bash",
        new URL("../scripts/lib/snapshot-pin.sh", import.meta.url).pathname,
        root,
      ],
      env: { PATH: `${root}/bin` },
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (readOnly) await Deno.chmod(`${root}/artifacts`, 0o755);
    return {
      said: new TextDecoder().decode(out.stdout).trim(),
      stderr: new TextDecoder().decode(out.stderr),
      pins: JSON.parse(
        await Deno.readTextFile(`${root}/artifacts/pins.json`),
      ),
      leftovers: [...Deno.readDirSync(`${root}/artifacts`)].map((e) => e.name),
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("a train drops the snapshot entry only on --check-pin's refusal, saying why", async () => {
  const entry = { release: "snapshot-t" };
  const kept = await keepPin("echo 'release-snapshot: accepted' >&2");
  assertEquals([kept.said, kept.pins.snapshot], ["0|0|", entry]);
  const refused = await keepPin(
    "echo 'snapshot pin refused: built from kernelRev a, not b' >&2\n" +
      "echo '    at a stack frame' >&2; exit 3",
  );
  assertEquals(refused.said, "0|1|built from kernelRev a, not b");
  assertEquals(refused.pins, { train: "t" });
  // No verdict: deno missing, a crash, exit 1. The pin stays, the
  // function fails, and nothing says it was dropped.
  for (
    const [why, answer] of [
      ["deno missing", undefined],
      [
        "a crash",
        "printf '\\033[31merror\\033[0m: Uncaught TypeError: boom\\n    at frame1\\n    at frame2\\n' >&2; exit 1",
      ],
    ] as const
  ) {
    const run = await keepPin(answer);
    assertEquals(run.said, "1|0|", why);
    assertEquals(run.pins.snapshot, entry, why);
    assertEquals(run.stderr.includes("--check-pin failed"), true, why);
  }
  // The error's own line names it, not its last stack frame; the whole
  // output is still on stderr.
  const crash = await keepPin(
    "printf '\\033[31merror\\033[0m: Uncaught TypeError: boom\\n    at frame1\\n    at frame2\\n' >&2; exit 1",
  );
  assertEquals(
    crash.stderr.includes(
      "--check-pin failed (exit 1): error: Uncaught TypeError: boom",
    ),
    true,
    crash.stderr,
  );
  assertEquals(crash.stderr.includes("at frame2"), true);
  // A refusal whose removal fails is not reported as dropped: it says
  // why, and leaves no temporary file.
  for (const options of [{ readOnly: true }, { failingMv: true }]) {
    const stuck = await keepPin(
      "echo 'snapshot pin refused: x' >&2; exit 3",
      options,
    );
    assertEquals(stuck.said, "1|0|", JSON.stringify(options));
    assertEquals(stuck.pins.snapshot, entry);
    assertEquals(
      stuck.stderr.includes("was refused (x) but could not be removed"),
      true,
      stuck.stderr,
    );
    assertEquals(stuck.leftovers, ["pins.json"]);
  }
  assertEquals(
    (await keepPin("echo 'snapshot pin refused: x' >&2; exit 3", {
      failingMv: true,
    })).stderr.includes("mv: disk full"),
    true,
  );
});

Deno.test("a capture does not start on an index it cannot read or without a complete set", () => {
  assertEquals(captureSetProblem("img/python@3.14.7-yurt_0:0123"), undefined);
  assertEquals(captureSetProblem(null), undefined, "the full image");
  assertEquals(
    captureSetProblem(undefined)?.includes("cannot read"),
    true,
  );
  assertEquals(
    captureSetProblem(NO_COMPLETE_SET)?.includes("no complete Python set"),
    true,
  );
});

Deno.test("Go's capture asks about the go package, and gets 75 minutes for the capture", () => {
  assertEquals(
    captureSetProblem(NO_COMPLETE_SET, "go")?.includes(
      "no complete go package",
    ),
    true,
  );
  assertEquals(
    captureSetProblem("img/go@1.28.0-devel-yurt_1:0123", "go"),
    undefined,
  );
  assertEquals(captureTimeoutMs("desktop"), 15 * 60_000);
  assertEquals(captureTimeoutMs("go"), 75 * 60_000);
  // Playwright's installs node and unpacks playwright-core: no compile.
  assertEquals(captureTimeoutMs("playwright"), 15 * 60_000);
  assertEquals(
    captureSetProblem(NO_COMPLETE_SET, "playwright")?.includes("node package"),
    true,
  );
  assertEquals(
    captureSetProblem("img/node@22.23.3-yurt_0:0123", "playwright"),
    undefined,
  );
});

Deno.test("a full check of a snapshot file reads it once", async () => {
  const built = {
    kernelSha256: "a".repeat(64),
    kernelRev: "r",
    sealVersion: 10,
    bootSetup: 1,
    imageSha256: "b".repeat(64),
    pythonSealSha256: null,
    pythonSet: null,
  };
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot({
      version: 10,
      kernelToken: 1n,
      kernelMemory: new Uint8Array(1 << 12),
      processes: [],
      hostWaits: [],
      sharedBackings: [],
      tcpReceive: [],
      hostMounts: [],
      startupMounts: null,
      hostFiles: [],
      hostDirectories: [],
      hostHandleCounters: { file: 0n, selector: 0n },
      monotonicNs: 0n,
      realtimeOffsetNs: 0n,
      kernelBuildDigest: Uint8Array.from(
        built.kernelSha256.match(/../g)!,
        (h) => parseInt(h, 16),
      ),
      captureWallNs: 1n,
      realtimePinNs: null,
      executor: { contexts: [], freeScratch: [] },
    }, built)).arrayBuffer(),
  );
  const dir = await Deno.makeTempDir();
  const open = Deno.open;
  let opens = 0;
  try {
    await Deno.writeFile(`${dir}/s.gz`, file);
    Object.defineProperty(Deno, "open", {
      value: (...args: Parameters<typeof Deno.open>) => {
        opens++;
        return open(...args);
      },
      configurable: true,
      writable: true,
    });
    const check = await checkSnapshotFile(`${dir}/s.gz`, built, {
      decode: true,
    });
    assertEquals(check, { ok: true, builtFrom: built });
    assertEquals(opens, 1);
    // With its hash too: still one read, streamed (no readFile of the
    // whole file).
    const readFile = Deno.readFile;
    Object.defineProperty(Deno, "readFile", {
      value: () => Promise.reject(new Error("read whole")),
      configurable: true,
      writable: true,
    });
    try {
      const sha256 = await sha256Hex(file);
      opens = 0;
      assertEquals(
        await checkSnapshotFile(`${dir}/s.gz`, built, { sha256 }),
        { ok: true, builtFrom: built },
      );
      assertEquals(opens, 1);
      // Both at once would queue the file between the two: refused.
      await assertRejects(
        () =>
          checkSnapshotFile(
            `${dir}/s.gz`,
            built,
            { sha256, decode: true } as unknown as { sha256: string },
          ),
        Error,
        "not both",
      );
      const wrong = await checkSnapshotFile(`${dir}/s.gz`, built, {
        sha256: "0".repeat(64),
      });
      assertEquals(!wrong.ok && wrong.problem.includes("its sha256 is"), true);
    } finally {
      Object.defineProperty(Deno, "readFile", {
        value: readFile,
        configurable: true,
        writable: true,
      });
    }
  } finally {
    Object.defineProperty(Deno, "open", {
      value: open,
      configurable: true,
      writable: true,
    });
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a snapshot release's notes name everything a restore checks", () => {
  const builtFrom = {
    kernelSha256: "k".repeat(64),
    kernelRev: "rev0123",
    sealVersion: 10,
    bootSetup: 2,
    imageSha256: "i".repeat(64),
    pythonSealSha256: "p".repeat(64),
    pythonSet: "img/python@3.14.7-yurt_0:0123456789abcdef",
  };
  const notes = releaseNotes("playground-t", {
    releaseRepo: "YurtOS/yurt-playground",
    release: "snapshot-playground-t",
    format: 4,
    sha256: "s".repeat(64),
    size: 10,
    parts: { bytes: 10, sha256: ["t".repeat(64)] },
    builtFrom,
  });
  for (const value of Object.values(builtFrom)) {
    assertEquals(notes.includes(`\`${value}\``), true, String(value));
  }
  assertEquals(notes.includes("sealable CPython (pythonSeal) sha256"), true);
  assertEquals(notes.includes("Python set installed"), true);
  assertEquals(notes.includes("Zip format 4, the kernel memory alone"), true);
  // Each part's pinned sha256, which a restore checks before using it.
  assertEquals(
    notes.includes("checks each part against its pinned sha256"),
    true,
  );
  assertEquals(
    notes.includes(`\`sandbox.seal.zip.0\` \`${"t".repeat(64)}\``),
    true,
  );
});

Deno.test("the store rule is the pins' own record, wherever the kernel checkout is", () => {
  const kernelWasm = {
    repo: "r",
    rev: "v",
    build: "b",
    path: "p",
    sha256: "k",
  };
  const image = { ...kernelWasm, sha256: "i" };
  assertEquals(kernelRootIsStore(parsePins({ kernelWasm, image })), false);
  const store = parsePins({
    kernelWasm: { ...kernelWasm, rootStore: true },
    image,
  });
  assertEquals(store.kernelWasm.rootStore, true);
  assertEquals(kernelRootIsStore(store), true);
  // As written in pins.json, unparsed (verify-snapshots reads it so).
  assertEquals(kernelRootIsStore({ kernelWasm: { rootStore: true } }), true);
  assertEquals(kernelRootIsStore(undefined), false);
  assertThrows(
    () => parsePins({ kernelWasm: { ...kernelWasm, rootStore: "yes" }, image }),
    PinResolutionError,
    "kernelWasm.rootStore must be true or absent",
  );
});

Deno.test("a full check of a snapshot file refuses bytes its zip CRC-32 does not match", async () => {
  const built = {
    kernelSha256: "a".repeat(64),
    kernelRev: "r",
    sealVersion: 10,
    bootSetup: 1,
    imageSha256: "b".repeat(64),
    pythonSealSha256: null,
    pythonSet: null,
  };
  const seal = {
    version: 10 as const,
    kernelToken: 1n,
    kernelMemory: new Uint8Array(1 << 16).fill(7),
    processes: [],
    hostWaits: [],
    sharedBackings: [],
    tcpReceive: [],
    hostMounts: [],
    startupMounts: null,
    hostFiles: [],
    hostDirectories: [],
    hostHandleCounters: { file: 0n, selector: 0n },
    monotonicNs: 0n,
    realtimeOffsetNs: 0n,
    kernelBuildDigest: Uint8Array.from(
      built.kernelSha256.match(/../g)!,
      (h) => parseInt(h, 16),
    ),
    captureWallNs: 1n,
    realtimePinNs: null,
  };
  const file = new Uint8Array(
    await (await encodeSandboxSnapshot(seal, built)).arrayBuffer(),
  );
  // One digit off in the stored manifest: still JSON, still this build,
  // and still a zip every entry of which reads; only its CRC differs.
  const text = new TextDecoder().decode(file.subarray(0, 2000));
  const at = text.indexOf('"realtimeOffsetNs":{"$bigint":"0"}') +
    '"realtimeOffsetNs":{"$bigint":"'.length;
  const damaged = file.slice();
  damaged[at] = "1".charCodeAt(0);
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeFile(`${dir}/s.zip`, damaged);
    const check = await checkSnapshotFile(`${dir}/s.zip`, built, {
      decode: true,
    });
    assertEquals(check.ok, false);
    assertStringIncludes((check as { problem: string }).problem, "CRC-32");
    await Deno.writeFile(`${dir}/s.zip`, file);
    assertEquals(
      (await checkSnapshotFile(`${dir}/s.zip`, built, { decode: true })).ok,
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("--pins-out's entry sits under the kind's pins.json key and merges with the others", () => {
  const pin = { release: "snapshot-t", sha256: "a".repeat(64) } as never;
  const one = JSON.parse(pinsOutText("snapshot", pin));
  const two = JSON.parse(pinsOutText("goSnapshot", pin));
  assertEquals(Object.keys(one), ["snapshot"]);
  assertEquals(one.snapshot.release, "snapshot-t");
  assertEquals(Object.keys({ ...one, ...two }), ["snapshot", "goSnapshot"]);
  assertEquals(pinsOutText("snapshot", pin).endsWith("}\n"), true);
});

Deno.test("release-snapshot.ts --pins-out needs a file and leaves pins.json alone", async () => {
  const pinsFile = new URL("../artifacts/pins.json", import.meta.url);
  const before = await Deno.readTextFile(pinsFile);
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "-A",
      new URL("../scripts/release-snapshot.ts", import.meta.url).pathname,
      "--pins-out",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(out.code, 1);
  assertStringIncludes(
    new TextDecoder().decode(out.stderr),
    "--pins-out needs a file",
  );
  assertEquals(await Deno.readTextFile(pinsFile), before);
});

Deno.test("a release that holds another snapshot: --dry-run warns and goes on, publishing refuses", () => {
  const problems = [
    "sandbox.seal.zip.sha256 says " + "a".repeat(64) + ", not b",
  ];
  const dry = mismatchOutcome("snapshot-t", problems, "a".repeat(64), true);
  assertEquals(dry.refuse, false);
  assertStringIncludes(
    dry.message,
    `would refuse to publish: snapshot-t exists and holds sha256 ${
      "a".repeat(64)
    }`,
  );
  const live = mismatchOutcome("snapshot-t", problems, "a".repeat(64), false);
  assertEquals(live.refuse, true);
  assertStringIncludes(
    live.message,
    "snapshot-t already exists and does not hold this snapshot",
  );
  assertStringIncludes(live.message, "--resume");
});

/** Runs the shell of `step` in release-snapshots.yml, in `cwd`. */
async function runWorkflowStep(
  step: string,
  cwd: string,
  env: Record<string, string>,
): Promise<{ code: number; text: string; output: string }> {
  const workflow = await Deno.readTextFile(
    new URL("../.github/workflows/release-snapshots.yml", import.meta.url),
  );
  const body = workflow.split(`- name: ${step}\n`)[1]
    ?.match(/ run: \|\n((?: {10}.*\n|\n)+)/)?.[1];
  if (body === undefined) throw new Error(`no step "${step}"`);
  assertEquals(body.includes("${{"), false, `${step}: input only through env`);
  await Deno.writeTextFile(`${cwd}/output`, "");
  const { code, stdout, stderr } = await new Deno.Command("bash", {
    args: ["-c", body.replaceAll(/^ {10}/gm, "")],
    cwd,
    env: {
      GITHUB_OUTPUT: `${cwd}/output`,
      GITHUB_STEP_SUMMARY: `${cwd}/summary`,
      RUNNER_TEMP: cwd,
      ...env,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  return {
    code,
    text: decode(stdout) + decode(stderr),
    output: await Deno.readTextFile(`${cwd}/output`),
  };
}

Deno.test("release-snapshots.yml captures the kinds asked for, the train's five by default", async () => {
  const { RELEASE_KINDS } = await import("../src/snapshot_pin.ts");
  const workflow = await Deno.readTextFile(
    new URL("../.github/workflows/release-snapshots.yml", import.meta.url),
  );
  const five = workflow.match(/\n {6}kinds:\n(?: {8}.*\n)*? {8}default: "(.*)"/)
    ?.[1];
  assertEquals(five, "desktop tablet go playwright notebook");
  assertStringIncludes(
    workflow,
    "kind: ${{ fromJSON(needs.inputs.outputs.kinds) }}",
  );
  // The merge reads the inputs job's output, so it must need that job.
  assertStringIncludes(workflow, "needs: [inputs, capture]");

  const cwd = await Deno.makeTempDir();
  try {
    const validate = (env: Record<string, string>) =>
      runWorkflowStep("Inputs are well-formed", cwd, {
        SHA: "",
        TRAIN: "",
        KINDS: five!,
        NUMBER: "",
        ...env,
      });
    for (
      const kinds of [
        five!,
        "go",
        "tablet desktop",
        ...Object.keys(
          RELEASE_KINDS,
        ),
      ]
    ) {
      const { code, text, output } = await validate({ KINDS: kinds });
      assertEquals(code, 0, text);
      assertEquals(output, `kinds=${JSON.stringify(kinds.split(" "))}\n`);
    }
    for (
      const kinds of [
        "",
        " ",
        "phone",
        "go go",
        "go,tablet",
        "go\ntablet",
        '$(touch hit) "',
      ]
    ) {
      const { code, text, output } = await validate({ KINDS: kinds });
      assertEquals(code, 1, kinds);
      assertStringIncludes(text, "::error::kinds must be");
      assertEquals(output, "");
    }
    for (const number of ["2", "3", "10"]) {
      assertEquals((await validate({ NUMBER: number })).code, 0, number);
    }
    for (const number of ["0", "1", "02", "-2", "2 --resume", "x"]) {
      const { code, text } = await validate({ NUMBER: number });
      assertEquals(code, 1, number);
      assertStringIncludes(text, "::error::number must be");
    }
    assertEquals((await validate({ SHA: "main" })).code, 1);
    assertEquals((await validate({ TRAIN: "a b" })).code, 1);
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test("release-snapshots.yml names a second release of a train's snapshot by its number", async () => {
  const { RELEASE_KINDS } = await import("../src/snapshot_pin.ts");
  const cwd = await Deno.makeTempDir();
  try {
    // Stands in for scripts/release-snapshot.ts.
    await Deno.writeTextFile(`${cwd}/deno`, '#!/bin/sh\necho "$*" > args\n');
    await Deno.chmod(`${cwd}/deno`, 0o755);
    const args = async (kind: string, number: string, publish: string) => {
      const { code, text } = await runWorkflowStep(
        "Capture the ${{ matrix.kind }} snapshot",
        cwd,
        {
          PATH: `${cwd}:${Deno.env.get("PATH")}`,
          KIND: kind,
          NUMBER: number,
          PUBLISH: publish,
          TRAIN: "t",
        },
      );
      assertEquals(code, 0, text);
      return (await Deno.readTextFile(`${cwd}/args`)).trim();
    };
    for (const [kind, { tagPrefix }] of Object.entries(RELEASE_KINDS)) {
      const base = `run -A scripts/release-snapshot.ts --kind ${kind} ` +
        `--pins-out ${cwd}/pins/${kind}.json`;
      assertEquals(await args(kind, "", "true"), base);
      assertEquals(
        await args(kind, "3", "true"),
        `${base} --tag ${tagPrefix}t-3`,
      );
      assertEquals(
        await args(kind, "3", "false"),
        `${base} --tag ${tagPrefix}t-3 --dry-run`,
      );
    }
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test("release-snapshots.yml merges exactly the entries of the kinds asked for", async () => {
  const merge = async (kinds: string[], entries: Record<string, string>) => {
    const cwd = await Deno.makeTempDir();
    try {
      await Deno.mkdir(`${cwd}/entries`);
      for (const [kind, key] of Object.entries(entries)) {
        await Deno.writeTextFile(
          `${cwd}/entries/${kind}.json`,
          JSON.stringify({ [key]: { release: kind, sha256: "a", size: 1 } }),
        );
      }
      const { code, text } = await runWorkflowStep("Merge", cwd, {
        KINDS: JSON.stringify(kinds),
      });
      return code === 0
        ? Object.keys(
          JSON.parse(await Deno.readTextFile(`${cwd}/out/snapshot-pins.json`)),
        ).sort()
        : text;
    } finally {
      await Deno.remove(cwd, { recursive: true });
    }
  };
  const five = {
    desktop: "snapshot",
    tablet: "tabletSnapshot",
    go: "goSnapshot",
    playwright: "playwrightSnapshot",
    notebook: "notebookSnapshot",
  };
  assertEquals(
    await merge(Object.keys(five), five),
    Object.values(five).sort(),
  );
  assertEquals(await merge(["go"], { go: "goSnapshot" }), ["goSnapshot"]);
  for (
    const entries of [{ go: "goSnapshot" }, {
      go: "goSnapshot",
      desktop: "snapshot",
    }] as Record<string, string>[]
  ) {
    assertStringIncludes(
      await merge(["go", "tablet"], entries) as string,
      "::error::expected one entry for each of",
    );
  }
  assertStringIncludes(
    await merge(["go", "tablet"], {
      go: "snapshot",
      tablet: "snapshot",
    }) as string,
    "::error::the merge lost an entry",
  );
});
