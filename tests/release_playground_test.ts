import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reassemblePublished, split } from "../scripts/release-snapshot.ts";
import { sha256Hex } from "../src/integrity.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// The script waits 5 s before each look for a dispatched run; the stub gh
// below lists it at once. Inherited by every script this file runs
// (fixtureEnv copies this environment).
Deno.env.set("YURT_RELEASE_POLL_SECS", "0");

/** This process's environment without git's own variables. Under a git
 * hook (the pre-commit fast suite runs this file) git exports GIT_DIR,
 * GIT_INDEX_FILE and friends, and a child `git -C <fixture>` would then
 * act on the repository being committed instead of the fixture: set its
 * user.name to "Test", add remotes, tag it. */
function fixtureEnv(
  extra: Record<string, string> = {},
): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(Deno.env.toObject()).filter(([key]) =>
      !key.startsWith("GIT_")
    ),
  );
  return { ...env, ...extra };
}

async function command(
  executable: string,
  args: string[],
  options: Deno.CommandOptions = {},
): Promise<Deno.CommandOutput> {
  const result = await new Deno.Command(executable, {
    args,
    stdout: "piped",
    stderr: "piped",
    ...options,
    clearEnv: true,
    env: fixtureEnv(options.env),
  }).output();
  return result;
}

/** The release script's sourced helpers (scripts/lib/), into a fixture
 * project at `root`. */
async function copyScriptLib(root: string): Promise<void> {
  await Deno.mkdir(join(root, "scripts/lib"), { recursive: true });
  for await (const entry of Deno.readDir(join(repoRoot, "scripts/lib"))) {
    await Deno.copyFile(
      join(repoRoot, "scripts/lib", entry.name),
      join(root, "scripts/lib", entry.name),
    );
  }
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const result = await command("git", ["-C", dir, ...args]);
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}

Deno.test("--pins-only does not require a kernel release tag", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-playground-" });
  try {
    const kernel = join(dir, "kernel");
    await Deno.mkdir(kernel);
    await command("git", ["init", "-q", kernel]);
    await git(
      kernel,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    const sha = await git(kernel, "rev-parse", "HEAD");
    await git(kernel, "remote", "add", "origin", kernel);

    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    const gh = join(bin, "gh");
    await Deno.writeTextFile(gh, "#!/bin/sh\nexit 0\n");
    await Deno.chmod(gh, 0o755);

    const releaseScript = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    const startup = releaseScript.split("# ---- the train label")[0];
    const harnessRoot = join(dir, "project");
    await Deno.mkdir(join(harnessRoot, "scripts/lib"), { recursive: true });
    await copyScriptLib(harnessRoot);
    const harness = join(harnessRoot, "scripts/release-playground.sh");
    await Deno.writeTextFile(
      harness,
      `${startup}\nprintf 'REACHED_TRAIN_SETUP\\n'\n`,
    );

    const result = await command(
      "bash",
      [
        harness,
        "--pins-only",
        "--kernel-sha",
        sha,
        "--ports-sha",
        sha,
        "--sandbox-sha",
        sha,
        "--kernel-wasm-release",
        "kernel-wasm-fixture",
        "--image-release",
        "image-fixture",
        "--desktop-host-release",
        "host-fixture",
        "--yurt-cli-release",
        "cli-fixture",
      ],
      {
        env: {
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          YURT_KERNEL_ROOT: kernel,
        },
      },
    );
    const output = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    assertEquals(result.code, 0, output);
    assertStringIncludes(output, "REACHED_TRAIN_SETUP");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("kernel release lookup verifies tags from linked worktrees", async () => {
  const dir = await Deno.makeTempDir({ prefix: "kernel-release-" });
  try {
    const remote = join(dir, "remote.git");
    const source = join(dir, "source");
    const checkout = join(dir, "checkout");
    const worktree = join(dir, "worktree");
    await command("git", ["init", "--bare", "-q", remote]);
    await command("git", ["init", "-q", source]);
    await git(source, "config", "user.name", "Test");
    await git(source, "config", "user.email", "test@example.invalid");
    await git(source, "remote", "add", "origin", remote);
    await git(source, "commit", "--allow-empty", "-qm", "tagged commit");
    const taggedSha = await git(source, "rev-parse", "HEAD");
    await git(source, "tag", "-a", "kernel-v1.0.0", "-m", "fixture");
    await git(source, "push", "-q", "origin", "HEAD", "--tags");
    await command("git", ["clone", "-q", remote, checkout]);
    await git(checkout, "worktree", "add", "--detach", worktree, "HEAD");

    const helper = join(repoRoot, "scripts/lib/kernel-release.sh");
    const resolve = (at: string, sha: string) =>
      command("bash", [
        "-c",
        'die() { echo "release-playground: $*" >&2; exit 1; }; source "$1"; existing_kernel_release "$2" "$3"',
        "kernel-release-test",
        helper,
        at,
        sha,
      ]);

    const valid = await resolve(worktree, taggedSha);
    assertEquals(valid.code, 0, new TextDecoder().decode(valid.stderr));
    assertEquals(
      new TextDecoder().decode(valid.stdout).trim(),
      "kernel-v1.0.0",
    );

    await git(source, "commit", "--allow-empty", "-qm", "moved tag target");
    await git(source, "tag", "-f", "kernel-v1.0.0");
    await git(source, "push", "-q", "--force", "origin", "kernel-v1.0.0");
    // The tag moved on the remote: no tag names the commit any more, so the
    // train cuts the next release (kernel-v1.0.1, the newest kernel-v<X.Y.Z>
    // + 1; a tag of another shape is no release).
    await git(source, "tag", "kernel-v1.0.0-rc", taggedSha);
    await git(source, "push", "-q", "origin", "kernel-v1.0.0-rc");
    const stale = await resolve(worktree, taggedSha);
    assertEquals(stale.code, 0, new TextDecoder().decode(stale.stderr));
    assertEquals(new TextDecoder().decode(stale.stdout), "");
    const next = await command("bash", [
      "-c",
      'die() { echo "release-playground: $*" >&2; exit 1; }; source "$1"; next_kernel_tag "$2"',
      "kernel-release-test",
      helper,
      worktree,
    ]);
    assertEquals(next.code, 0, new TextDecoder().decode(next.stderr));
    assertEquals(new TextDecoder().decode(next.stdout).trim(), "kernel-v1.0.1");

    await git(
      worktree,
      "remote",
      "set-url",
      "origin",
      join(dir, "missing.git"),
    );
    const unavailable = await resolve(worktree, taggedSha);
    assertEquals(unavailable.code, 1);
    assertStringIncludes(
      new TextDecoder().decode(unavailable.stderr),
      "could not fetch",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** kernel_release_for on its own: a kernel checkout whose origin has
 * kernel-v0.0.5 (and, when `extraTag`, kernel-v0.0.08) on an older commit and
 * `sha` untagged, the train's state, and a fake gh. `remoteTags` are tags
 * yurtos-kernel has that the checkout does not ("tag sha" per line). */
async function kernelReleaseFor(opts: {
  /** The state's recorded kernel_release step. */
  recorded?: { tag?: string; correlation_id?: string };
  remoteTags?: (shas: { sha: string; other: string }) => string;
  /** The dispatched run never appears (gh run list lists nothing). */
  noRun?: boolean;
  /** The dispatched run is listed as succeeded (its release still 404s). */
  runSucceeded?: boolean;
  /** The origin has kernel-v0.0.6 on another commit (and the fake remote too). */
  originTakesNext?: boolean;
  /** yurtos-kernel's tag lookups fail with a 502. */
  tagLookupError?: boolean;
  /** The checkout's origin is gone (its fetch fails). */
  noOrigin?: boolean;
  extraTag?: boolean;
  /** What creating the tag does: makes it (the default), is refused, finds it
   * made meanwhile at the train's commit or at another one, or makes it and
   * loses the answer. */
  tagCreate?: "refused" | "raced" | "taken" | "lost";
  /** The train's commit is on a branch, not in main's history. */
  offMain?: boolean;
  /** The files that commit changes, and whether the train is --kernel-only. */
  changes?: readonly string[];
  kernelOnly?: boolean;
  /** The release of kernel-v0.0.5, where the commit left main: published
   * (the default), absent, or its lookup fails. */
  baseRelease?: "absent" | "error";
  /** What main's scripts/verify-full-tier.sh does: passes (the default),
   * refuses, or cannot be fetched. */
  verifier?: "refuse" | "missing";
  env?: Record<string, string>;
}) {
  const dir = await Deno.makeTempDir({ prefix: "kernel-release-for-" });
  const origin = join(dir, "origin");
  await command("git", ["init", "-q", "-b", "main", origin]);
  const commit = (msg: string) =>
    git(
      origin,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      msg,
    );
  await commit("released");
  await git(origin, "tag", "kernel-v0.0.5");
  if (opts.extraTag) await git(origin, "tag", "kernel-v0.0.08");
  await commit("elsewhere");
  if (opts.originTakesNext) await git(origin, "tag", "kernel-v0.0.6");
  const elsewhere = await git(origin, "rev-parse", "HEAD");
  await git(origin, "reset", "-q", "--hard", "HEAD~1");
  for (const file of opts.changes ?? []) {
    await Deno.mkdir(join(origin, file, ".."), { recursive: true });
    await Deno.writeTextFile(join(origin, file), "changed");
    await git(origin, "add", file);
  }
  await commit("train");
  const sha = await git(origin, "rev-parse", "HEAD");
  if (opts.offMain) {
    await git(origin, "branch", "topic");
    await git(origin, "reset", "-q", "--hard", "HEAD~1");
  }
  const other = opts.originTakesNext ? elsewhere : "d".repeat(40);
  await command("git", ["clone", "-q", origin, join(dir, "kernel")]);
  if (opts.noOrigin) await Deno.remove(origin, { recursive: true });
  const state = join(dir, "state.json");
  await Deno.writeTextFile(
    state,
    JSON.stringify({
      steps: opts.recorded ? { kernel_release: opts.recorded } : {},
    }),
  );
  const bin = join(dir, "bin");
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    join(dir, "remote-tags"),
    opts.remoteTags?.({ sha, other }) ?? "",
  );
  await Deno.writeTextFile(
    join(bin, "gh"),
    `#!/bin/bash
printf '%s\\n' "$*" >> "${dir}/gh.log"
tagged() { awk -v t="$1" '$1 == t { print $2 }' "${dir}/remote-tags"; }
case "$*" in
  "api repos/YurtOS/yurtos-kernel/git/ref/tags/"*)
    ${opts.tagLookupError ? 'echo "gh: HTTP 502" >&2; exit 1' : ":"}
    t=\${2#repos/YurtOS/yurtos-kernel/git/ref/tags/}
    [ -n "$(tagged "$t")" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    echo '{}';;
  "api repos/YurtOS/yurtos-kernel/commits/refs/tags/"*)
    t=\${2#repos/YurtOS/yurtos-kernel/commits/refs/tags/}; tagged "$t";;
  "api repos/YurtOS/yurtos-kernel/releases/tags/kernel-v0.0.5 "*)
    case ${opts.baseRelease ?? "published"} in
      published) echo kernel-v0.0.5;;
      absent) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
      *) echo "gh: HTTP 502" >&2; exit 1;;
    esac;;
  "api repos/YurtOS/yurtos-kernel/releases/tags/"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
  "api -H Accept: application/vnd.github.raw repos/YurtOS/yurtos-kernel/contents/scripts/verify-full-tier.sh?ref=main")
    case ${opts.verifier ?? "pass"} in
      pass) echo 'echo "verified $1 in $GITHUB_REPOSITORY"';;
      refuse) echo 'echo "not green: $1"; exit 1';;
      *) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
    esac;;
  "api -X POST repos/YurtOS/yurtos-kernel/git/refs -f ref=refs/tags/"*)
    t=\${6#ref=refs/tags/}; at=\${8#sha=}
    case ${opts.tagCreate ?? "made"} in
      made) echo "$t $at" >> "${dir}/remote-tags"; echo '{"ref":"made"}';;
      lost) echo "$t $at" >> "${dir}/remote-tags"; echo "gh: HTTP 502" >&2; exit 1;;
      raced) echo "$t $at" >> "${dir}/remote-tags"; echo "gh: Reference already exists (HTTP 422)" >&2; exit 1;;
      taken) echo "$t ${other}" >> "${dir}/remote-tags"; echo "gh: Reference already exists (HTTP 422)" >&2; exit 1;;
      refused) echo "gh: Repository rule violations found (HTTP 422)" >&2; exit 1;;
    esac;;
  "workflow run release-kernel.yml "*) ;;
  "run list "*) ${
      opts.noRun
        ? ":"
        : opts.runSucceeded
        ? 'echo "completed success https://example.invalid/run"'
        : 'echo "in_progress - https://example.invalid/run"'
    };;
  *) echo "unexpected gh call: $*" >&2; exit 2;;
esac
`,
  );
  await Deno.chmod(join(bin, "gh"), 0o755);
  const result = await command("bash", [
    "-c",
    `set -euo pipefail
state=$2 kernel_only=${opts.kernelOnly ? 1 : 0}
say() { echo "==> $*" >&2; }
die() { echo "release-playground: $*" >&2; exit 1; }
resume_command() { echo RESUME; }
step_get() { jq -r ".steps[\\"$1\\"].$2 // empty" "$state"; }
step_set() { local tmp; tmp=$(mktemp); jq ".steps[\\"$1\\"].$2 = $3" "$state" > "$tmp" && mv "$tmp" "$state"; }
source "$1"
tag=$(kernel_release_for "$3" "$4")
echo "TAG=$tag"`,
    "kernel-release-for",
    join(repoRoot, "scripts/lib/kernel-release.sh"),
    state,
    join(dir, "kernel"),
    sha,
  ], {
    env: {
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      YURT_RELEASE_POLL_SECS: "0",
      YURT_KERNEL_RELEASE_TIMEOUT_SECS: "0",
      ...opts.env,
    },
  });
  const decode = (b: Uint8Array) => new TextDecoder().decode(b);
  const calls = (await Deno.readTextFile(join(dir, "gh.log")).catch(() => ""))
    .split("\n").filter((l) => l);
  const out = {
    code: result.code,
    output: decode(result.stdout) + decode(result.stderr),
    calls,
    dispatches: calls.filter((c) => c.startsWith("workflow run")),
    tagCreates: calls.filter((c) => c.startsWith("api -X POST")),
    state: JSON.parse(await Deno.readTextFile(state)).steps.kernel_release ??
      {},
    sha,
    other,
  };
  await Deno.remove(dir, { recursive: true });
  return out;
}

Deno.test("kernel release: a failed tag fetch stops the train before it numbers or dispatches a release", async () => {
  const f = await kernelReleaseFor({ noOrigin: true });
  assertEquals(f.code, 1, f.output);
  assertStringIncludes(f.output, "could not fetch kernel-v* tags");
  assertEquals(f.dispatches, [], f.output);
  assertEquals(f.output.includes("TAG="), false, f.output);
  assertEquals(f.state.tag, undefined);
});

Deno.test("kernel release: the next tag is numbered in base 10 and dispatched for the train's commit", async () => {
  const f = await kernelReleaseFor({ extraTag: true });
  // The timeout (0) stops the wait; the dispatch happened once, for v0.0.9.
  assertEquals(f.dispatches.length, 1, f.output);
  assertStringIncludes(
    f.dispatches[0],
    `-f publish=true -f tag=kernel-v0.0.9 -f sha=${f.sha} -f correlation_id=kernel-`,
  );
  assertEquals(f.state.tag, "kernel-v0.0.9");
});

Deno.test("kernel release: a recorded tag that now names another commit is numbered again", async () => {
  const f = await kernelReleaseFor({
    recorded: { tag: "kernel-v0.0.6", correlation_id: "kernel-old" },
    remoteTags: ({ other }) => `kernel-v0.0.6 ${other}\n`,
  });
  assertStringIncludes(f.output, "now names");
  assertStringIncludes(f.output, "numbering the release again");
  // kernel-v0.0.6 is taken on the remote: the checkout's tags say v0.0.6
  // next, which the remote refuses.
  assertEquals(f.code, 1, f.output);
  assertStringIncludes(
    f.output,
    "the next kernel release tag, kernel-v0.0.6, already names",
  );
  assertEquals(f.dispatches, [], f.output);
});

Deno.test("kernel release: a recorded tag taken by another commit is replaced by the next free one", async () => {
  const f = await kernelReleaseFor({
    recorded: { tag: "kernel-v0.0.6", correlation_id: "kernel-old" },
    originTakesNext: true,
    remoteTags: ({ other }) => `kernel-v0.0.5 x\nkernel-v0.0.6 ${other}\n`,
  });
  assertStringIncludes(f.output, "numbering the release again");
  assertEquals(f.dispatches.length, 1, f.output);
  assertStringIncludes(
    f.dispatches[0],
    `-f tag=kernel-v0.0.7 -f sha=${f.sha} `,
  );
  assertEquals(f.state.tag, "kernel-v0.0.7");
  assertEquals(
    f.state.correlation_id.startsWith("kernel-") &&
      f.state.correlation_id !== "kernel-old",
    true,
  );
});

for (const recorded of [{ tag: "kernel-v0.0.6" }, undefined]) {
  Deno.test(`kernel release: a failed lookup of ${recorded ? "a recorded" : "a new"} tag stops the train`, async () => {
    const f = await kernelReleaseFor({ recorded, tagLookupError: true });
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(
      f.output,
      "could not look up yurtos-kernel's tag kernel-v0.0.6 (gh: HTTP 502)",
    );
    assertEquals(f.dispatches, [], f.output);
  });
}

Deno.test("kernel release: a run that succeeded without a published release is cleared", async () => {
  const f = await kernelReleaseFor({
    runSucceeded: true,
    env: { YURT_KERNEL_RELEASE_TIMEOUT_SECS: "60" },
  });
  assertEquals(f.code, 1, f.output);
  assertStringIncludes(
    f.output,
    "succeeded (https://example.invalid/run) but kernel-v0.0.6 has no published release",
  );
  assertStringIncludes(f.output, "RESUME dispatches again");
  assertEquals(f.state.correlation_id, null);
});

Deno.test("kernel release: a recorded tag that names the train's commit is kept", async () => {
  const f = await kernelReleaseFor({
    recorded: { tag: "kernel-v0.0.6" },
    remoteTags: ({ sha }) => `kernel-v0.0.6 ${sha}\n`,
  });
  assertEquals(f.tagCreates, [], f.output);
  assertEquals(f.dispatches.length, 1, f.output);
  assertStringIncludes(f.dispatches[0], "-f tag=kernel-v0.0.6 ");
});

for (const tagCreate of [undefined, "raced", "lost"] as const) {
  Deno.test(`kernel release: the tag is created at the commit before the dispatch (${tagCreate ?? "made"})`, async () => {
    const f = await kernelReleaseFor({ tagCreate });
    const create =
      `api -X POST repos/YurtOS/yurtos-kernel/git/refs -f ref=refs/tags/kernel-v0.0.6 -f sha=${f.sha}`;
    assertEquals(f.tagCreates, [create], f.output);
    assertEquals(f.dispatches.length, 1, f.output);
    const created = f.calls.indexOf(create);
    const verified = f.calls.findIndex((c) => c.includes("verify-full-tier"));
    assertEquals(verified >= 0 && verified < created, true, f.output);
    assertEquals(created < f.calls.indexOf(f.dispatches[0]), true, f.output);
    assertStringIncludes(
      f.output,
      `verified ${f.sha} in YurtOS/yurtos-kernel`,
    );
  });
}

for (
  const [name, opts, message, creates] of [
    [
      "a refused tag",
      { tagCreate: "refused" },
      "could not create yurtos-kernel's tag kernel-v0.0.6 (gh: Repository rule violations found (HTTP 422))",
      1,
    ],
    [
      "a tag taken meanwhile by another commit",
      { tagCreate: "taken" },
      "yurtos-kernel's kernel-v0.0.6 names dddd",
      1,
    ],
    [
      "a commit that is not on main",
      { offMain: true },
      "is not in the history of origin/main",
      0,
    ],
    [
      "a kernel fix off main, in a train that is not kernel-only",
      { offMain: true, changes: ["packages/kernel/src/dispatch/a.rs"] },
      "is not in the history of origin/main",
      0,
    ],
    [
      "a kernel-only train's commit that changes more than the kernel",
      {
        offMain: true,
        kernelOnly: true,
        changes: [
          "packages/kernel/src/dispatch/a.rs",
          "packages/runtime-wasmtime/b.rs",
        ],
      },
      "packages/runtime-wasmtime/b.rs",
      0,
    ],
    [
      "a kernel-only train's commit that changes what the runtime may take",
      {
        offMain: true,
        kernelOnly: true,
        changes: ["packages/kernel/src/net/a.rs", "packages/kernel/src/vfs.rs"],
      },
      "packages/kernel/src/vfs.rs",
      0,
    ],
    [
      "kernel fixes on a tagged kernel that was never released",
      {
        offMain: true,
        kernelOnly: true,
        changes: ["packages/kernel/src/dispatch/a.rs"],
        baseRelease: "absent",
      },
      "which no kernel-v* release is of",
      0,
    ],
    [
      "kernel fixes whose base release cannot be looked up",
      {
        offMain: true,
        kernelOnly: true,
        changes: ["packages/kernel/src/dispatch/a.rs"],
        baseRelease: "error",
      },
      "could not look up yurtos-kernel's release kernel-v0.0.5",
      0,
    ],
    [
      "a commit without a green full tier",
      { verifier: "refuse" },
      "its full CI tier did not run green",
      0,
    ],
    [
      "an unreadable verifier",
      { verifier: "missing" },
      "could not read yurtos-kernel main's scripts/verify-full-tier.sh",
      0,
    ],
  ] as const
) {
  Deno.test(`kernel release: ${name} stops the train before its dispatch`, async () => {
    const f = await kernelReleaseFor(opts);
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, message);
    assertEquals(f.tagCreates.length, creates, f.output);
    assertEquals(f.dispatches, [], f.output);
    // Nothing to clear: the --resume creates the tag and dispatches.
    assertEquals(f.state, { tag: "kernel-v0.0.6" });
  });
}

Deno.test("kernel release: a kernel-only train tags kernel fixes off main", async () => {
  const f = await kernelReleaseFor({
    offMain: true,
    kernelOnly: true,
    changes: ["packages/kernel/src/dispatch/a.rs"],
  });
  assertEquals(f.tagCreates.length, 1, f.output);
  assertEquals(f.dispatches.length, 1, f.output);
});

Deno.test("kernel release: a dispatch whose run never appears is cleared, and says how", async () => {
  const f = await kernelReleaseFor({
    noRun: true,
    env: {
      YURT_KERNEL_RELEASE_TIMEOUT_SECS: "60",
      YURT_KERNEL_RUN_APPEAR_SECS: "0",
    },
  });
  assertEquals(f.code, 1, f.output);
  assertStringIncludes(f.output, "started no run in 0s");
  assertStringIncludes(f.output, ".steps.kernel_release.correlation_id");
  assertStringIncludes(f.output, "RESUME dispatches again");
  assertEquals(f.dispatches.length, 1, f.output);
  assertEquals(f.state.correlation_id, null);
  assertEquals(f.state.tag, "kernel-v0.0.6");
});

Deno.test("resume watches a recorded kernel run without resolving its tag", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-resume-" });
  try {
    const root = join(dir, "project");
    await Deno.mkdir(join(root, "scripts/lib"), { recursive: true });
    await copyScriptLib(root);
    await writePinnedCli(root);
    const scriptPath = join(root, "scripts/release-playground.sh");
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    const throughKernelStep = source.split(
      "# [2] the image and the sealable cpython, one run.",
    )[0];
    await Deno.writeTextFile(
      scriptPath,
      `${throughKernelStep}\nfi\nprintf 'REACHED_IMAGE_STEP\\n'\n`,
    );

    const train = "playground-2026.09.28-aaaaaaa";
    const sha = "a".repeat(40);
    const stateDir = join(dir, "state/yurt-playground/releases");
    await Deno.mkdir(stateDir, { recursive: true });
    await Deno.writeTextFile(
      join(stateDir, `${train}.json`),
      JSON.stringify({
        train,
        kernel_sha: sha,
        ports_sha: sha,
        sandbox_sha: sha,
        build_image: true,
        validate: 0,
        // Where [3] builds, recorded at the start (as every train since
        // that record does).
        steps: { kernel_wasm: { run_id: 123 }, native: { ref: "main" } },
      }),
    );

    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    const gh = join(bin, "gh");
    await Deno.writeTextFile(
      gh,
      "#!/bin/sh\ncase \"$1 $2\" in\n  'auth status') exit 0;;\n  'run view') echo completed/success;;\n  'run watch') exit 0;;\n  *) echo \"unexpected gh call: $*\" >&2; exit 1;;\nesac\n",
    );
    await Deno.chmod(gh, 0o755);

    const result = await command(
      "bash",
      [scriptPath, "--resume", "--train", train],
      {
        env: {
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          XDG_STATE_HOME: join(dir, "state"),
          YURT_KERNEL_ROOT: join(dir, "missing-kernel-checkout"),
        },
      },
    );
    const output = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    assertEquals(result.code, 0, output);
    assertStringIncludes(output, "REACHED_IMAGE_STEP");
    const state = JSON.parse(
      await Deno.readTextFile(join(stateDir, `${train}.json`)),
    );
    assertEquals(state.steps.kernel_wasm.conclusion, "success");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A project whose release script stops before the image step, a `gh` that
 * answers `auth status`, `run view` with `runView` and `run watch` with
 * `watchExit`, and a state directory holding `trains`, each state file last
 * written `minutesAgo` before now (the order a bare --resume goes by). */
async function resumeFixture(
  trains: { train: string; validate: 0 | 1; minutesAgo?: number }[],
  gh: {
    runView: string;
    watchExit: number;
    native?:
      | "failure"
      | "skipped"
      | "earlier"
      | "active"
      | "refused"
      | "hidden"
      | "changed";
  },
) {
  const dir = await Deno.makeTempDir({ prefix: "release-resume-" });
  const root = join(dir, "project");
  await Deno.mkdir(join(root, "scripts/lib"), { recursive: true });
  await copyScriptLib(root);
  await writePinnedCli(root);
  const scriptPath = join(root, "scripts/release-playground.sh");
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  await Deno.writeTextFile(
    scriptPath,
    `${
      gh.native
        ? source.split("# [1] the kernel wasm (reused: nothing to build)")[0] +
          'dispatch_and_watch native "$sandbox_repo" release-native.yml'
        : source.split("# [2] the image and the sealable cpython, one run.")[0]
    }\nfi\nprintf 'REACHED_IMAGE_STEP\\n'\n`,
  );
  const stateDir = join(dir, "state/yurt-playground/releases");
  await Deno.mkdir(stateDir, { recursive: true });
  const sha = "a".repeat(40);
  for (const { train, validate, minutesAgo = 0 } of trains) {
    const file = join(stateDir, `${train}.json`);
    await Deno.writeTextFile(
      file,
      JSON.stringify({
        train,
        kernel_sha: sha,
        ports_sha: sha,
        sandbox_sha: sha,
        build_image: true,
        validate,
        // Where [3] builds, recorded at the start (as every train since
        // that record does).
        steps: {
          kernel_wasm: { run_id: 123 },
          native: { ref: "main", ...(gh.native ? { run_id: 456 } : {}) },
        },
      }),
    );
    const written = new Date(Date.now() - minutesAgo * 60_000);
    await Deno.utime(file, written, written);
  }
  const bin = join(dir, "bin");
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    join(bin, "gh"),
    `#!/bin/sh
case "$*" in
  'api repos/YurtOS/yurt-sandbox --jq .permissions.push')
    echo ${gh.native !== "hidden"}; exit 0;;
  'api repos/YurtOS/yurt-sandbox/releases '*)
    case "${gh.native}" in
      failure|earlier) echo "desktop-host-${trains[0].train}";;
    esac
    exit 0;;
  'run view 456 '*'--json status,conclusion,attempt')
    if [ "${gh.native}" = changed ] && [ ! -e "${dir}/queried" ]; then
      touch "${dir}/queried"
      echo '{"status":"completed","conclusion":"failure","attempt":1}'
      exit 0
    fi
    echo '{"status":"${
      gh.native === "active" ? "in_progress" : "completed"
    }","conclusion":"failure","attempt":2}'
    exit 0;;
  'run view 456 '*'--json status,conclusion,attempt,jobs')
    echo '{"status":"completed","conclusion":"failure","attempt":1,"jobs":[{"name":"publish","conclusion":"failure","steps":[]}]}'
    exit 0;;
  'workflow run release-native.yml '*)
    if [ "${gh.native}" = refused ]; then echo "could not create workflow dispatch event: HTTP 422: Unexpected inputs provided" >&2; exit 1; fi
    echo "unexpected gh call: $*" >&2; exit 1;;
  'run list '*'rel-'*) echo 789; exit 0;;
  'run watch 789 '*) exit 0;;
  'run rerun '*) touch "${dir}/rerun"; exit 1;;
esac
case "$1 $2" in
  'auth status') exit 0;;
  'run view') echo ${gh.runView};;
  'run watch') exit ${gh.watchExit};;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
  );
  await Deno.chmod(join(bin, "gh"), 0o755);
  const run = async (...args: string[]) => {
    const result = await command("bash", [scriptPath, ...args], {
      env: {
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        XDG_STATE_HOME: join(dir, "state"),
        YURT_KERNEL_ROOT: join(dir, "missing-kernel-checkout"),
      },
    });
    return {
      code: result.code,
      output: new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr),
    };
  };
  const reran = () =>
    Deno.stat(join(dir, "rerun")).then(() => true, () => false);
  return { run, reran, cleanup: () => Deno.remove(dir, { recursive: true }) };
}

const today = new Date().toISOString().slice(0, 10).replaceAll("-", ".");

Deno.test("a bare --resume does not pass over a newer rehearsal to an older real train", async () => {
  // 2026-10-12: `--resume` after a failed rehearsal resumed the abandoned
  // real train playground-2026.09.29-c48d70d and dispatched its native run.
  const fixture = await resumeFixture([
    { train: "playground-2026.09.29-c48d70d", validate: 0, minutesAgo: 60 },
    { train: `playground-${today}-5ddc591-validate`, validate: 1 },
  ], { runView: "completed/success", watchExit: 0 });
  try {
    const { code, output } = await fixture.run("--resume");
    assertEquals(code, 1, output);
    assertStringIncludes(
      output,
      `--resume --train playground-${today}-5ddc591 --validate`,
    );
    assertEquals(output.includes("REACHED_IMAGE_STEP"), false, output);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a bare --resume --validate takes the rehearsal last worked on, whatever its suffix", async () => {
  const train = `playground-${today}-5ddc591`;
  const fixture = await resumeFixture([
    {
      train: `${train}.1766700002-validate`,
      validate: 1,
      minutesAgo: 60,
    },
    { train: `${train}.1766700001-validate`, validate: 1 },
  ], { runView: "completed/success", watchExit: 0 });
  try {
    const { code, output } = await fixture.run("--resume", "--validate");
    assertEquals(code, 0, output);
    assertStringIncludes(output, `train   ${train}.1766700001-validate`);
    assertStringIncludes(output, "REACHED_IMAGE_STEP");
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a bare --resume does not pick a train that started on another day", async () => {
  const fixture = await resumeFixture([
    { train: "playground-2026.09.29-c48d70d", validate: 0 },
  ], { runView: "completed/success", watchExit: 0 });
  try {
    const bare = await fixture.run("--resume");
    assertEquals(bare.code, 1, bare.output);
    assertStringIncludes(bare.output, "did not start today");
    assertStringIncludes(
      bare.output,
      "--resume --train playground-2026.09.29-c48d70d",
    );
    // Named, it resumes.
    const named = await fixture.run(
      "--resume",
      "--train",
      "playground-2026.09.29-c48d70d",
    );
    assertEquals(named.code, 0, named.output);
    assertStringIncludes(named.output, "REACHED_IMAGE_STEP");
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("native publication failure keeps the original run on watch and resume", async () => {
  for (const runView of ["in_progress/", "completed/failure"]) {
    const fixture = await resumeFixture([
      { train: `playground-${today}-5ddc591`, validate: 0 },
    ], { runView, watchExit: 1, native: "failure" });
    try {
      const { code, output } = await fixture.run("--resume");
      assertEquals(code, 1, output);
      assertStringIncludes(
        output,
        "gh run rerun 456 --repo YurtOS/yurt-sandbox --failed",
      );
      assertEquals(output.includes("dispatching again"), false);
      assertEquals(await fixture.reran(), false);
    } finally {
      await fixture.cleanup();
    }
  }
});

Deno.test("native resume checks publication on earlier attempts", async () => {
  const fixture = await resumeFixture([
    { train: `playground-${today}-5ddc591`, validate: 0 },
  ], { runView: "completed/failure", watchExit: 1, native: "earlier" });
  try {
    const { output } = await fixture.run("--resume");
    assertStringIncludes(output, "Native run 456 has existing releases");
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("native resume stops on hidden drafts or concurrent reruns", async () => {
  for (const native of ["active", "changed", "hidden"] as const) {
    const fixture = await resumeFixture([
      { train: `playground-${today}-5ddc591`, validate: 0 },
    ], { runView: "completed/failure", watchExit: 1, native });
    try {
      const { output } = await fixture.run("--resume");
      assertStringIncludes(
        output,
        native === "hidden"
          ? "Cannot confirm draft visibility"
          : "Native run 456 changed or is still active",
      );
    } finally {
      await fixture.cleanup();
    }
  }
});

Deno.test("rejected native dispatch leaves no pending lookup", async () => {
  const fixture = await resumeFixture([
    { train: `playground-${today}-5ddc591`, validate: 0 },
  ], { runView: "completed/failure", watchExit: 1, native: "refused" });
  try {
    for (let n = 0; n < 2; n++) {
      const { output } = await fixture.run("--resume");
      assertStringIncludes(output, "GitHub refused the dispatch");
    }
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("native resume permits redispatch when publish was skipped", async () => {
  const fixture = await resumeFixture([
    { train: `playground-${today}-5ddc591`, validate: 0 },
  ], { runView: "completed/failure", watchExit: 1, native: "skipped" });
  try {
    const { output } = await fixture.run("--resume");
    assertStringIncludes(
      output,
      "unexpected gh call: workflow run release-native.yml",
    );
    // Simulate an accepted dispatch with a lost response. Resume must
    // locate it by the saved correlation ID instead of dispatching again.
    const recovered = await fixture.run("--resume");
    assertEquals(recovered.code, 0, recovered.output);
    assertStringIncludes(recovered.output, "watch release-native.yml run 789");
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a failed rehearsal step names the command that resumes it", async () => {
  const train = `playground-${today}-5ddc591`;
  const fixture = await resumeFixture([
    { train: `${train}-validate`, validate: 1 },
  ], { runView: "in_progress/", watchExit: 1 });
  try {
    const { code, output } = await fixture.run("--resume", "--validate");
    assertEquals(code, 1, output);
    assertStringIncludes(
      output,
      `failed; fix it, then scripts/release-playground.sh --resume --train ${train} --validate`,
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a bare --resume takes the real train written after its own rehearsal", async () => {
  // Labels do not order by time: X-validate sorts after X. With the
  // rehearsal left unfinished and the real train X the one last worked on,
  // --resume means X.
  const train = `playground-${today}-5ddc591`;
  const fixture = await resumeFixture([
    { train: `${train}-validate`, validate: 1, minutesAgo: 60 },
    { train, validate: 0 },
  ], { runView: "completed/success", watchExit: 0 });
  try {
    const { code, output } = await fixture.run("--resume");
    assertEquals(code, 0, output);
    assertStringIncludes(output, `train   ${train}`);
    assertStringIncludes(output, "REACHED_IMAGE_STEP");
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("a bare --resume takes the train written last, not the higher kernel sha", async () => {
  // Two trains on one day tie on the date; the label then orders by sha.
  const fixture = await resumeFixture([
    { train: `playground-${today}-fffffff`, validate: 0, minutesAgo: 60 },
    { train: `playground-${today}-0000000`, validate: 0 },
  ], { runView: "completed/success", watchExit: 0 });
  try {
    const { code, output } = await fixture.run("--resume");
    assertEquals(code, 0, output);
    assertStringIncludes(output, `train   playground-${today}-0000000`);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("--resume keeps the repository of an --image-release train's image and seal", async () => {
  // #196: the state file recorded only the image's tag, so a resumed train
  // looked for it in yurt-packages and failed at the sidecar fetch, and the
  // --python-seal-release given at the start was dropped.
  const dir = await Deno.makeTempDir({ prefix: "release-resume-image-" });
  try {
    const root = join(dir, "project");
    await Deno.mkdir(join(root, "scripts/lib"), { recursive: true });
    await copyScriptLib(root);
    const scriptPath = join(root, "scripts/release-playground.sh");
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    // Stop once the state file is written; report what [3] and [4] would use.
    await Deno.writeTextFile(
      scriptPath,
      `${
        source.split("# ---- dispatch + watch one workflow")[0]
      }\nfi\nprintf 'IMAGE=%s@%s SEAL=%s@%s\\n' "$image_repo" "$image_release" "\${seal_repo:-}" "\${seal_release:-}"\n`,
    );
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/bash\ncase "$*" in${sdkGhCases()}\n  "auth status"|"release view "*) exit 0;;\n  *) echo "unexpected gh call: $*" >&2; exit 1;;\nesac\n`,
    );
    await Deno.chmod(join(bin, "gh"), 0o755);
    // A real train builds only commits on main: one checkout whose
    // origin/main has the commit, standing in for yurt-sandbox and
    // yurtos-kernel.
    const origin = join(dir, "origin");
    await command("git", ["init", "-q", "-b", "main", origin]);
    await git(
      origin,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "main",
    );
    const checkout = join(dir, "checkout");
    await command("git", ["clone", "-q", origin, checkout]);
    const sha = await git(origin, "rev-parse", "HEAD");
    const run = async (...args: string[]) => {
      const result = await command("bash", [scriptPath, ...args], {
        env: {
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          XDG_STATE_HOME: join(dir, "state"),
          YURT_KERNEL_ROOT: checkout,
          YURT_SANDBOX_ROOT: checkout,
        },
      });
      const output = new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr);
      assertEquals(result.code, 0, output);
      return output;
    };

    const train = "playground-2026.10.12-5ddc591";
    const image = "YurtOS/yurt-ports@playground-image-x";
    const seal = "YurtOS/yurt-ports@python-seal-x";
    const started = await run(
      "--train",
      train,
      "--kernel-sha",
      sha,
      "--ports-sha",
      sha,
      "--sandbox-sha",
      sha,
      "--image-release",
      image,
      "--python-seal-release",
      seal,
    );
    assertStringIncludes(started, `IMAGE=${image} SEAL=${seal}`);

    const resumed = await run("--resume", "--train", train);
    assertStringIncludes(resumed, `IMAGE=${image} SEAL=${seal}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("--resume reads a merged pin PR's pins after its branch is deleted", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-merged-pin-pr-" });
  try {
    const train = "playground-2026.10.25-aaaaaaa";
    // origin: the merge commit holds the pins; the PR's branch is gone, as
    // `gh pr merge --delete-branch` leaves it.
    const origin = join(dir, "origin");
    await command("git", ["init", "-q", origin]);
    await Deno.mkdir(join(origin, "artifacts"));
    await Deno.writeTextFile(
      join(origin, "artifacts/pins.json"),
      JSON.stringify({ pythonSeal: { release: `python-seal-${train}` } }),
    );
    const author = [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=t@example.invalid",
    ];
    await git(origin, "add", "artifacts/pins.json");
    await git(origin, ...author, "commit", "-qm", `release: ${train}`);
    const mergeSha = await git(origin, "rev-parse", "HEAD");
    await git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    const root = join(dir, "project");
    await command("git", ["clone", "-q", origin, root]);

    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    const block = source.split("# [4] the pin PR, merged on a yes")[1]
      .split('if [ "$pr_state" != MERGED ]; then')[0];
    const scriptPath = join(dir, "block.sh");
    await Deno.writeTextFile(
      scriptPath,
      `set -euo pipefail
say() { printf '==> %s\\n' "$*" >&2; }
die() { echo "release-playground: $*" >&2; exit 1; }
root=${JSON.stringify(root)}
train=${JSON.stringify(train)}
image_rev_note=
# [4] the pin PR${block}
printf 'SEAL=%s\\n' "$seal_release_of_train"
`,
    );

    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    const pr = "https://github.com/YurtOS/yurt-playground/pull/1";
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  'pr list') echo '{"url":"${pr}","state":"MERGED"}';;
  'pr view') echo '${mergeSha}';;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
    );
    await Deno.chmod(join(bin, "gh"), 0o755);

    const result = await command("bash", [scriptPath], {
      env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` },
    });
    const output = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    assertEquals(result.code, 0, output);
    assertStringIncludes(output, `SEAL=python-seal-${train}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A train resumed after its kernel step, with yurt-ports, yurtos-kernel and
 * yurt-sandbox checkouts whose origin/main has `main` and whose PR branch has
 * `pr` (each kernel commit carries a kernel-v* tag), and a `gh` that logs
 * every call to `gh.log`: dispatches succeed, releases do not exist (except
 * `imageRelease`), and yurt-ports and yurt-sandbox branches live in marker
 * directories (created by `api -X POST .../git/refs`, deleted by
 * `api -X DELETE`). */
/** The CLI the fixture's pins.json records, as [4] writes it: one asset and
 * one sha256 per platform. [2]'s smoke installs the amd64 .deb. */
const pinnedCliDebSha256 = "f".repeat(63) + "0";
const pinnedCli = {
  releaseRepo: "YurtOS/yurt-sandbox",
  release: "yurt-cli-pinned",
  assets: {
    "aarch64-apple-darwin": "yurt-aarch64-apple-darwin.tar.gz",
    "x86_64-unknown-linux-gnu": "yurt_0.1.0+pinned_amd64.deb",
    "aarch64-unknown-linux-gnu": "yurt_0.1.0+pinned_arm64.deb",
  },
  sha256: {
    "aarch64-apple-darwin": "a".repeat(64),
    "x86_64-unknown-linux-gnu": pinnedCliDebSha256,
    "aarch64-unknown-linux-gnu": "b".repeat(64),
  },
};

/** A pins.json with only the CLI, which a train reads before [1]. */
async function writePinnedCli(root: string) {
  await Deno.mkdir(join(root, "artifacts"), { recursive: true });
  await Deno.writeTextFile(
    join(root, "artifacts/pins.json"),
    JSON.stringify({ yurtCli: pinnedCli }),
  );
}

type KernelRelease =
  | "published"
  | "later"
  | "pending"
  | "failed"
  | "norun"
  | "flaky"
  | "slow"
  | "error";
const kernelRun = "https://github.com/YurtOS/yurtos-kernel/actions/runs/9";
const packagesSha = "c".repeat(40);
/** The image inputs identity the script records for a train at these shas. */
const imageIdentity = (ports: string, packages = packagesSha) =>
  `ports=${ports} packages=${packages} jupyter=jupyter-payload-x`;

/** What `gh release view --json isDraft,assets,createdAt` says of a
 * reused release: the assets [4] reads from it. */
function releaseJson(tag: string, drafts: string[], missing: string[]): string {
  const targets = [
    "aarch64-apple-darwin",
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
  ];
  const names = tag === "kernel-wasm-prev"
    ? ["kernel-wasm.wasm"]
    : tag === "desktop-host-prev"
    ? targets.map((t) => `yurt-desktop-host-${t}.tar.gz`)
    : Object.values(pinnedCli.assets);
  const assets = names.flatMap((n) => [n, `${n}.sha256`])
    .filter((n) => !missing.includes(n)).map((name) => ({ name }));
  return JSON.stringify({
    isDraft: drafts.includes(tag),
    assets,
    createdAt: "2026-01-01T00:00:00Z",
  });
}

// The sha256 sidecars imageStepFixture's releases carry.
const kernelWasmSha256 = "c".repeat(64);
const imageSha256 = "d".repeat(64);
const slimSha256 = "e".repeat(64);

async function imageStepFixture(
  opts: {
    validate: 0 | 1;
    ports: "main" | "pr";
    kernel: "main" | "pr";
    sandbox?: "main" | "pr";
    fresh?: boolean;
    /** A hand-cut image (--image-release): [2] is skipped. */
    imageRelease?: string;
    /** A branch left in yurt-sandbox by an unfinished rehearsal. */
    staleSandboxBranch?: boolean;
    /** The [3] ref the resumed train's state file recorded. */
    nativeRef?: string;
    /** Where YURT_SANDBOX_ROOT points, under the fixture (a checkout by default). */
    sandboxRoot?: string;
    /** The kernel wasm run ([1]) fails. */
    failKernelRun?: boolean;
    /** pins.json's yurtCli entry, in place of the pinned CLI below. */
    yurtCli?: unknown;
    /** Stop where [4] starts and print the CLI it would pin. */
    stopAtPins?: boolean;
    /** yurtos-kernel's release of the kernel's kernel-v* tag: published
     * (the default: reused, nothing dispatched); otherwise missing (404) at
     * the first look, so the train dispatches release-kernel.yml, and then
     * published from the third look on while that run is in progress
     * (later) or not listed yet (slow); a 502 at the second look, then
     * published (flaky); missing while the run is in progress (pending),
     * failed, or absent (norun); or its first lookup fails with a 401
     * (error). */
    kernelRelease?: KernelRelease;
    /** The kernel's main commit has no kernel-v* tag: the newest release
     * tag is kernel-v0.0.9 (elsewhere), so the train cuts kernel-v0.0.10. */
    kernelUntagged?: boolean;
    /** What the pinned host's release notes say of its binaries. */
    hostNotes?: string;
    /** A file yurt-sandbox main changed after the pinned host was built. */
    sandboxChange?: string;
    /** Pass --kernel-only (and no --ports-sha). The kernel's pr commit is
     * then a release of its own, kernel-v0.0.10, unless kernelUntagged. */
    kernelOnly?: boolean;

    /** YURT_KERNEL_RELEASE_TIMEOUT_SECS for the script. */
    kernelReleaseTimeout?: string;
    /** Pass --browser-only. */
    browserOnly?: boolean;
    /** The resumed train's state file records a browser-only train. */
    stateBrowserOnly?: boolean;
    /** More arguments for the script. */
    extraArgs?: string[];
    /** The pins.json the train starts from, built from the fixture's shas
     * (replaces the default). */
    pins?: (shas: Record<string, { main: string; pr: string }>) => unknown;
    /** What `gh release view` says of a tag that is not in `releases`. */
    cleanupLookup?: string;
    /** Release tags that exist (`gh release view` succeeds). */
    releases?: string[];
    /** Release tags that are drafts. */
    drafts?: string[];
    /** Asset names missing from the existing releases. */
    missingAssets?: string[];
    /** Commits on yurt-sandbox main since the pinned host was built:
     * none (default), to release-native.yml, to a composite action it
     * uses, or the API fails. */
    workflowChange?: "none" | "workflow" | "action" | "error";
    /** The reuse record a resumed train's state file holds. */
    stateReuse?: unknown;
    /** No --train: the script derives the label. */
    noTrain?: boolean;
    /** What yurtos-kernel's scripts/verify-full-tier.sh does for a reused
     * kernel: passes (the default), refuses, or cannot be fetched. */
    verifier?: "pass" | "refuse" | "missing";
    /** What the SDK drift check reads (clean by default). */
    sdk?: SdkSpec;
    /** Stop right after the SDK drift check and print what it found. */
    stopAfterSdkDrift?: boolean;
    /** What the .sha256 sidecars of the kernel wasm and the image hold
     * (defaults: kernelWasmSha256 and imageSha256 below), or missing: the
     * download fails. */
    sidecars?: { kernel?: string; image?: string; slim?: string };
    /** The image release has no slim image. */
    noSlim?: boolean;
  },
) {
  const sandbox = opts.sandbox ?? "main";
  const dir = await Deno.makeTempDir({ prefix: "release-image-ref-" });
  const root = join(dir, "project");
  await Deno.mkdir(join(root, "scripts/lib"), { recursive: true });
  await Deno.mkdir(join(root, "artifacts"), { recursive: true });
  await copyScriptLib(root);
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const pinsStep = "# [4] pins.json from the releases' own sidecars";
  await Deno.writeTextFile(
    join(root, "scripts/release-playground.sh"),
    opts.stopAtPins
      ? `${
        source.split(pinsStep)[0]
      }\nprintf 'PINS_CLI=%s@%s\\n' "$cli_repo" "$cli_release"\nprintf 'BROWSER_ONLY=%s SANDBOX=%s\\n' "$browser_only" "$sandbox_sha"\nprintf 'PINS_REUSE kernel=%s@%s host=%s@%s\\n' "$kernel_wasm_repo" "$kernel_wasm_release" "$host_repo" "$host_release"\nexit 0\n`
      : opts.stopAfterSdkDrift
      ? `${
        source.split('if [ "$pins_only" = 0 ]; then\nmkdir -p "$state_dir"')[0]
      }\nprintf 'AFTER_SDK_DRIFT found=%s\\n' "$sdk_drift_found"\nexit 0\n`
      : source,
  );
  const shas: Record<string, { main: string; pr: string }> = {};
  // The yurt-sandbox commit the pinned host's release notes name.
  let builtSandbox = "";
  for (const name of ["ports", "kernel", "sandbox"]) {
    const origin = join(dir, `${name}-origin`);
    await command("git", ["init", "-q", "-b", "main", origin]);
    const commit = (msg: string) =>
      git(
        origin,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "--allow-empty",
        "-qm",
        msg,
      );
    await commit(`${name} main`);
    if (name === "sandbox") {
      builtSandbox = await git(origin, "rev-parse", "HEAD");
      if (opts.sandboxChange) {
        const file = join(origin, opts.sandboxChange);
        await Deno.mkdir(dirname(file), { recursive: true });
        await Deno.writeTextFile(file, "changed\n");
        await git(origin, "add", "-A");
        await commit("sandbox change");
      }
    }
    const main = await git(origin, "rev-parse", "HEAD");
    await git(origin, "checkout", "-qb", "pr");
    await commit(`${name} pr`);
    const pr = await git(origin, "rev-parse", "HEAD");
    if (name === "kernel") {
      await git(
        origin,
        "tag",
        opts.kernelUntagged ? "kernel-v0.0.9" : "kernel-v0.0.1",
        opts.kernelUntagged ? pr : main,
      );
      await git(origin, "tag", "kernel-v0.0.2-pr", pr);
      if (opts.kernelOnly && !opts.kernelUntagged) {
        await git(origin, "tag", "kernel-v0.0.10", pr);
      }
    }
    await git(origin, "checkout", "-q", "main");
    await command("git", [
      "clone",
      "-q",
      "--branch",
      "main",
      origin,
      join(dir, name),
    ]);
    shas[name] = { main, pr };
  }
  // The desktop host a browser-only train carries through: yurt-sandbox's
  // main, as the train before it pinned it.
  await Deno.writeTextFile(
    join(root, "artifacts/pins.json"),
    JSON.stringify(
      opts.pins?.(shas) ?? {
        image: {
          releaseRepo: "YurtOS/yurt-ports",
          release: "playground-image-pinned",
        },
        desktopHost: {
          rev: shas.sandbox.main,
          releaseRepo: "YurtOS/yurt-sandbox",
          release: "desktop-host-pinned",
        },
        yurtCli: opts.yurtCli ?? pinnedCli,
      },
    ),
  );
  const train = `playground-${today}-aaaaaaa${
    opts.validate ? "-validate" : ""
  }`;
  const stateDir = join(dir, "state/yurt-playground/releases");
  await Deno.mkdir(stateDir, { recursive: true });
  const stateFile = join(stateDir, `${train}.json`);
  if (!opts.fresh) {
    await Deno.writeTextFile(
      stateFile,
      JSON.stringify({
        train,
        kernel_sha: shas.kernel[opts.kernel],
        ports_sha: shas.ports[opts.ports],
        sandbox_sha: shas.sandbox[sandbox],
        image_release: `playground-image-${train}`,
        image_repo: "YurtOS/yurt-ports",
        build_image: true,
        validate: opts.validate,
        ...(opts.stateBrowserOnly ? { browser_only: true } : {}),
        ...(opts.stateReuse ? { reuse: opts.stateReuse } : {}),
        steps: {
          kernel_wasm: { run_id: 1, conclusion: "success" },
          image: { jupyter_payload_release: "jupyter-payload-x" },
          ...(opts.nativeRef !== undefined
            ? { native: { ref: opts.nativeRef.replace("<train>", train) } }
            : {}),
        },
      }),
    );
  }
  const bin = join(dir, "bin");
  const refs = join(dir, "refs");
  await Deno.mkdir(bin);
  await Deno.mkdir(join(refs, "yurt-ports"), { recursive: true });
  await Deno.mkdir(join(refs, "yurt-sandbox"), { recursive: true });
  if (opts.staleSandboxBranch) {
    await Deno.mkdir(join(refs, "yurt-sandbox", "validate", train), {
      recursive: true,
    });
  }
  const log = join(dir, "gh.log");
  // A run refused before its first gh call leaves an empty log.
  await Deno.writeTextFile(log, "");
  const kernelRelease = opts.kernelRelease ?? "published";
  const kernelTag = opts.kernelUntagged || opts.kernelOnly
    ? "kernel-v0.0.10"
    : "kernel-v0.0.1";
  await Deno.writeTextFile(
    join(bin, "gh"),
    `#!/bin/bash
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  "auth status") exit 0;;
${sdkGhCases(opts.sdk)}
${
      (opts.releases ?? []).map((tag) =>
        `  "release view ${tag} --repo "*" --json isDraft,assets,createdAt") echo '${
          releaseJson(tag, opts.drafts ?? [], opts.missingAssets ?? [])
        }';;`
      ).join("\n")
    }
  "api -H Accept: application/vnd.github.raw+json repos/YurtOS/yurt-sandbox/contents/.github/workflows/release-native.yml?ref=main") echo "      uses: ./.github/actions/setup-rust";;
  "api repos/YurtOS/yurt-sandbox/commits?sha=main&path="*)
    case "$*:${opts.workflowChange ?? "none"}" in
      *:error) exit 1;;
      *path=.github/actions/*:action|*path=.github/workflows/*:workflow) echo 1;;
      *) echo 0;;
    esac;;
  "release view playground-image-"*" --repo "*" --json assets --jq .assets[].name")
    ${opts.noSlim ? ":" : "echo playground-slim.yurtimg"};;
  "release view ${opts.imageRelease ?? "-"} "*) exit 0;;
${
      (opts.releases ?? []).map((tag) => `  "release view ${tag} "*) exit 0;;`)
        .join("\n")
    }
  "release view desktop-host-playground-2026.01.01-bbbbbbb --repo YurtOS/yurt-sandbox --json body --jq .body")
    echo "yurt-desktop-host + yurt-runtime-wasmtime + yurt-aot-precompile ${
      opts.hostNotes ??
        `built from yurt-sandbox ${builtSandbox} at yurtos-kernel b, tested against k + playground-image-pinned, by run r.`
    }";;
  "release view"*) echo ${
      opts.cleanupLookup ?? "release not found"
    } >&2; exit 1;;
  "api repos/YurtOS/yurt-ports/commits/main --jq .sha") echo ${shas.ports.main};;
  "api repos/YurtOS/yurt-sandbox/commits/main --jq .sha") echo ${shas.sandbox.main};;
  "api repos/YurtOS/yurt-packages/releases --paginate"*) echo jupyter-payload-x;;
  "api repos/YurtOS/yurt-packages/commits/main --jq .sha") echo ${packagesSha};;
  "api -H Accept: application/vnd.github.raw repos/YurtOS/yurtos-kernel/contents/scripts/verify-full-tier.sh?ref="*)
    case ${opts.verifier ?? "pass"} in
      pass) echo 'echo "verified $1" >&2; exit 0';;
      refuse) echo 'echo "full CI tier not green for $1" >&2; exit 1';;
      *) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
    esac;;
  "api -X POST repos/YurtOS/yurtos-kernel/git/refs -f ref=refs/tags/${kernelTag} -f sha=${shas.kernel.main}") ;;
  "api -X POST repos/YurtOS/"*"/git/refs -f ref=refs/heads/"*)
    repo=\${4#repos/YurtOS/}; repo=\${repo%%/*}
    ref=\${6#ref=refs/heads/}; mkdir -p "${refs}/\$repo/\$ref";;
  "api -X DELETE repos/YurtOS/"*"/git/refs/heads/"*)
    repo=\${4#repos/YurtOS/}; repo=\${repo%%/*}
    rm -rf "${refs}/\$repo/\${4#repos/YurtOS/*/git/refs/heads/}";;
  "api repos/YurtOS/"*"/git/refs/heads/"*)
    repo=\${2#repos/YurtOS/}; repo=\${repo%%/*}
    [ -d "${refs}/\$repo/\${2#repos/YurtOS/*/git/refs/heads/}" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; };;
  "api repos/YurtOS/yurtos-kernel/git/ref/tags/"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
${
      opts.kernelOnly && !opts.kernelUntagged
        ? `  "api repos/YurtOS/yurtos-kernel/releases/tags/kernel-v0.0.1 --jq .tag_name") echo kernel-v0.0.1;;`
        : ""
    }
  "api repos/YurtOS/yurtos-kernel/releases/tags/${kernelTag} --jq .tag_name")
    n=$(($(cat "${dir}/release-looks" 2>/dev/null || echo 0) + 1))
    echo "$n" > "${dir}/release-looks"
    case ${kernelRelease}:$n in
      published:*|later:3|later:[4-9]|slow:3|slow:[4-9]|flaky:3|flaky:[4-9]) echo "a gh warning on stderr" >&2; echo ${kernelTag};;
      flaky:2) echo "gh: Server Error (HTTP 502)" >&2; exit 1;;
      error:*) echo "gh: Bad credentials (HTTP 401)" >&2; exit 1;;
      *) echo '{"message":"Not Found","status":"404"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
    esac;;
  "workflow run release-kernel.yml --repo YurtOS/yurtos-kernel --ref main -f publish=true -f tag=${kernelTag} -f sha=${shas.kernel.main} -f correlation_id=kernel-"*)
    # gh 2.108 prints the run's URL on stdout, which the caller must not take
    # for the tag.
    echo "https://github.com/YurtOS/yurtos-kernel/actions/runs/1"
    echo "\${15#correlation_id=}" > "${dir}/kernel-cid";;
  "run list --repo YurtOS/yurtos-kernel --workflow release-kernel.yml --event workflow_dispatch --limit 20 --json displayTitle,status,conclusion,url --jq "*)
    # The run named by the train's dispatch: the jq filter must ask for
    # the correlation id the dispatch sent.
    case "$*" in *"$(cat "${dir}/kernel-cid" 2>/dev/null || echo no-dispatch)"*) ;; *) exit 0;; esac
    case ${kernelRelease} in
      failed) echo "a gh warning on stderr" >&2; echo "completed failure ${kernelRun}";;
      norun|slow) ;;
      *) echo "in_progress - ${kernelRun}";;
    esac;;
  "release download "*" --pattern kernel-wasm.wasm.sha256 --dir "*|"release download "*" --pattern playground-image.yurtimg.sha256 --dir "*|"release download "*" --pattern playground-slim.yurtimg.sha256 --dir "*)
    case \$7 in
      kernel-wasm.wasm.sha256) sum='${
      opts.sidecars?.kernel ?? kernelWasmSha256
    }';;
      playground-slim.yurtimg.sha256) sum='${
      opts.sidecars?.slim ?? slimSha256
    }';;
      *) sum='${opts.sidecars?.image ?? imageSha256}';;
    esac
    [ "\$sum" != missing ] || { echo "release asset not found" >&2; exit 1; }
    printf '%s  %s\\n' "\$sum" "\${7%.sha256}" > "\$9/\$7";;
  "workflow run"*) ;;
  "run list"*) echo 456;;
  "run watch"*) ${opts.failKernelRun ? "exit 1" : "exit 0"};;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
  );
  await Deno.chmod(join(bin, "gh"), 0o755);
  const args = opts.fresh
    ? [
      "--kernel-sha",
      shas.kernel[opts.kernel],
      ...(opts.kernelOnly
        ? ["--kernel-only"]
        : ["--ports-sha", shas.ports[opts.ports]]),
      // A browser-only train builds nothing of yurt-sandbox's.
      ...(opts.browserOnly ? [] : ["--sandbox-sha", shas.sandbox[sandbox]]),
      ...(opts.noTrain ? [] : ["--train", train.replace(/-validate$/, "")]),
      ...(opts.imageRelease ? ["--image-release", opts.imageRelease] : []),
    ]
    : ["--resume", "--train", train.replace(/-validate$/, "")];
  if (opts.validate) args.push("--validate");
  if (opts.browserOnly) args.push("--browser-only");
  args.push(...(opts.extraArgs ?? []));
  const result = await command(
    "bash",
    [join(root, "scripts/release-playground.sh"), ...args],
    {
      env: {
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        XDG_STATE_HOME: join(dir, "state"),
        YURT_KERNEL_ROOT: join(dir, "kernel"),
        YURT_PORTS_ROOT: join(dir, "ports"),
        YURT_SANDBOX_ROOT: join(dir, opts.sandboxRoot ?? "sandbox"),
        ...(opts.kernelReleaseTimeout !== undefined
          ? { YURT_KERNEL_RELEASE_TIMEOUT_SECS: opts.kernelReleaseTimeout }
          : {}),
      },
    },
  );
  const calls = (await Deno.readTextFile(log)).split("\n").filter((l) => l);
  // Branches left behind, under refs/<repo>/validate/.
  let leftBranches = 0;
  for (const repo of ["yurt-ports", "yurt-sandbox"]) {
    try {
      leftBranches +=
        [...Deno.readDirSync(join(refs, repo, "validate"))].length;
    } catch { /* none was ever made */ }
  }
  return {
    train,
    code: result.code,
    output: new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr),
    shas,
    dispatches: calls.filter((c) => c.startsWith("workflow run")),
    calls,
    leftBranches,
    stateLeft: await Deno.stat(stateFile).then(() => true, () => false),
    state: await Deno.readTextFile(stateFile).then(
      (t) => JSON.parse(t),
      () => undefined,
    ),
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}

Deno.test("a rehearsal of a ports commit off main builds the image from a validate branch and publishes nothing", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "pr",
    kernel: "main",
  });
  try {
    assertEquals(f.code, 0, f.output);
    const [image, native] = f.dispatches;
    assertStringIncludes(image, "release-playground-image.yml");
    assertStringIncludes(image, `--ref validate/${f.train}`);
    assertStringIncludes(image, "-f publish=false");
    // The host and CLI are tested against the image the page pins today.
    assertStringIncludes(native, "release-native.yml");
    assertStringIncludes(native, "--ref main");
    assertStringIncludes(native, "-f image_release=playground-image-pinned");
    assertEquals(f.dispatches.length, 2, f.calls.join("\n"));
    // The branch was made at yurt-ports main's head and is gone at the end.
    assertStringIncludes(
      f.calls.join("\n"),
      `-f ref=refs/heads/validate/${f.train}`,
    );
    assertStringIncludes(
      f.calls.join("\n"),
      `api -X DELETE repos/YurtOS/yurt-ports/git/refs/heads/validate/${f.train}`,
    );
    assertEquals(f.leftBranches, 0, "the validate branch was not deleted");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a rehearsal whose leftovers cannot be looked up stops and keeps its state", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "pr",
    kernel: "main",
    cleanupLookup: "HTTP 502: Bad Gateway",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "could not look up");
    assertStringIncludes(f.output, "HTTP 502: Bad Gateway");
    assertEquals(f.stateLeft, true, "the state file is gone");
  } finally {
    await f.cleanup();
  }
});

for (const ports of ["main", "pr"] as const) {
  Deno.test(`the host and CLI dispatch carries the sha256 sidecars of the kernel wasm and the image it tests against (ports ${ports})`, async () => {
    const f = await imageStepFixture({ validate: 1, ports, kernel: "main" });
    try {
      assertEquals(f.code, 0, f.output);
      const native = f.dispatches.find((d) => d.includes("release-native.yml"));
      assertStringIncludes(
        native ?? "",
        `-f kernel_wasm_sha256=${kernelWasmSha256}`,
      );
      assertStringIncludes(native ?? "", `-f image_sha256=${imageSha256}`);
      assertStringIncludes(native ?? "", `-f image_slim_sha256=${slimSha256}`);
      // An image built off main publishes nothing: the sidecar read is the
      // pinned image's, the one the host and CLI are tested against.
      const image = ports === "main"
        ? `playground-image-${f.train}`
        : "playground-image-pinned";
      assertStringIncludes(native ?? "", `-f image_release=${image}`);
      const calls = f.calls.join("\n");
      assertStringIncludes(
        calls,
        `release download ${image} --repo YurtOS/yurt-ports --pattern playground-image.yurtimg.sha256`,
      );
      assertStringIncludes(
        calls,
        `release download kernel-wasm-${f.train} --repo YurtOS/yurt-sandbox --pattern kernel-wasm.wasm.sha256`,
      );
    } finally {
      await f.cleanup();
    }
  });
}

Deno.test("an image release without a slim image gives the host and CLI dispatch no slim sha256", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    noSlim: true,
  });
  try {
    assertEquals(f.code, 0, f.output);
    const native = f.dispatches.find((d) => d.includes("release-native.yml"));
    assertStringIncludes(native ?? "", "-f image_slim_sha256= ");
  } finally {
    await f.cleanup();
  }
});

for (const asset of ["kernel", "image", "slim"] as const) {
  for (const sum of ["missing", "C".repeat(64), "c".repeat(63)]) {
    Deno.test(`a ${sum === "missing" ? "missing" : "malformed"} ${asset} sha256 sidecar (${sum.slice(0, 8)}) stops the train before the host and CLI dispatch`, async () => {
      const f = await imageStepFixture({
        validate: 1,
        ports: "main",
        kernel: "main",
        sidecars: { [asset]: sum },
      });
      try {
        assertNotEquals(f.code, 0, f.output);
        assertStringIncludes(
          f.output,
          asset === "kernel"
            ? "kernel-wasm.wasm.sha256"
            : asset === "slim"
            ? "playground-slim.yurtimg.sha256"
            : "playground-image.yurtimg.sha256",
        );
        assertEquals(
          f.dispatches.filter((d) => d.includes("release-native.yml")),
          [],
        );
      } finally {
        await f.cleanup();
      }
    });
  }
}

Deno.test("a rehearsal of a kernel commit off main builds the image from a validate branch too", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "pr",
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.dispatches[0], `--ref validate/${f.train}`);
    assertStringIncludes(f.dispatches[0], "-f publish=false");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a rehearsal of both mains builds the image from main and publishes its prereleases", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
  });
  try {
    assertEquals(f.code, 0, f.output);
    const [image, native] = f.dispatches;
    assertStringIncludes(image, "--ref main");
    assertStringIncludes(image, "-f publish=true");
    assertStringIncludes(
      native,
      `-f image_release=playground-image-${f.train}`,
    );
    assertEquals(
      f.calls.some((c) => c.includes("git/refs")),
      false,
      f.calls.join("\n"),
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a real train with a ports commit off main stops before any dispatch", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "pr",
    kernel: "main",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "rehearse it with --validate");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new real train with a kernel commit off main stops before its first dispatch and leaves no state", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "pr",
    fresh: true,
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "rehearse it with --validate");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
    assertEquals(f.stateLeft, false, "a refused train left its state file");
  } finally {
    await f.cleanup();
  }
});

// A kernel-only train: kernel fixes on a released kernel, off main; the image
// stays, and the host and CLI are the pinned train's, repacked.
const kernelOnlyPins = (desktopHost: Json = {}) =>
(
  shas: Record<string, { main: string; pr: string }>,
) => ({
  image: {
    rev: shas.ports.main,
    releaseRepo: "YurtOS/yurt-ports",
    release: "playground-image-pinned",
  },
  kernelWasm: { rev: shas.kernel.main },
  desktopHost: {
    rev: shas.sandbox.main,
    kernelRev: shas.kernel.main,
    train: "playground-2026.01.01-bbbbbbb",
    releaseRepo: "YurtOS/yurt-sandbox",
    release: "desktop-host-pinned",
    ...desktopHost,
  },
  yurtCli: pinnedCli,
});
const kernelOnlyTrain = (
  over: Partial<Parameters<typeof imageStepFixture>[0]> = {},
) =>
  imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "pr",
    fresh: true,
    kernelOnly: true,
    stopAtPins: true,
    pins: kernelOnlyPins(),
    ...over,
  });

Deno.test("a kernel-only train releases kernel fixes off main, keeps the image and repacks the pinned host and CLI", async () => {
  const f = await kernelOnlyTrain();
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(
      f.dispatches.map((d) => d.split(" ")[2]),
      ["release-kernel-wasm.yml", "release-native.yml"],
      f.output,
    );
    assertStringIncludes(f.dispatches[0], "kernel_release=kernel-v0.0.10");
    for (
      const input of [
        "--ref main",
        `kernel_sha=${f.shas.kernel.pr}`,
        "image_release=playground-image-pinned",
        "reuse_train=playground-2026.01.01-bbbbbbb",
        "publish=true",
      ]
    ) assertStringIncludes(f.dispatches[1], input);
    assertEquals(f.state.reuse_train, "playground-2026.01.01-bbbbbbb");
    assertEquals(f.state.ports_sha, f.shas.ports.main);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a kernel-only train repacks the train that built the binaries, not one that repacked them", async () => {
  const f = await kernelOnlyTrain({
    pins: kernelOnlyPins({
      train: "playground-2026.01.02-ccccccc",
      binariesTrain: "playground-2026.01.01-bbbbbbb",
    }),
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(
      f.dispatches[1],
      "reuse_train=playground-2026.01.01-bbbbbbb",
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a kernel-only train stops on kernel fixes that no release is under", async () => {
  const f = await kernelOnlyTrain({ kernelUntagged: true });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "which no kernel-v* release is of");
    assertEquals(f.dispatches, []);
    assertEquals(f.stateLeft, false, "a refused train left its state file");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a kernel-only train stops on a commit that is not fixes on the pinned kernel", async () => {
  // main's own head has main's other changes, if any, and none of the fixes'
  // branch: here the pinned kernel is the branch, which main is not on.
  const f = await kernelOnlyTrain({
    kernel: "main",
    pins: (shas) => {
      const pins = kernelOnlyPins({ kernelRev: shas.kernel.pr })(shas);
      return { ...pins, kernelWasm: { rev: shas.kernel.pr } };
    },
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "is not only fixes on top of the pinned");
    assertEquals(f.dispatches, []);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a kernel-only train stops when the pinned host is of another kernel than the page", async () => {
  const f = await kernelOnlyTrain({
    pins: kernelOnlyPins({ kernelRev: "d".repeat(40) }),
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "cut a full train");
    assertEquals(f.dispatches, []);
  } finally {
    await f.cleanup();
  }
});

// The paths yurt-sandbox's scripts/repack-desktop-host.sh compares.
for (
  const sandboxChange of [
    "src/main.rs",
    "vendor/crate/lib.rs",
    ".cargo/config.toml",
    "Cargo.toml",
    "Cargo.lock",
    "rust-toolchain.toml",
    "scripts/build-desktop-host.sh",
    "scripts/precompile-release-aot.sh",
  ]
) {
  Deno.test(`a kernel-only train stops before its first dispatch when yurt-sandbox's ${sandboxChange} changed since the binaries were built`, async () => {
    const f = await kernelOnlyTrain({ sandboxChange });
    try {
      assertEquals(f.code, 1, f.output);
      assertStringIncludes(f.output, "yurt-sandbox's sources changed since");
      assertStringIncludes(f.output, sandboxChange);
      assertEquals(f.dispatches, []);
      assertEquals(f.stateLeft, false, "a refused train left its state file");
    } finally {
      await f.cleanup();
    }
  });
}

Deno.test("a kernel-only train goes on when yurt-sandbox changed only what the binaries are not built from", async () => {
  const f = await kernelOnlyTrain({ sandboxChange: "scripts/other.sh" });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(f.dispatches.length, 2, f.output);
  } finally {
    await f.cleanup();
  }
});

for (
  const [name, sha, says] of [
    ["name no full yurt-sandbox commit", "a", "name no yurt-sandbox commit"],
    [
      "name a commit that is not on yurt-sandbox main",
      "a".repeat(40),
      "is not in yurt-sandbox main's history",
    ],
  ]
) {
  Deno.test(`a kernel-only train stops when the notes of the binaries ${name}`, async () => {
    const f = await kernelOnlyTrain({
      hostNotes:
        `built from yurt-sandbox ${sha} at yurtos-kernel b, tested against k + playground-image-pinned, by run r.`,
    });
    try {
      assertEquals(f.code, 1, f.output);
      assertStringIncludes(f.output, says);
      assertEquals(f.dispatches, []);
    } finally {
      await f.cleanup();
    }
  });
}

for (
  const [name, hostNotes, says] of [
    [
      "a train that only repacked",
      "of desktop-host-playground-x, repacked for yurtos-kernel b (only the kernel changed), tested against k + playground-image-pinned, by run r.",
      "is itself a repack",
    ],
    [
      "a CLI of another image than the page's",
      "built from yurt-sandbox a at yurtos-kernel b, tested against k + playground-image-older, by run r.",
      "for the pinned image",
    ],
  ]
) {
  Deno.test(`a kernel-only train stops on ${name}`, async () => {
    const f = await kernelOnlyTrain({ hostNotes });
    try {
      assertEquals(f.code, 1, f.output);
      assertStringIncludes(f.output, says);
      assertEquals(f.dispatches, []);
    } finally {
      await f.cleanup();
    }
  });
}

Deno.test("a rehearsal of a kernel-only train takes no other commit either", async () => {
  const f = await kernelOnlyTrain({
    validate: 1,
    kernel: "main",
    pins: (shas) => ({
      ...kernelOnlyPins({ kernelRev: shas.kernel.pr })(shas),
      kernelWasm: { rev: shas.kernel.pr },
    }),
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "which is all that --kernel-only takes");
    assertEquals(f.dispatches, []);
  } finally {
    await f.cleanup();
  }
});

Deno.test("--kernel-only refuses what it would not use", async () => {
  for (
    const extraArgs of [
      ["--browser-only"],
      ["--rebuild-native"],
      ["--image-release", "x"],
      ["--kernel-wasm-release", "x"],
      ["--ports-sha", "a".repeat(40)],
    ]
  ) {
    const f = await kernelOnlyTrain({ extraArgs });
    try {
      assertEquals(f.code, 1, f.output);
      assertStringIncludes(f.output, "--kernel-only keeps the pinned image");
      assertEquals(f.dispatches, []);
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("a rehearsal of a sandbox commit off main builds the host and CLI from a validate branch and publishes nothing", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    sandbox: "pr",
  });
  try {
    assertEquals(f.code, 0, f.output);
    const [image, native] = f.dispatches;
    assertStringIncludes(image, "--ref main");
    assertStringIncludes(native, "release-native.yml");
    assertStringIncludes(native, `--ref validate/${f.train}`);
    assertStringIncludes(native, "-f publish=false");
    assertStringIncludes(native, `-f sandbox_sha=${f.shas.sandbox.pr}`);
    assertEquals(f.dispatches.length, 2, f.calls.join("\n"));
    const calls = f.calls.join("\n");
    // Made in yurt-sandbox at its main's head, gone at the end; yurt-ports
    // gets no branch.
    assertStringIncludes(
      calls,
      `api -X POST repos/YurtOS/yurt-sandbox/git/refs -f ref=refs/heads/validate/${f.train} -f sha=${f.shas.sandbox.main}`,
    );
    assertStringIncludes(
      calls,
      `api -X DELETE repos/YurtOS/yurt-sandbox/git/refs/heads/validate/${f.train}`,
    );
    assertEquals(calls.includes("POST repos/YurtOS/yurt-ports"), false, calls);
    assertEquals(f.leftBranches, 0, "the validate branch was not deleted");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a rehearsal of a kernel commit off main builds the host and CLI from a validate branch as well as the image", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "pr",
  });
  try {
    assertEquals(f.code, 0, f.output);
    const [image, native] = f.dispatches;
    assertStringIncludes(image, `--ref validate/${f.train}`);
    assertStringIncludes(native, `--ref validate/${f.train}`);
    assertStringIncludes(native, "-f publish=false");
    assertEquals(f.leftBranches, 0, "a validate branch was not deleted");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new rehearsal of a sandbox commit off main records the validate branch and dispatches every step", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    sandbox: "pr",
    fresh: true,
  });
  try {
    assertEquals(f.code, 0, f.output);
    const [kernel, image, native] = f.dispatches;
    assertStringIncludes(kernel, "release-kernel-wasm.yml");
    assertStringIncludes(kernel, "--ref main");
    assertStringIncludes(image, "--ref main");
    assertStringIncludes(native, `--ref validate/${f.train}`);
    assertStringIncludes(native, "-f publish=false");
    assertEquals(f.leftBranches, 0, "the validate branch was not deleted");
    assertEquals(f.stateLeft, false, "a finished rehearsal left its state");
  } finally {
    await f.cleanup();
  }
});

/** The train's release-kernel.yml dispatches: the first one's inputs. */
const kernelReleaseDispatches = (f: { dispatches: string[] }) =>
  f.dispatches.filter((d) => d.startsWith("workflow run release-kernel.yml "));

Deno.test("a new train reuses the kernel-v* release that names its kernel and dispatches no release", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(kernelReleaseDispatches(f), [], f.calls.join("\n"));
    assertStringIncludes(f.dispatches[0], "release-kernel-wasm.yml");
    assertStringIncludes(f.dispatches[0], "-f kernel_release=kernel-v0.0.1");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new train cuts the kernel-v* release itself, then waits for it before dispatching [1]", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    kernelRelease: "later",
  });
  try {
    assertEquals(f.code, 0, f.output);
    const [release, ...more] = kernelReleaseDispatches(f);
    assertEquals(more, [], f.calls.join("\n"));
    // The existing tag at the commit, published from main at that commit,
    // with a correlation id the wait then looks the run up by.
    assertStringIncludes(
      release,
      `--ref main -f publish=true -f tag=kernel-v0.0.1 -f sha=${f.shas.kernel.main} -f correlation_id=kernel-`,
    );
    const looks = f.calls.filter((c) =>
      c.startsWith(
        "api repos/YurtOS/yurtos-kernel/releases/tags/kernel-v0.0.1 ",
      )
    );
    assertEquals(looks.length, 3, f.calls.join("\n"));
    // The tag alone reaches [1], not the dispatch's own output.
    const wasmDispatch = f.calls.find((c) =>
      c.includes("workflow run release-kernel-wasm.yml")
    );
    assertStringIncludes(
      wasmDispatch ?? "",
      "-f kernel_release=kernel-v0.0.1 ",
    );
    // Every look comes before [1]'s dispatch.
    const wasm = f.calls.findIndex((c) =>
      c.startsWith("workflow run release-kernel-wasm.yml")
    );
    assertEquals(
      f.calls.lastIndexOf(looks[2]) < wasm,
      true,
      f.calls.join("\n"),
    );
    assertStringIncludes(f.dispatches[1], "-f kernel_release=kernel-v0.0.1");
    // One line for the run's state, not one per look.
    assertEquals(f.output.split("waiting for yurtos-kernel").length - 1, 1);
    assertStringIncludes(
      f.output,
      `release-kernel.yml: in_progress - ${kernelRun}`,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new train names the next kernel-v* release when no tag names its kernel", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    kernelRelease: "later",
    kernelUntagged: true,
  });
  try {
    assertEquals(f.code, 0, f.output);
    // kernel-v0.0.9 is the newest release tag (kernel-v0.0.2-pr is not one).
    assertStringIncludes(
      kernelReleaseDispatches(f)[0] ?? "",
      `-f tag=kernel-v0.0.10 -f sha=${f.shas.kernel.main}`,
    );
    assertStringIncludes(f.dispatches[1], "-f kernel_release=kernel-v0.0.10");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new train gives its kernel-v* release's run time to appear", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    kernelRelease: "slow",
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "release-kernel.yml: no run yet");
    assertEquals(kernelReleaseDispatches(f).length, 1, f.calls.join("\n"));
    assertStringIncludes(f.dispatches[1], "release-kernel-wasm.yml");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new train looks again after a server error on its kernel-v* release", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    kernelRelease: "flaky",
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "release: gh: Server Error (HTTP 502)");
    assertStringIncludes(f.dispatches[1], "release-kernel-wasm.yml");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new train stops when the kernel-v* release cannot be looked up, and dispatches nothing", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    kernelRelease: "error",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(
      f.output,
      "could not look up yurtos-kernel's kernel-v0.0.1 release (gh: Bad credentials (HTTP 401))",
    );
    assertStringIncludes(f.output, "--resume --train");
    assertEquals(f.dispatches, [], f.calls.join("\n"));
  } finally {
    await f.cleanup();
  }
});

// [kernelRelease, how the test names it, YURT_KERNEL_RELEASE_TIMEOUT_SECS,
// what the stop says].
for (
  const [kernelRelease, why, timeout, says] of [
    ["pending", "is still unpublished at the timeout", "0", [
      "not published after 0s",
      "release: gh: Not Found (HTTP 404)",
      `release-kernel.yml: in_progress - ${kernelRun}`,
      "--resume --train",
    ]],
    ["norun", "has no run at the timeout", "0", [
      "release-kernel.yml: no run yet",
      "--resume --train",
    ]],
    ["failed", "has a failed run", "0", [
      `ended failure (${kernelRun})`,
      "(it dispatches again)",
      "--resume --train",
    ]],
    ["pending", "wait is given a bad timeout", "30m", [
      "YURT_KERNEL_RELEASE_TIMEOUT_SECS must be a whole number",
      "--resume --train",
    ]],
  ] as [KernelRelease, string, string | undefined, string[]][]
) {
  Deno.test(`a new train stops before [1] when its kernel-v* release ${why}`, async () => {
    const f = await imageStepFixture({
      validate: 0,
      ports: "main",
      kernel: "main",
      fresh: true,
      kernelRelease,
      kernelReleaseTimeout: timeout,
    });
    try {
      assertEquals(f.code, 1, f.output);
      for (const text of says) assertStringIncludes(f.output, text);
      // Only the kernel release was dispatched: [1] was not.
      assertEquals(
        f.dispatches.length,
        kernelReleaseDispatches(f).length,
        f.calls.join("\n"),
      );
    } finally {
      await f.cleanup();
    }
  });
}

Deno.test("a new rehearsal stops while yurt-sandbox still has its validate branch", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    sandbox: "pr",
    fresh: true,
    staleSandboxBranch: true,
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "from an unfinished rehearsal");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
    assertEquals(f.stateLeft, false, "a refused train left its state file");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new real train with a sandbox commit off main stops before its first dispatch and leaves no state", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    sandbox: "pr",
    fresh: true,
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "host and CLI build only from both mains");
    assertStringIncludes(f.output, "rehearse it with --validate");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
    assertEquals(f.stateLeft, false, "a refused train left its state file");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new real train with a hand-cut image and a kernel commit off main stops before the kernel step", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "pr",
    fresh: true,
    imageRelease: "playground-image-handcut",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "host and CLI build only from both mains");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
    assertEquals(f.stateLeft, false, "a refused train left its state file");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a resumed real train from before the record, with a sandbox commit off main, stops before any dispatch", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    sandbox: "pr",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "host and CLI build only from both mains");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
  } finally {
    await f.cleanup();
  }
});

Deno.test("a resumed rehearsal keeps its recorded validate branch for the host and CLI, unpublished", async () => {
  // The sandbox commit is on main now; the record, not a new decision, says
  // where [3] builds.
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    sandbox: "main",
    nativeRef: "validate/<train>",
  });
  try {
    assertEquals(f.code, 0, f.output);
    const native = f.dispatches.find((d) => d.includes("release-native.yml"));
    assertStringIncludes(native ?? "", `--ref validate/${f.train}`);
    assertStringIncludes(native ?? "", "-f publish=false");
    assertEquals(
      f.output.includes("native  built from"),
      false,
      "the resumed train decided again",
    );
    assertEquals(f.leftBranches, 0, "the validate branch was not deleted");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a resumed real train keeps its recorded main for the host and CLI", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    sandbox: "pr",
    nativeRef: "main",
  });
  try {
    // The record wins over the sandbox commit (off main here only to show
    // no decision ran); the train stops later, at the pins.
    const native = f.dispatches.find((d) => d.includes("release-native.yml"));
    assertStringIncludes(native ?? "", "--ref main");
    assertStringIncludes(native ?? "", "-f publish=true");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a train stops when it cannot check a commit against main", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    sandboxRoot: "missing-sandbox-checkout",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "no checkout at");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
    assertEquals(f.stateLeft, false, "a refused train left its state file");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a new train records where the host and CLI build before its first step", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    sandbox: "pr",
    fresh: true,
    failKernelRun: true,
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertEquals(f.dispatches.length, 1, f.calls.join("\n"));
    assertEquals(f.state?.steps?.native?.ref, `validate/${f.train}`);
  } finally {
    await f.cleanup();
  }
});

// #236: the image workflow refuses a yurt_cli_release without the sha256 of
// the amd64 .deb its smoke installs (yurt_cli_sha256).
const cliInputs = [
  "-f yurt_cli_release=yurt-cli-pinned",
  "-f yurt_cli_repo=YurtOS/yurt-sandbox",
  `-f yurt_cli_sha256=${pinnedCliDebSha256}`,
];

Deno.test("a new train's image dispatch passes the pinned CLI .deb's sha256", async () => {
  // A rehearsal of both mains: [2] dispatches on main.
  for (const ports of ["main", "pr"] as const) {
    const f = await imageStepFixture({
      validate: 1,
      ports,
      kernel: "main",
      fresh: true,
    });
    try {
      assertEquals(f.code, 0, f.output);
      const image = f.dispatches.find((d) =>
        d.includes("release-playground-image.yml")
      );
      assertEquals(image !== undefined, true, f.calls.join("\n"));
      // A ports commit off main dispatches from validate/<train>, which
      // takes the same inputs.
      assertStringIncludes(
        image!,
        ports === "main" ? "--ref main" : `--ref validate/${f.train}`,
      );
      for (const input of cliInputs) assertStringIncludes(image!, input);
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("a resumed train from before #236 passes the pinned CLI .deb's sha256", async () => {
  // The fixture's state file has the shape a train started before this
  // change wrote: [1] done, [2] not dispatched, no CLI recorded.
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
  });
  try {
    assertEquals(f.state.steps.image.yurt_cli_sha256, undefined);
    const image = f.dispatches.find((d) =>
      d.includes("release-playground-image.yml")
    );
    assertEquals(image !== undefined, true, f.output + f.calls.join("\n"));
    for (const input of cliInputs) assertStringIncludes(image!, input);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a train stops before any dispatch when pins.json has no valid sha256 for the CLI's amd64 .deb", async () => {
  const linux = "x86_64-unknown-linux-gnu";
  const cases: [string, unknown, string][] = [
    [
      "no digest",
      { ...pinnedCli, sha256: { ...pinnedCli.sha256, [linux]: undefined } },
      "has no sha256",
    ],
    ["no yurtCli", {}, "names no yurtCli.release"],
    ["a yurtCli that is not an object", "x", "names no yurtCli.release"],
    [
      "a sha256 that is not a map",
      { ...pinnedCli, sha256: "f".repeat(64) },
      "has no sha256",
    ],
    [
      "no sha256 map",
      { ...pinnedCli, sha256: undefined },
      "has no sha256",
    ],
    [
      "a short digest",
      {
        ...pinnedCli,
        sha256: { ...pinnedCli.sha256, [linux]: "f".repeat(63) },
      },
      "has no sha256",
    ],
    [
      "an uppercase digest",
      {
        ...pinnedCli,
        sha256: { ...pinnedCli.sha256, [linux]: "F".repeat(64) },
      },
      "has no sha256",
    ],
    [
      "a tarball for the linux asset",
      {
        ...pinnedCli,
        assets: { ...pinnedCli.assets, [linux]: "yurt-x86_64-linux.tar.gz" },
      },
      "not the amd64 .deb",
    ],
  ];
  for (const [what, yurtCli, error] of cases) {
    for (const fresh of [true, false]) {
      const f = await imageStepFixture({
        validate: 1,
        ports: "main",
        kernel: "main",
        fresh,
        yurtCli,
      });
      try {
        assertEquals(f.code, 1, `${what}, fresh=${fresh}: ${f.output}`);
        assertStringIncludes(f.output, error);
        // Fresh: not even [1]; resumed ([1] done): not [2].
        assertEquals(f.dispatches, [], `${what}, fresh=${fresh}`);
        // A new train that stops leaves no state, so a rerun starts it.
        if (fresh) assertEquals(f.stateLeft, false, what);
      } finally {
        await f.cleanup();
      }
    }
  }
});

Deno.test("a real train pins its own CLI in [4], not the one [2]'s smoke installs", async () => {
  // #237 round 1: reading the smoke CLI into cli_release made [4] pin the
  // CLI pins.json already had instead of the train's yurt-cli-<train>.
  for (const fresh of [true, false]) {
    const f = await imageStepFixture({
      validate: 0,
      ports: "main",
      kernel: "main",
      fresh,
      stopAtPins: true,
    });
    try {
      assertEquals(f.code, 0, f.output);
      const image = f.dispatches.find((d) =>
        d.includes("release-playground-image.yml")
      );
      for (const input of cliInputs) assertStringIncludes(image!, input);
      assertStringIncludes(
        f.output,
        `PINS_CLI=YurtOS/yurt-sandbox@yurt-cli-${f.train}`,
      );
    } finally {
      await f.cleanup();
    }
  }
});

// --browser-only: a train for the page alone. [1] and [2] as ever, no
// [3] (the host and CLI) and no [5] (the installers); [4] carries the
// desktop pins through, with the kernel rev and train they were built for.

Deno.test("a browser-only train dispatches the kernel wasm and the image, never the host and CLI", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    browserOnly: true,
    stopAtPins: true,
    // It needs no yurt-sandbox checkout: it builds nothing there.
    sandboxRoot: "missing-sandbox-checkout",
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(f.dispatches.length, 2, f.calls.join("\n"));
    assertStringIncludes(f.dispatches[0], "release-kernel-wasm.yml");
    assertStringIncludes(f.dispatches[1], "release-playground-image.yml");
    assertEquals(
      f.dispatches.some((d) => d.includes("release-native.yml")),
      false,
      f.calls.join("\n"),
    );
    // The mode is the train's, for --resume; the sandbox rev it records
    // is the carried desktop host's.
    assertEquals(f.state?.browser_only, true);
    assertEquals(f.state?.sandbox_sha, f.shas.sandbox.main);
    assertEquals(f.state?.steps?.native, undefined);
    assertStringIncludes(
      f.output,
      `BROWSER_ONLY=1 SANDBOX=${f.shas.sandbox.main}`,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a resumed browser-only train stays browser-only without the flag", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    stateBrowserOnly: true,
    stopAtPins: true,
    sandboxRoot: "missing-sandbox-checkout",
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(f.dispatches.length, 1, f.calls.join("\n"));
    assertStringIncludes(f.dispatches[0], "release-playground-image.yml");
    assertStringIncludes(f.output, "BROWSER_ONLY=1");
  } finally {
    await f.cleanup();
  }
});

Deno.test("--resume --browser-only refuses a full train", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    browserOnly: true,
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "is not a browser-only train");
    assertEquals(f.dispatches, [], f.calls.join("\n"));
  } finally {
    await f.cleanup();
  }
});

Deno.test("a browser-only rehearsal skips the host and CLI and leaves nothing behind", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    browserOnly: true,
    sandboxRoot: "missing-sandbox-checkout",
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(f.dispatches.length, 2, f.calls.join("\n"));
    assertStringIncludes(f.dispatches[0], "release-kernel-wasm.yml");
    assertStringIncludes(f.dispatches[1], "release-playground-image.yml");
    // Neither looked for nor deleted: it publishes no host or CLI.
    const calls = f.calls.join("\n");
    assertEquals(calls.includes("desktop-host-"), false, calls);
    assertEquals(calls.includes("yurt-cli-playground"), false, calls);
    assertEquals(f.stateLeft, false, "a finished rehearsal left its state");
    assertEquals(f.leftBranches, 0, "a validate branch was left");
  } finally {
    await f.cleanup();
  }
});

Deno.test("--browser-only refuses the host and CLI inputs it would not use", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-browser-only-" });
  try {
    const root = join(dir, "project");
    await copyScriptLib(root);
    await Deno.copyFile(
      join(repoRoot, "scripts/release-playground.sh"),
      join(root, "scripts/release-playground.sh"),
    );
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, "gh"),
      '#!/bin/sh\n[ "$1 $2" = \'auth status\' ] && exit 0\necho "unexpected gh call: $*" >&2; exit 1\n',
    );
    await Deno.chmod(join(bin, "gh"), 0o755);
    for (
      const given of [
        ["--sandbox-sha", "a".repeat(40)],
        ["--desktop-host-release", "desktop-host-x"],
        ["--yurt-cli-release", "yurt-cli-x"],
      ]
    ) {
      const result = await command("bash", [
        join(root, "scripts/release-playground.sh"),
        "--browser-only",
        ...given,
      ], { env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` } });
      const output = new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr);
      assertEquals(result.code, 1, `${given[0]}: ${output}`);
      assertStringIncludes(output, `--browser-only takes no ${given[0]}`);
      assertEquals(output.includes("unexpected gh call"), false, output);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Parsed pins, read field by field. */
// deno-lint-ignore no-explicit-any
type Json = any;

/** release-playground.sh's desktop part of the pins ([4]): the host and CLI
 * a full train pins from its own releases, or a browser-only train carries
 * through from `pins`. Prints the computed JSON. */
async function desktopPins(
  browserOnly: 0 | 1,
  pins: Json,
  {
    pinsOnly = 0,
    train = "playground-new",
    hostRelease = "desktop-host-new",
    kernelWasmRelease = "kernel-wasm-new",
    kernelSha = "k-new",
    // A browser-only train's is the carried host's, recorded at its start.
    sandboxSha = browserOnly ? pins.desktopHost?.rev ?? "s-new" : "s-new",
    testedImage = "",
    reuseTrain = "",
    cliAssets = [
      "yurt-aarch64-apple-darwin.tar.gz",
      "yurt_1_amd64.deb",
      "yurt_1_arm64.deb",
    ],
  }: {
    cliAssets?: string[];
    pinsOnly?: 0 | 1;
    train?: string;
    hostRelease?: string;
    kernelWasmRelease?: string;
    kernelSha?: string;
    sandboxSha?: string;
    testedImage?: string;
    reuseTrain?: string;
  } = {},
): Promise<{ code: number; output: string; desktop?: Json }> {
  const dir = await Deno.makeTempDir({ prefix: "release-desktop-pins-" });
  try {
    const root = join(dir, "project");
    await Deno.mkdir(join(root, "artifacts"), { recursive: true });
    await Deno.writeTextFile(
      join(root, "artifacts/pins.json"),
      JSON.stringify(pins),
    );
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    const start = "# The desktop part of the pins";
    const end = "# The sealed sandbox snapshot (scripts/release-snapshot.ts)";
    assertEquals(
      source.includes(start),
      true,
      "release-playground.sh computes the desktop part of the pins",
    );
    const block = start + source.split(start)[1].split(end)[0];
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    // The CLI release's assets, as \`gh release view --jq\` lists them.
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  'release view') printf '%s\\n' ${cliAssets.join(" ")};;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
    );
    await Deno.chmod(join(bin, "gh"), 0o755);
    const scriptPath = join(dir, "block.sh");
    await Deno.writeTextFile(
      scriptPath,
      `set -euo pipefail
say() { printf '==> %s\\n' "$*" >&2; }
die() { echo "release-playground: $*" >&2; exit 1; }
sidecar_sha() { echo "sha-$3"; }
${source.split("\n").find((l) => l.startsWith("release_tag() {"))}
root=${JSON.stringify(root)}
reuse_train=${reuseTrain}
browser_only=${browserOnly} pins_only=${pinsOnly} tested_image=${
        JSON.stringify(testedImage)
      }
packages_repo=YurtOS/yurt-packages
train=${train} kernel_sha=${kernelSha} sandbox_sha=${sandboxSha}
kernel_wasm_release=${kernelWasmRelease}
host_release=${hostRelease} host_repo=YurtOS/yurt-sandbox
cli_release=yurt-cli-new cli_repo=YurtOS/yurt-sandbox
${block}
printf 'DESKTOP=%s\\n' "$desktop_json"
`,
    );
    const result = await command("bash", [scriptPath], {
      env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` },
    });
    const output = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    const line = output.split("\n").find((l) => l.startsWith("DESKTOP="));
    return {
      code: result.code,
      output,
      desktop: line ? JSON.parse(line.slice("DESKTOP=".length)) : undefined,
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const oldDesktopHost = {
  repo: "YurtOS/yurt-sandbox",
  rev: "s-old",
  releaseRepo: "YurtOS/yurt-sandbox",
  release: "desktop-host-playground-old",
  build: "scripts/build-desktop-host.sh",
  sha256: { "aarch64-apple-darwin": "h".repeat(64) },
};

Deno.test("a full train pins its own host and CLI with the kernel rev and train they were built for", async () => {
  const run = await desktopPins(0, {
    train: "playground-old",
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  });
  assertEquals(run.code, 0, run.output);
  assertEquals(run.desktop?.desktopHost.release, "desktop-host-new");
  assertEquals(run.desktop?.desktopHost.rev, "s-new");
  assertEquals(run.desktop?.desktopHost.kernelRev, "k-new");
  assertEquals(run.desktop?.desktopHost.train, "playground-new");
  assertEquals("binariesTrain" in run.desktop?.desktopHost, false);
  assertEquals(
    run.desktop?.desktopHost.sha256["x86_64-unknown-linux-gnu"],
    "sha-yurt-desktop-host-x86_64-unknown-linux-gnu.tar.gz",
  );
  assertEquals(run.desktop?.yurtCli.release, "yurt-cli-new");
  assertEquals(
    run.desktop?.yurtCli.assets["x86_64-unknown-linux-gnu"],
    "yurt_1_amd64.deb",
  );
});

Deno.test("a kernel-only train records the train whose binaries it repacked", async () => {
  const run = await desktopPins(0, {
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  }, { reuseTrain: "playground-old" });
  assertEquals(run.code, 0, run.output);
  assertEquals(run.desktop?.desktopHost.train, "playground-new");
  assertEquals(run.desktop?.desktopHost.kernelRev, "k-new");
  assertEquals(run.desktop?.desktopHost.binariesTrain, "playground-old");
});

Deno.test("a CLI release with the xz tarball (yurt-sandbox#515) is pinned by it, not its sidecar", async () => {
  const run = await desktopPins(0, {
    train: "playground-old",
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  }, {
    cliAssets: [
      "yurt-aarch64-apple-darwin.tar.xz",
      "yurt-aarch64-apple-darwin.tar.xz.sha256",
      "yurt_1_amd64.deb",
      "yurt_1_arm64.deb",
    ],
  });
  assertEquals(run.code, 0, run.output);
  assertEquals(
    run.desktop?.yurtCli.assets["aarch64-apple-darwin"],
    "yurt-aarch64-apple-darwin.tar.xz",
  );
});

Deno.test("a browser-only train carries the desktop pins through, with the kernel rev and train they were built for", async () => {
  // Pins from before the record: a full train's host was built at its
  // own kernel pin.
  const first = await desktopPins(1, {
    train: "playground-old",
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  });
  assertEquals(first.code, 0, first.output);
  assertEquals(first.desktop?.desktopHost, {
    ...oldDesktopHost,
    kernelRev: "k-old",
    train: "playground-old",
  });
  assertEquals(first.desktop?.yurtCli, pinnedCli);
  // A second browser-only train keeps what the first recorded, not its
  // own pins' kernel.
  const second = await desktopPins(1, {
    train: "playground-mid",
    kernelWasm: { rev: "k-mid" },
    desktopHost: first.desktop?.desktopHost,
    yurtCli: pinnedCli,
  });
  assertEquals(second.code, 0, second.output);
  assertEquals(second.desktop?.desktopHost.kernelRev, "k-old");
  assertEquals(second.desktop?.desktopHost.train, "playground-old");
  // Nothing to carry: it stops.
  const none = await desktopPins(1, {
    train: "playground-old",
    kernelWasm: { rev: "k-old" },
  });
  assertEquals(none.code, 1, none.output);
  assertStringIncludes(none.output, "no desktopHost and yurtCli to carry");
});

Deno.test("a browser-only train stops when pins.json pins another host than the one it started with", async () => {
  const run = await desktopPins(1, {
    train: "playground-old",
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  }, { sandboxSha: "s-other" });
  assertEquals(run.code, 1, run.output);
  assertStringIncludes(
    run.output,
    "now pins the desktop host at yurt-sandbox s-old, not s-other",
  );
});

Deno.test("a full --pins-only run keeps the record of a host it pins again, and labels a new one without the CLI prefix", async () => {
  const pins = {
    train: "playground-mid",
    kernelWasm: { rev: "k-mid" },
    desktopHost: {
      ...oldDesktopHost,
      kernelRev: "k-old",
      train: "p-old",
      binariesTrain: "p-built",
    },
    yurtCli: pinnedCli,
  };
  // The host a browser-only train carried, named again by hand: still of
  // its own kernel, not this one.
  const same = await desktopPins(0, pins, {
    pinsOnly: 1,
    train: "yurt-cli-playground-new",
    hostRelease: oldDesktopHost.release,
  });
  assertEquals(same.code, 0, same.output);
  assertEquals(same.desktop?.desktopHost.kernelRev, "k-old");
  assertEquals(same.desktop?.desktopHost.train, "p-old");
  assertEquals(same.desktop?.desktopHost.binariesTrain, "p-built");
  // Another host: the one the run asserts for this kernel, under the
  // train's label, never the CLI release's.
  // The CLI release as a train's is named, owner/repo@tag, or bare.
  for (
    const train of [
      "yurt-cli-playground-new",
      "YurtOS/yurt-sandbox@yurt-cli-playground-new",
    ]
  ) {
    const other = await desktopPins(0, pins, { pinsOnly: 1, train });
    assertEquals(other.code, 0, other.output);
    assertEquals(other.desktop?.desktopHost.kernelRev, "k-new");
    assertEquals(other.desktop?.desktopHost.train, "playground-new");
    assertEquals(other.desktop?.desktopHost.binariesTrain, undefined);
  }
  // Another train's host, by name: built at the kernel rev its label ends
  // with. Another rev than --kernel-sha is refused.
  const kernel = "b".repeat(40);
  const mismatched = await desktopPins(0, pins, {
    pinsOnly: 1,
    train: "playground-2026.11.16-bbbbbbb",
    hostRelease: "desktop-host-playground-2026.11.12-aaaaaaa",
    kernelSha: kernel,
  });
  assertEquals(mismatched.code, 1, mismatched.output);
  assertStringIncludes(
    mismatched.output,
    "was built at kernel aaaaaaa, not bbbbbbb",
  );
  // The same rev under another label (a later date, a .N rerun, a
  // rehearsal's) is the same kernel: accepted.
  for (
    const hostRelease of [
      "desktop-host-playground-2026.11.12-bbbbbbb",
      "desktop-host-playground-2026.11.16-bbbbbbb.2",
      "desktop-host-playground-2026.11.16-bbbbbbb-validate",
    ]
  ) {
    const matched = await desktopPins(0, pins, {
      pinsOnly: 1,
      train: "playground-2026.11.16-bbbbbbb",
      hostRelease,
      kernelSha: kernel,
    });
    assertEquals(matched.code, 0, `${hostRelease}: ${matched.output}`);
    assertEquals(matched.desktop?.desktopHost.kernelRev, kernel);
  }
  // A label an earlier --pins-only run wrote is carried as a train's.
  const carried = await desktopPins(1, {
    train: "YurtOS/yurt-sandbox@yurt-cli-playground-old",
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  });
  assertEquals(carried.code, 0, carried.output);
  assertEquals(carried.desktop?.desktopHost.train, "playground-old");
  // Pins with no train label at all: carried without one, not as "".
  const unlabelled = await desktopPins(1, {
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  });
  assertEquals(unlabelled.code, 0, unlabelled.output);
  assertEquals("train" in unlabelled.desktop?.desktopHost, false);
  assertEquals(unlabelled.desktop?.desktopHost.kernelRev, "k-old");
  // A second browser-only train: the top-level train is the first one's,
  // which built no host, so it is not taken as the host's.
  const again = await desktopPins(1, {
    train: "playground-2026.11.16-bbbbbbb",
    kernelWasm: { rev: "k-mid" },
    desktopHost: unlabelled.desktop?.desktopHost,
    yurtCli: pinnedCli,
  });
  assertEquals(again.code, 0, again.output);
  assertEquals("train" in again.desktop?.desktopHost, false, again.output);
  assertEquals(again.desktop?.desktopHost.kernelRev, "k-old");
});

Deno.test("a real browser-only train with a kernel commit off main stops before its first dispatch", async () => {
  // With a hand-cut image no image or native gate runs; this one must.
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "pr",
    fresh: true,
    browserOnly: true,
    imageRelease: "playground-image-x",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "rehearse it with --validate");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
    assertEquals(f.stateLeft, false, "a refused train left its state file");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a resumed browser-only train refuses a host or CLI release given on the command line", async () => {
  for (const flag of ["--desktop-host-release", "--yurt-cli-release"]) {
    const f = await imageStepFixture({
      validate: 0,
      ports: "main",
      kernel: "main",
      stateBrowserOnly: true,
      // The stub gh answers for this release, so the refusal is the mode's.
      imageRelease: "desktop-host-x",
      extraArgs: [flag, "desktop-host-x"],
    });
    try {
      assertEquals(f.code, 1, f.output);
      assertStringIncludes(f.output, `--browser-only takes no ${flag}`);
      assertEquals(f.dispatches, [], f.calls.join("\n"));
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("--pins-only --browser-only takes its label from the kernel wasm release and needs no host or CLI", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-pins-only-bo-" });
  try {
    const root = join(dir, "project");
    await copyScriptLib(root);
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    await Deno.writeTextFile(
      join(root, "scripts/release-playground.sh"),
      `${
        source.split("# ---- where the image builds ([2])")[0]
      }\nprintf 'TRAIN=%s SANDBOX=%s\\n' "$train" "$sandbox_sha"\n`,
    );
    await Deno.mkdir(join(root, "artifacts"));
    const sandbox = "5".repeat(40);
    await Deno.writeTextFile(
      join(root, "artifacts/pins.json"),
      JSON.stringify({
        image: { rev: "6".repeat(40) },
        desktopHost: { rev: sandbox },
      }),
    );
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, "gh"),
      "#!/bin/sh\ncase \"$1 $2\" in\n  'auth status'|'release view') exit 0;;\nesac\necho \"unexpected gh call: $*\" >&2; exit 1\n",
    );
    await Deno.chmod(join(bin, "gh"), 0o755);
    const run = async (...args: string[]) => {
      const result = await command("bash", [
        join(root, "scripts/release-playground.sh"),
        "--pins-only",
        "--browser-only",
        "--ports-sha",
        "6".repeat(40),
        ...args,
      ], { env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` } });
      return {
        code: result.code,
        output: new TextDecoder().decode(result.stdout) +
          new TextDecoder().decode(result.stderr),
      };
    };
    const ok = await run(
      "--kernel-sha",
      "7".repeat(40),
      "--kernel-wasm-release",
      "YurtOS/yurt-sandbox@kernel-wasm-playground-2026.11.16-abcdef0",
      "--image-release",
      "YurtOS/yurt-ports@playground-image-x",
    );
    assertEquals(ok.code, 0, ok.output);
    assertStringIncludes(
      ok.output,
      `TRAIN=playground-2026.11.16-abcdef0 SANDBOX=${sandbox}`,
    );
    const missing = await run(
      "--kernel-sha",
      "7".repeat(40),
      "--kernel-wasm-release",
      "YurtOS/yurt-sandbox@kernel-wasm-playground-2026.11.16-abcdef0",
    );
    assertEquals(missing.code, 1, missing.output);
    assertStringIncludes(
      missing.output,
      "--pins-only --browser-only needs --kernel-wasm-release and --image-release",
    );
    // The kernel rev the host is checked against is the caller's to give:
    // the kernel checkout's main may be past the release.
    const noKernel = await run(
      "--kernel-wasm-release",
      "YurtOS/yurt-sandbox@kernel-wasm-playground-2026.11.16-abcdef0",
      "--image-release",
      "YurtOS/yurt-ports@playground-image-x",
    );
    assertEquals(noKernel.code, 1, noKernel.output);
    assertStringIncludes(noKernel.output, "--pins-only needs --kernel-sha");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a browser-only train dispatches no desktop installers after the deploy", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-browser-only-end-" });
  try {
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    const start = "# [5] the desktop installers";
    assertEquals(source.includes(start), true);
    const ending = start + source.split(start)[1];
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    const log = join(dir, "gh.log");
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 1\n`,
    );
    await Deno.chmod(join(bin, "gh"), 0o755);
    const state = join(dir, "state.json");
    await Deno.writeTextFile(state, JSON.stringify({ steps: {} }));
    const result = await command("bash", [
      "-c",
      `set -euo pipefail
say() { printf '==> %s\\n' "$*"; }
die() { echo "release-playground: $*"; exit 1; }
source "$1"
state=${JSON.stringify(state)}
browser_only=1 pr_url=https://example.invalid/pull/1
train=t image_release=i seal_release_of_train=s
desktop_train=playground-old
${stepHelpers(source)}
${ending}`,
      "bash",
      join(repoRoot, "scripts/lib/snapshot-pin.sh"),
    ], { env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` } });
    const output = new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr);
    assertEquals(result.code, 0, output);
    assertEquals(
      await Deno.readTextFile(log).catch(() => ""),
      "",
      "a browser-only train called gh after the deploy",
    );
    assertStringIncludes(output, "released (browser-only): kernel-wasm-t");
    assertStringIncludes(output, "desktop-playground-old");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** scripts/install-desktop-host.sh on a project with these pins (and the
 * blobs it copies), with a \`gh\` that logs its calls and fails. */
async function installDesktopHost(pins: unknown) {
  const dir = await Deno.makeTempDir({ prefix: "install-desktop-host-" });
  try {
    const root = join(dir, "project");
    await Deno.mkdir(join(root, "scripts"), { recursive: true });
    await Deno.mkdir(join(root, "artifacts"));
    await Deno.copyFile(
      join(repoRoot, "scripts/install-desktop-host.sh"),
      join(root, "scripts/install-desktop-host.sh"),
    );
    await Deno.writeTextFile(
      join(root, "artifacts/pins.json"),
      JSON.stringify(pins),
    );
    for (const blob of ["yurt_kernel.wasm", "playground.yurtimg"]) {
      await Deno.writeTextFile(join(root, "artifacts", blob), "x");
    }
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    const log = join(dir, "gh.log");
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 1\n`,
    );
    await Deno.chmod(join(bin, "gh"), 0o755);
    const result = await command("bash", [
      join(root, "scripts/install-desktop-host.sh"),
      "--target",
      "aarch64-apple-darwin",
    ], { env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` } });
    return {
      code: result.code,
      output: new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr),
      ghCalls: await Deno.readTextFile(log).catch(() => ""),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("install-desktop-host.sh refuses a desktop host built for another kernel than the pinned wasm", async () => {
  // After a browser-only train: the host would fail to boot this
  // kernel.wasm ("unknown import: kh::..."), so it is never paired with it.
  const behind = await installDesktopHost({
    kernelWasm: { rev: "k-new" },
    desktopHost: { ...oldDesktopHost, kernelRev: "k-old", train: "p-old" },
  });
  assertEquals(behind.code, 1, behind.output);
  assertStringIncludes(behind.output, "browser-only train");
  assertStringIncludes(behind.output, "p-old");
  assertEquals(behind.ghCalls, "", "it fetched the host anyway");
  // Built for the pinned kernel, or pins from before the record: it goes
  // on to fetch the host (which the stub gh then refuses).
  for (
    const desktopHost of [
      { ...oldDesktopHost, kernelRev: "k-new", train: "p-new" },
      oldDesktopHost,
    ]
  ) {
    const run = await installDesktopHost({
      kernelWasm: { rev: "k-new" },
      desktopHost,
    });
    assertStringIncludes(run.ghCalls, "release download", run.output);
  }
});

Deno.test("build-desktop.sh refuses pins whose desktop host was built for another kernel", async () => {
  // A runtime/ installed before a browser-only train's pins were pulled
  // passes the file checks; the pins say the pair is wrong.
  const dir = await Deno.makeTempDir({ prefix: "build-desktop-" });
  try {
    await Deno.mkdir(join(dir, "scripts"));
    await Deno.mkdir(join(dir, "artifacts"));
    await Deno.mkdir(join(dir, "dist"));
    await Deno.writeTextFile(join(dir, "dist/index.html"), "<!doctype html>");
    await Deno.copyFile(
      join(repoRoot, "scripts/build-desktop.sh"),
      join(dir, "scripts/build-desktop.sh"),
    );
    const run = async (desktopHost: unknown) => {
      await Deno.writeTextFile(
        join(dir, "artifacts/pins.json"),
        JSON.stringify({ kernelWasm: { rev: "k-new" }, desktopHost }),
      );
      const result = await command("bash", [
        join(dir, "scripts/build-desktop.sh"),
        "--target",
        "aarch64-apple-darwin",
      ]);
      return new TextDecoder().decode(result.stderr) + ` (exit ${result.code})`;
    };
    const behind = await run({ kernelRev: "k-old" });
    assertStringIncludes(behind, "a browser-only train moved the page alone");
    assertStringIncludes(behind, "(exit 1)");
    // Built for this kernel, or from before the record: on to the runtime
    // check, which this fixture has none for.
    for (const host of [{ kernelRev: "k-new" }, {}]) {
      assertStringIncludes(await run(host), "build-desktop: no runtime/");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** What yurt-toolchain, yurt-musl, yurt-rust and yurtos-kernel say of the
 * guest SDK a kernel rev pins, for scripts/lib/sdk-drift.sh (clean by
 * default: the pin is the newest release, nothing ahead, one syscall id). */
type SdkSpec = {
  /** guest_sdk_release in toolchain/sdk.lock (default guest-sdk-v1). */
  pinned?: string;
  /** Non-draft guest-sdk-v* releases, newest first (default [pinned]). */
  releases?: string[];
  /** `<sha7> <subject>` of the commits on each main past the pin; a merge
   * is `M <sha7> <subject>`. */
  toolchainAhead?: string[];
  muslAhead?: string[];
  rustAhead?: string[];
  /** Commits in the pinned musl..the newest release's musl. */
  muslNewer?: string[];
  /** Open yurt-toolchain issues, `<number>\t<title>`. */
  issues?: string[];
  /** `<NAME> <hex>` per syscall, the SDK's and the kernel's. */
  sdkIds?: string[];
  kernelIds?: string[];
  /** `<sha40> <subject>` of kernel commits since the qualification rev
   * that touch abi/contract. */
  abiCommits?: string[];
  /** toolchain/sdk.lock cannot be read. */
  unreadable?: boolean;
  /** This compare of unreleased changes fails. */
  failCompare?: "toolchain" | "musl" | "rust";
  /** The release listing fails. */
  failReleases?: boolean;
  /** This syscall id file cannot be read. */
  failSyscalls?: "sdk" | "kernel";
};

/** `case "$*" in` arms of a stub gh answering the SDK drift reads. */
function sdkGhCases(spec: SdkSpec = {}): string {
  const pinned = spec.pinned ?? "guest-sdk-v1";
  const releases = spec.releases ?? [pinned];
  const newest = releases[0];
  const lines = (l: string[]) =>
    l.length ? `printf '%s\\n' ${l.map((x) => `'${x}'`).join(" ")}` : ":";
  // As sdk_drift_compare's jq prints them: `<sha7> <parents> <subject>`.
  const compare = (l: string[]) =>
    `echo '#${l.length}'; ${
      lines(l.map((c) =>
        c.startsWith("M ")
          ? c.slice(2).replace(" ", " 2 ")
          : c.replace(" ", " 1 ")
      ))
    }`;
  const raw = "api -H Accept: application/vnd.github.raw+json";
  const sdkIds = (spec.sdkIds ?? ["getuid 0x10001"]).map((l) => {
    const [name, id] = l.split(" ");
    return `#define YURT_SYS_${name}    ${id}U`;
  });
  const kernelIds = (spec.kernelIds ?? ["GETUID 0x10001"]).map((l) => {
    const [name, id] = l.split(" ");
    return `pub const SYS_${name}: i32 = ${id};`;
  });
  const abi = spec.abiCommits ?? [];
  const outside = "9".repeat(40) + " chore: before the qualification rev";
  const issues = (spec.issues ?? []).map((x) => `'${x.replace("\t", "\\t")}'`);
  const fails = (yes: boolean, body: string) => yes ? "exit 1" : body;
  return `
  "${raw} repos/YurtOS/yurtos-kernel/contents/toolchain/sdk.lock?ref="*) ${
    spec.unreadable ? "exit 1" : `echo 'guest_sdk_release = "${pinned}"'`
  };;
  "${raw} repos/YurtOS/yurtos-kernel/contents/toolchain/yurt-rust.lock?ref="*) echo 'rust_release = "rust-v1"';;
  "api repos/YurtOS/yurt-toolchain/commits/guest-sdk-v"*" --jq .sha") echo "tc-\${2#repos/YurtOS/yurt-toolchain/commits/}";;
  "api repos/YurtOS/yurt-toolchain/contents/guest-sdk/toolchain/musl?ref=tc-"*" --jq .sha") echo "musl-\${2#*ref=tc-}";;
  "api repos/YurtOS/yurt-rust/commits/rust-v1 --jq .sha") echo rust-sha;;
  "api repos/YurtOS/yurt-toolchain/compare/tc-${pinned}...main?per_page=100 --paginate"*) ${
    fails(spec.failCompare === "toolchain", compare(spec.toolchainAhead ?? []))
  };;
  "api repos/YurtOS/yurt-musl/compare/musl-${pinned}...main?per_page=100 --paginate"*) ${
    fails(spec.failCompare === "musl", compare(spec.muslAhead ?? []))
  };;
  "api repos/YurtOS/yurt-musl/compare/musl-${pinned}...musl-${newest}?per_page=100 --paginate"*) ${
    compare(spec.muslNewer ?? [])
  };;
  "api repos/YurtOS/yurt-rust/compare/rust-sha...main?per_page=100 --paginate"*) ${
    fails(spec.failCompare === "rust", compare(spec.rustAhead ?? []))
  };;
  "api repos/YurtOS/yurt-toolchain/releases --paginate --jq "*"| first |"*) echo ${newest};;
  "api repos/YurtOS/yurt-toolchain/releases --paginate --jq "*"select(.prerelease | not)"*) ${
    fails(!!spec.failReleases, lines(releases))
  };;
  # Without the prerelease filter the listing also has a prerelease.
  "api repos/YurtOS/yurt-toolchain/releases --paginate --jq "*) ${
    lines(["guest-sdk-v99.0.0", ...releases])
  };;
  "api repos/YurtOS/yurt-toolchain/issues?state=open&per_page=100 --paginate"*) ${
    issues.length ? `printf '%b\\n' ${issues.join(" ")}` : ":"
  };;
  "${raw} repos/YurtOS/yurt-toolchain/contents/guest-sdk/include/generated/yurt_syscall_ids.h?ref=tc-"*) ${
    fails(spec.failSyscalls === "sdk", lines(sdkIds))
  };;
  "${raw} repos/YurtOS/yurtos-kernel/contents/abi/contract/yurt_syscall_ids.rs?ref="*) ${
    fails(spec.failSyscalls === "kernel", lines(kernelIds))
  };;
  "${raw} repos/YurtOS/yurt-toolchain/contents/packaging/versions/kernel-runtime-release.toml?ref=tc-"*) echo 'revision = "0123abc"';;
  "api repos/YurtOS/yurtos-kernel/compare/0123abc..."*) ${
    lines(abi.map((l) => l.slice(0, 40)))
  };;
  "api repos/YurtOS/yurtos-kernel/commits?sha="*"&path=abi/contract/"*) ${
    lines([...abi, outside])
  };;`;
}

/** \`release-playground.sh --check\` on these pins, with every repo's main
 * at its pinned rev, the page deployed from main, and every release
 * installable. */
async function check(pins: Json, sdk: SdkSpec = {}) {
  const dir = await Deno.makeTempDir({ prefix: "release-check-" });
  try {
    const root = join(dir, "project");
    await copyScriptLib(root);
    await Deno.copyFile(
      join(repoRoot, "scripts/release-playground.sh"),
      join(root, "scripts/release-playground.sh"),
    );
    await Deno.mkdir(join(root, "artifacts"));
    const pinsFile = join(root, "artifacts/pins.json");
    await Deno.writeTextFile(pinsFile, JSON.stringify(pins));
    const assets = [
      "kernel-wasm.wasm",
      "playground-image.yurtimg",
      "python3-seal.wasm",
      "yurt-desktop-host-aarch64-apple-darwin.tar.gz",
      pins.yurtCli.assets["aarch64-apple-darwin"],
    ].flatMap((a) => [a, `${a}.sha256`]);
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    const raw = "api -H Accept: application/vnd.github.raw+json";
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/bash
case "$*" in
  "auth status") exit 0;;
  "api repos/YurtOS/yurtos-kernel/commits/main --jq .sha") echo ${pins.kernelWasm.rev};;
  "api repos/YurtOS/yurt-ports/commits/main --jq .sha") echo ${pins.image.rev};;
  "api repos/YurtOS/yurt-sandbox/commits/main --jq .sha") echo ${pins.desktopHost.rev};;
  "api repos/YurtOS/yurt-playground/commits/main --jq .sha") echo pmain;;
${sdkGhCases(sdk)}
  "${raw} repos/YurtOS/yurt-playground/contents/artifacts/pins.json"*) cat ${
        JSON.stringify(pinsFile)
      };;
  "release view "*) printf '%s\\n' ${assets.join(" ")};;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
    );
    await Deno.writeTextFile(
      join(bin, "curl"),
      `#!/bin/bash
case "$*" in
  *pins.json) cat ${JSON.stringify(pinsFile)};;
  *integrity.json) echo '{"commit":"pmain"}';;
  *) exit 22;;
esac
`,
    );
    for (const tool of ["gh", "curl"]) {
      await Deno.chmod(join(bin, tool), 0o755);
    }
    const result = await command("bash", [
      join(root, "scripts/release-playground.sh"),
      "--check",
    ], { env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` } });
    return {
      code: result.code,
      output: new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const checkedPins = {
  train: "playground-new",
  kernelWasm: { rev: "k".repeat(40), releaseRepo: "r", release: "kw" },
  image: { rev: "p".repeat(40), releaseRepo: "r", release: "im" },
  pythonSeal: { rev: "p".repeat(40), releaseRepo: "r", release: "ps" },
  desktopHost: {
    rev: "s".repeat(40),
    releaseRepo: "r",
    release: "desktop-host-playground-old",
  },
  yurtCli: { ...pinnedCli, rev: "s".repeat(40) },
};

Deno.test("--check shows a browser-only train's desktop as behind, not stale", async () => {
  const behind = await check({
    ...checkedPins,
    desktopHost: {
      ...checkedPins.desktopHost,
      kernelRev: "o".repeat(40),
      train: "playground-old",
    },
  });
  assertEquals(behind.code, 0, behind.output);
  const row = behind.output.split("\n").find((l) => l.includes("desktop app"));
  assertEquals(row?.startsWith("BEHIND"), true, behind.output);
  assertStringIncludes(row!, "host and CLI of playground-old");
  assertStringIncludes(row!, "browser-only train");
  assertStringIncludes(behind.output, "the desktop app is behind");
  // Built for the pinned kernel, or pins from before the record: level.
  for (
    const desktopHost of [
      {
        ...checkedPins.desktopHost,
        kernelRev: "k".repeat(40),
        train: "playground-new",
      },
      checkedPins.desktopHost,
    ]
  ) {
    const level = await check({ ...checkedPins, desktopHost });
    assertEquals(level.code, 0, level.output);
    const row = level.output.split("\n").find((l) => l.includes("desktop app"));
    assertEquals(row?.startsWith("ok"), true, level.output);
    assertStringIncludes(level.output, "up to date");
  }
});

/** The --check or train row named `name` (the first, or every one). */
const rowOf = (output: string, name: string) =>
  output.split("\n").find((l) => l.slice(8, 29).trim() === name);
const rowsOf = (output: string, name: string) =>
  output.split("\n").filter((l) => l.slice(8, 29).trim() === name);

/** Every kind of SDK drift at once: today's (2026-12-07) in miniature. */
const driftedSdk: SdkSpec = {
  pinned: "guest-sdk-v0.0.44",
  releases: ["guest-sdk-v0.0.46", "guest-sdk-v0.0.45", "guest-sdk-v0.0.44"],
  toolchainAhead: [
    "aaaaaaa feat(build): a toolchain change",
    "bbbbbbb Docs(agents): no",
    "b1b1b1b chore(deps): no",
  ],
  // The libc fix behind the 2026-12-07 Bus error had a plain subject.
  muslAhead: [
    "d6e9935 Bypass signal draining during stack teardown",
    "M 204c415 Merge pull request #20 from YurtOS/feat/173",
    // Housekeeping is matched whatever its case.
    "c10d505 Tests: cover sethostid",
  ],
  rustAhead: [
    "ccccccc fix: the Asyncify policy",
    "ddddddd ci: no",
    "d1d1d1d refactor!: no",
  ],
  muslNewer: ["eeeeeee fix: released in 0.0.46", "fffffff style: no"],
  issues: [
    "533\tGuest SDK 0.0.46: guests are not sealable",
    "540\tGuest SDK 0.0.460 is a typo",
  ],
  sdkIds: ["getuid 0x10001", "gethostname 0x101D4", "open 0x10010"],
  kernelIds: ["GETUID 0x10001", "PROCESS_MRELEASE 0x101d4", "NEW_ONE 0x10200"],
  abiCommits: ["1".repeat(40) + " feat: a new syscall id"],
};

Deno.test("--check shows a clean SDK pin as ok rows", async () => {
  // Only merges and housekeeping past the pin: nothing it lacks.
  const clean = await check(checkedPins, {
    toolchainAhead: ["aaaaaaa docs(agents): no", "M bbbbbbb Merge branch x"],
    muslAhead: ["ccccccc test: no", "ddddddd style: no"],
    rustAhead: ["eeeeeee chore!: no", "fffffff refactor(x): no"],
  });
  assertEquals(clean.code, 0, clean.output);
  for (
    const name of [
      "unreleased toolchain",
      "unreleased musl",
      "unreleased rust",
      "newer sdk",
      "syscall ids",
    ]
  ) {
    assertEquals(
      rowOf(clean.output, name)?.startsWith("ok"),
      true,
      clean.output,
    );
  }
  assertStringIncludes(rowOf(clean.output, "newer sdk")!, "the newest");
  assertStringIncludes(
    rowOf(clean.output, "kernel abi moved")!,
    "0 commit(s) since",
  );
  assertEquals(clean.output.includes("DRIFT"), false, clean.output);
});

Deno.test("--check finds each kind of SDK drift", async () => {
  const drift = await check(checkedPins, driftedSdk);
  assertEquals(drift.code, 1, drift.output);
  const out = drift.output;
  // 1. Changes on each input's main that the pin lacks, listed: WARN.
  for (
    const [name, sha] of [
      ["unreleased toolchain", "aaaaaaa"],
      ["unreleased musl", "d6e9935"],
      ["unreleased rust", "ccccccc"],
    ]
  ) {
    assertEquals(rowOf(out, name)?.startsWith("WARN"), true, out);
    assertStringIncludes(out, sha);
  }
  for (
    const name of ["unreleased toolchain", "unreleased musl", "unreleased rust"]
  ) {
    assertStringIncludes(rowOf(out, name)!, "1 change(s) of 3");
  }
  // A plain subject is listed; merges and housekeeping are not.
  assertStringIncludes(
    out,
    "YurtOS/yurt-musl d6e9935 Bypass signal draining during stack teardown",
  );
  for (
    const sha of [
      "bbbbbbb",
      "b1b1b1b",
      "204c415",
      "c10d505",
      "ddddddd",
      "d1d1d1d",
      "fffffff",
    ]
  ) {
    assertEquals(out.includes(sha), false, `${sha} listed:\n${out}`);
  }
  // 2. Newer releases, with the issue that blocks one (not a longer version).
  const newer = rowsOf(out, "newer sdk");
  assertEquals(newer.length, 2, out);
  assertStringIncludes(newer[0], "guest-sdk-v0.0.45");
  assertStringIncludes(newer[0], "no open yurt-toolchain issue names 0.0.45");
  assertStringIncludes(newer[1], "guest-sdk-v0.0.46");
  assertStringIncludes(newer[1], "blocked by #533");
  assertEquals(newer[1].includes("#540"), false, out);
  assertEquals(newer.every((r) => r.startsWith("DRIFT")), true, out);
  // 3. A fix the newest release's musl has and the pin's lacks.
  assertEquals(rowOf(out, "released fixes")?.startsWith("DRIFT"), true, out);
  assertStringIncludes(rowOf(out, "released fixes")!, "1 change(s) of 2");
  assertStringIncludes(out, "YurtOS/yurt-musl eeeeeee fix: released in 0.0.46");
  // 4. One id, two names; ids on one side only are info.
  assertEquals(rowOf(out, "syscall ids")?.startsWith("DRIFT"), true, out);
  assertStringIncludes(
    out,
    "0x101d4: sdk GETHOSTNAME, kernel PROCESS_MRELEASE",
  );
  // Each kind names what clears it; a lock bump does not clear the ids.
  assertStringIncludes(
    out,
    "newer sdk / released fixes: bump toolchain/sdk.lock",
  );
  assertStringIncludes(out, "syscall ids: fix the SDK's generated");
  const only = rowOf(out, "syscall ids (only)")!;
  assertEquals(only.startsWith("info"), true, out);
  assertStringIncludes(only, "1 only in the kernel");
  assertStringIncludes(only, "1 only in the SDK");
  assertStringIncludes(out, "kernel only: NEW_ONE");
  assertStringIncludes(out, "sdk only: OPEN");
  // 5. ABI commits in qualification..kernel, each once (two paths), and
  // none from before the qualification rev.
  const abi = rowOf(out, "kernel abi moved")!;
  assertEquals(abi.startsWith("info"), true, out);
  assertStringIncludes(abi, "1 commit(s) since guest-sdk-v0.0.44");
  assertStringIncludes(out, "1111111 feat: a new syscall id");
  assertEquals(out.includes("before the qualification rev"), false, out);
});

Deno.test("--check: syscall ids on one side only are info, not drift", async () => {
  const oneSided = await check(checkedPins, {
    sdkIds: ["getuid 0x10001", "statx 0x10020"],
    kernelIds: ["GETUID 0x10001", "NEW_ONE 0x10200"],
  });
  assertEquals(oneSided.code, 0, oneSided.output);
  assertEquals(rowOf(oneSided.output, "syscall ids")?.startsWith("ok"), true);
  assertEquals(
    rowOf(oneSided.output, "syscall ids (only)")?.startsWith("info"),
    true,
  );
});

Deno.test("a train that cannot read the SDK lock stops (fails closed)", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    sdk: { unreadable: true },
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertEquals(rowOf(f.output, "sdk drift")?.startsWith("?"), true, f.output);
    assertStringIncludes(f.output, "has drifted");
    assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
  } finally {
    await f.cleanup();
  }
});

for (const browserOnly of [false, true]) {
  Deno.test(`a new ${browserOnly ? "browser-only " : ""}train stops on SDK drift before its first dispatch and leaves no state`, async () => {
    const f = await imageStepFixture({
      validate: 0,
      ports: "main",
      kernel: "main",
      fresh: true,
      browserOnly,
      sdk: driftedSdk,
    });
    try {
      assertEquals(f.code, 1, f.output);
      assertStringIncludes(f.output, "has drifted");
      assertStringIncludes(f.output, '--accept-sdk-drift "<reason>"');
      assertStringIncludes(f.output, "blocked by #533");
      // The remedy of each kind found, before the stop.
      assertStringIncludes(
        f.output,
        "bump toolchain/sdk.lock in yurtos-kernel",
      );
      assertStringIncludes(f.output, "a lock bump clears it only if");
      assertEquals(f.dispatches.length, 0, f.calls.join("\n"));
      assertEquals(f.stateLeft, false, "a refused train left its state file");
    } finally {
      await f.cleanup();
    }
  });
}

Deno.test("--accept-sdk-drift lets the train go on and records the reason and the rows", async () => {
  const reason = "0.0.46 is blocked by yurt-toolchain#533";
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    stopAtPins: true,
    sdk: driftedSdk,
    extraArgs: ["--accept-sdk-drift", reason],
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(
      f.output,
      `DRIFT accepted (--accept-sdk-drift): ${reason}`,
    );
    assertEquals(f.dispatches.length > 0, true, f.calls.join("\n"));
    assertEquals(f.state?.sdk_drift?.accepted, reason);
    const rows: string[] = f.state?.sdk_drift?.rows ?? [];
    assertEquals(
      rows.some((r) => r.startsWith("DRIFT") && r.includes("blocked by #533")),
      true,
      JSON.stringify(rows),
    );
  } finally {
    await f.cleanup();
  }
});

/** Unreleased work on every SDK input's main, and nothing else. */
const warnOnlySdk: SdkSpec = {
  toolchainAhead: ["aaaaaaa feat(build): a toolchain change"],
  muslAhead: ["d6e9935 Bypass signal draining during stack teardown"],
  rustAhead: ["ccccccc fix: the Asyncify policy"],
};

Deno.test("--check shows unreleased SDK work as WARN rows, which leave it current", async () => {
  const warned = await check(checkedPins, warnOnlySdk);
  assertEquals(warned.code, 0, warned.output);
  for (
    const name of ["unreleased toolchain", "unreleased musl", "unreleased rust"]
  ) {
    assertEquals(
      rowOf(warned.output, name)?.startsWith("WARN"),
      true,
      warned.output,
    );
  }
  assertStringIncludes(
    warned.output,
    "YurtOS/yurt-musl d6e9935 Bypass signal draining during stack teardown",
  );
  assertEquals(warned.output.includes("DRIFT"), false, warned.output);
  assertStringIncludes(warned.output, "up to date");
});

Deno.test("a train with only WARN rows prints them, goes on without the flag and records nothing", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    stopAtPins: true,
    sdk: warnOnlySdk,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(
      rowOf(f.output, "unreleased musl")?.startsWith("WARN"),
      true,
      f.output,
    );
    assertStringIncludes(
      f.output,
      "d6e9935 Bypass signal draining during stack teardown",
    );
    assertStringIncludes(f.output, "sdk     no drift (the WARN rows");
    assertEquals(f.output.includes("has drifted"), false, f.output);
    assertEquals(f.dispatches.length > 0, true, f.calls.join("\n"));
    assertEquals(f.state?.sdk_drift, undefined);
  } finally {
    await f.cleanup();
  }
});

Deno.test("--check fails closed on an SDK input it cannot read", async () => {
  for (
    const [spec, name] of [
      [{ failCompare: "musl" }, "unreleased musl"],
      [{ failCompare: "toolchain" }, "unreleased toolchain"],
      [{ failReleases: true }, "newer sdk"],
      [{ failSyscalls: "sdk" }, "syscall ids"],
      [{ failSyscalls: "kernel" }, "syscall ids"],
      // An empty listing, or one without the pin, decides nothing.
      [{ pinned: "guest-sdk-v0.0.44", releases: [] }, "newer sdk"],
      [
        { pinned: "guest-sdk-v0.0.44", releases: ["guest-sdk-v0.0.45"] },
        "newer sdk",
      ],
    ] as [SdkSpec, string][]
  ) {
    const r = await check(checkedPins, spec);
    assertEquals(r.code, 1, r.output);
    assertEquals(
      rowOf(r.output, name)?.startsWith("?"),
      true,
      `${JSON.stringify(spec)}:\n${r.output}`,
    );
    assertStringIncludes(r.output, "? rows: an input could not be read");
  }
});

Deno.test("--check orders guest-sdk versions numerically, 0.0.10 after 0.0.9", async () => {
  const behind = await check(checkedPins, {
    pinned: "guest-sdk-v0.0.9",
    releases: ["guest-sdk-v0.0.10", "guest-sdk-v0.0.9"],
  });
  const newer = rowsOf(behind.output, "newer sdk");
  assertEquals(newer.length, 1, behind.output);
  assertEquals(newer[0].startsWith("DRIFT"), true, behind.output);
  assertStringIncludes(newer[0], "guest-sdk-v0.0.10");
  const current = await check(checkedPins, {
    pinned: "guest-sdk-v0.0.10",
    releases: ["guest-sdk-v0.0.10", "guest-sdk-v0.0.9"],
  });
  assertEquals(
    rowOf(current.output, "newer sdk")?.startsWith("ok"),
    true,
    current.output,
  );
});

Deno.test("--check: an issue title that starts with the version blocks it", async () => {
  const r = await check(checkedPins, {
    pinned: "guest-sdk-v0.0.45",
    releases: ["guest-sdk-v0.0.46", "guest-sdk-v0.0.45"],
    issues: ["533\t0.0.46: guests are not sealable", "540\t0.0.461 is other"],
  });
  const row = rowOf(r.output, "newer sdk")!;
  assertStringIncludes(row, "blocked by #533");
  assertEquals(row.includes("#540"), false, r.output);
});

Deno.test("--pins-only checks no SDK, and --accept-sdk-drift is refused with it or with --resume", async () => {
  const pinsOnly = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    imageRelease: "image-x",
    releases: ["kw-x", "host-x", "cli-x"],
    stopAfterSdkDrift: true,
    sdk: driftedSdk,
    extraArgs: [
      "--pins-only",
      "--kernel-wasm-release",
      "kw-x",
      "--desktop-host-release",
      "host-x",
      "--yurt-cli-release",
      "cli-x",
    ],
  });
  try {
    assertEquals(pinsOnly.code, 0, pinsOnly.output);
    assertStringIncludes(pinsOnly.output, "AFTER_SDK_DRIFT found=0");
    assertEquals(
      pinsOnly.calls.some((c) => c.includes("toolchain/sdk.lock")),
      false,
      pinsOnly.calls.join("\n"),
    );
  } finally {
    await pinsOnly.cleanup();
  }
  const resumed = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    extraArgs: ["--accept-sdk-drift", "a reason"],
  });
  try {
    assertEquals(resumed.code, 1, resumed.output);
    assertStringIncludes(
      resumed.output,
      "--accept-sdk-drift goes with a new train",
    );
    assertEquals(resumed.dispatches.length, 0, resumed.calls.join("\n"));
  } finally {
    await resumed.cleanup();
  }
});

Deno.test("a train with a hand-cut image notes that the image's own SDK is not checked", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    imageRelease: "image-x",
    stopAfterSdkDrift: true,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "AFTER_SDK_DRIFT found=0");
    const row = rowOf(f.output, "image sdk");
    assertEquals(row?.startsWith("info"), true, f.output);
    assertStringIncludes(row!, "its own guest SDK is not checked");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a train on a clean SDK pin prints one ok line and records nothing", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    stopAtPins: true,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "sdk     no drift");
    assertEquals(f.output.includes("DRIFT"), false, f.output);
    assertEquals(f.state?.sdk_drift, undefined);
  } finally {
    await f.cleanup();
  }
});

Deno.test("--resume does not check the SDK again", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    stopAtPins: true,
    sdk: driftedSdk,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(f.output.includes("drift"), false, f.output);
    assertEquals(
      f.calls.some((c) => c.includes("toolchain/sdk.lock")),
      false,
      f.calls.join("\n"),
    );
  } finally {
    await f.cleanup();
  }
});

/** The script's own step_get and step_set lines, for a fixture state. */
function stepHelpers(source: string): string {
  const lines = source.split("\n").filter((line) =>
    /^step_(get|set)\(\) \{/.test(line)
  );
  assertEquals(lines.length, 2, "release-playground.sh has step_get/step_set");
  return lines.join("\n");
}

/** release-playground.sh's pins write, from the snapshot entry it reads
 * to the pins it verifies, run on a project whose pins carry a snapshot
 * entry, with a `deno` that answers --check-pin as `answer` (bash). */
async function pinsWrite(
  answer: string,
  initialState: unknown = { steps: {} },
  {
    pinsOnly = false,
    snapshots = { snapshot: { release: "snapshot-playground-old" } } as Record<
      string,
      unknown
    >,
  } = {},
) {
  const dir = await Deno.makeTempDir({ prefix: "release-pins-write-" });
  try {
    const root = join(dir, "project");
    await copyScriptLib(root);
    await Deno.mkdir(join(root, "artifacts"));
    await Deno.writeTextFile(
      join(root, "artifacts/pins.json"),
      JSON.stringify({ train: "playground-old", ...snapshots }),
    );
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    const start = "# The sealed sandbox snapshot (scripts/release-snapshot.ts)";
    // Through the pins' verification and the pins-only ending, to the pin
    // PR (step [4]).
    const end = "# [4] the pin PR, merged on a yes";
    assertEquals(source.includes(start) && source.includes(end), true);
    const block = start + source.split(start)[1].split(end)[0];
    const scriptPath = join(dir, "block.sh");
    await Deno.writeTextFile(
      scriptPath,
      `set -euo pipefail
say() { printf '==> %s\\n' "$*" >&2; }
die() { echo "release-playground: $*" >&2; exit 1; }
resume_command() { echo "resume"; }
root=${JSON.stringify(root)}
pins_only=${pinsOnly ? 1 : 0}
state=${JSON.stringify(join(dir, "state.json"))}
echo ${JSON.stringify(JSON.stringify(initialState))} > "$state"
${stepHelpers(source)}
source "$root/scripts/lib/snapshot-pin.sh"
train=playground-new kernel_sha=k sandbox_sha=s ports_sha=p
kernel_wasm_release=kw kernel_wasm_repo=r kernel_sha256=ks
image_release=ir image_repo=r image_sha256=is
host_release=hr host_repo=r cli_release=cr cli_repo=r
host_json='{}' cli_json='{}' python_seal_json='{"sha256":"py"}' slim_json=null
desktop_json='{"desktopHost":{"release":"hr"},"yurtCli":{"release":"cr"}}'
${block}
printf 'DROPPED=%s\\n' "\${snapshot_dropped:-0}"
`,
    );
    // The pins' verification: not this test's.
    await Deno.writeTextFile(
      join(root, "scripts/install-pinned-artifacts.sh"),
      "#!/bin/sh\nexit 0\n",
    );
    await Deno.chmod(join(root, "scripts/install-pinned-artifacts.sh"), 0o755);
    const bin = join(dir, "bin");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, "deno"),
      // Called as the script calls it, from the project root; any other
      // call is no verdict (exit 9), which stops the train.
      // \`kind\` is the snapshot asked about (--kind, desktop without it).
      `#!/usr/bin/env bash
case "$*" in
  "run -A scripts/release-snapshot.ts --check-pin") kind=desktop ;;
  "run -A scripts/release-snapshot.ts --check-pin --kind tablet") kind=tablet ;;
  "run -A scripts/release-snapshot.ts --check-pin --kind go") kind=go ;;
  "run -A scripts/release-snapshot.ts --check-pin --kind playwright") kind=playwright ;;
  *) exit 9 ;;
esac
[ "$(pwd -P)" = "$(cd ${JSON.stringify(root)} && pwd -P)" ] || exit 9
${answer}
`,
    );
    await Deno.chmod(join(bin, "deno"), 0o755);
    const result = await command("bash", [scriptPath], {
      env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` },
    });
    return {
      code: result.code,
      output: new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr),
      pins: JSON.parse(
        await Deno.readTextFile(join(root, "artifacts/pins.json")),
      ),
      state: JSON.parse(await Deno.readTextFile(join(dir, "state.json"))),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("a train carries the snapshot pin --check-pin accepts into its new pins", async () => {
  // A resumed train whose earlier run dropped the pin, and whose pins now
  // keep one: nothing is left to recapture.
  const run = await pinsWrite("exit 0", {
    steps: { snapshot: { dropped: "an earlier refusal" } },
  });
  assertEquals(run.code, 0, run.output);
  assertEquals(run.pins.train, "playground-new");
  assertEquals(run.pins.snapshot, { release: "snapshot-playground-old" });
  assertStringIncludes(run.output, "DROPPED=0");
  assertEquals(run.state.steps.snapshot, { dropped: null });
});

Deno.test("a train carries every device's snapshot pin, each checked by its own kind, and drops the retired phone's", async () => {
  const run = await pinsWrite(
    `[ "$kind" = tablet ] || exit 0
echo 'snapshot pin refused: built from bootSetup 1, not 2' >&2; exit 3`,
    { steps: {} },
    {
      snapshots: {
        snapshot: { release: "d" },
        tabletSnapshot: { release: "t" },
        phoneSnapshot: { release: "p" },
        goSnapshot: { release: "g" },
      },
    },
  );
  assertEquals(run.code, 0, run.output);
  assertEquals(run.pins.snapshot, { release: "d" });
  // The phone restores the tablet's: its own kind is gone.
  assertEquals("phoneSnapshot" in run.pins, false);
  assertEquals(run.pins.goSnapshot, { release: "g" });
  assertEquals("tabletSnapshot" in run.pins, false);
  assertStringIncludes(
    run.output,
    "the pinned snapshot is not this train's (tabletSnapshot: built from bootSetup 1, not 2): dropped",
  );
  assertStringIncludes(run.output, "DROPPED=1");
});

Deno.test("a train drops a Go snapshot pin its own kind's check refuses", async () => {
  const run = await pinsWrite(
    `[ "$kind" = go ] || exit 0
echo 'snapshot pin refused: the snapshot holds go@1, the live index offers go@2' >&2; exit 3`,
    { steps: {} },
    {
      snapshots: {
        snapshot: { release: "d" },
        goSnapshot: { release: "g" },
      },
    },
  );
  assertEquals(run.code, 0, run.output);
  assertEquals(run.pins.snapshot, { release: "d" });
  assertEquals("goSnapshot" in run.pins, false);
  assertStringIncludes(
    run.output,
    "the pinned snapshot is not this train's (goSnapshot: the snapshot holds go@1, the live index offers go@2): dropped",
  );
});

Deno.test("a train carries a Playwright snapshot pin, and drops it when its own kind's check refuses", async () => {
  const kept = await pinsWrite(
    "exit 0",
    { steps: {} },
    {
      snapshots: {
        snapshot: { release: "d" },
        playwrightSnapshot: { release: "w" },
      },
    },
  );
  assertEquals(kept.code, 0, kept.output);
  assertEquals(kept.pins.playwrightSnapshot, { release: "w" });
  const run = await pinsWrite(
    `[ "$kind" = playwright ] || exit 0
echo 'snapshot pin refused: the snapshot holds node@1, the live index offers node@2' >&2; exit 3`,
    { steps: {} },
    {
      snapshots: {
        snapshot: { release: "d" },
        playwrightSnapshot: { release: "w" },
      },
    },
  );
  assertEquals(run.code, 0, run.output);
  assertEquals(run.pins.snapshot, { release: "d" });
  assertEquals("playwrightSnapshot" in run.pins, false);
  assertStringIncludes(
    run.output,
    "the pinned snapshot is not this train's (playwrightSnapshot: the snapshot holds node@1, the live index offers node@2): dropped",
  );
});

Deno.test("a resumed train keeps an earlier run's dropped tablet pin until it is back", async () => {
  // The earlier run dropped the tablet's; this one keeps the desktop's.
  const still = await pinsWrite(
    "exit 0",
    {
      steps: {
        snapshot: { dropped: "tabletSnapshot: built from bootSetup 1, not 2" },
      },
    },
    { snapshots: { snapshot: { release: "d" } } },
  );
  assertEquals(still.code, 0, still.output);
  assertEquals(still.state.steps.snapshot, {
    dropped: "tabletSnapshot: built from bootSetup 1, not 2",
  });
  // Once a recapture put it back, nothing is left to remind of.
  const back = await pinsWrite(
    "exit 0",
    {
      steps: {
        snapshot: { dropped: "tabletSnapshot: built from bootSetup 1, not 2" },
      },
    },
    {
      snapshots: {
        snapshot: { release: "d" },
        tabletSnapshot: { release: "t" },
      },
    },
  );
  assertEquals(back.code, 0, back.output);
  assertEquals(back.state.steps.snapshot, { dropped: null });
});

Deno.test("a resumed train forgets an earlier run's dropped phone pin: that kind is gone", async () => {
  // Started before the phone restored the tablet's snapshot, resumed after:
  // no desktop pin either, so the line would otherwise stay as the
  // desktop's and ask for a phone recapture that --kind phone refuses.
  const run = await pinsWrite(
    "exit 0",
    { steps: { snapshot: { dropped: "phoneSnapshot: built from x, not y" } } },
    { snapshots: { tabletSnapshot: { release: "t" } } },
  );
  assertEquals(run.code, 0, run.output);
  assertEquals(run.state.steps.snapshot, { dropped: null });
});

Deno.test("a resumed train that drops another pin keeps an earlier run's record of a pin still absent", async () => {
  // The earlier run dropped the tablet's; this one refuses the desktop's.
  const run = await pinsWrite(
    "echo 'snapshot pin refused: built from kernelRev a, not b; imageSha256 c, not d' >&2; exit 3",
    { steps: { snapshot: { dropped: "tabletSnapshot: built from x, not y" } } },
    { snapshots: { snapshot: { release: "d" } } },
  );
  assertEquals(run.code, 0, run.output);
  assertEquals(run.state.steps.snapshot, {
    dropped:
      "built from kernelRev a, not b; imageSha256 c, not d\ntabletSnapshot: built from x, not y",
  });
  // A reason holding "; " is still one pin's line: once the tablet's is
  // back, its record clears (no desktop pin on this train).
  const back = await pinsWrite(
    "exit 0",
    {
      steps: {
        snapshot: {
          dropped:
            "tabletSnapshot: built from kernelRev a, not b; imageSha256 c, not d",
        },
      },
    },
    { snapshots: { tabletSnapshot: { release: "t" } } },
  );
  assertEquals(back.code, 0, back.output);
  assertEquals(back.state.steps.snapshot, { dropped: null });
});

Deno.test("a train drops the snapshot pin --check-pin refuses, with its reason", async () => {
  const run = await pinsWrite(
    "echo 'snapshot pin refused: built from kernelRev k0, not k' >&2; exit 3",
  );
  assertEquals(run.code, 0, run.output);
  assertEquals(run.pins.train, "playground-new");
  assertEquals("snapshot" in run.pins, false);
  assertStringIncludes(
    run.output,
    "the pinned snapshot is not this train's (built from kernelRev k0, not k): dropped",
  );
  assertStringIncludes(run.output, "DROPPED=1");
  // Kept with the train, for a --resume's closing reminder.
  assertEquals(run.state.steps.snapshot, {
    dropped: "built from kernelRev k0, not k",
  });
});

Deno.test("a pins-only train that dropped the pin ends with the reminder to recapture", async () => {
  const dropped = await pinsWrite(
    "echo 'snapshot pin refused: built from kernelRev k0, not k' >&2; exit 3",
    { steps: {} },
    { pinsOnly: true },
  );
  assertEquals(dropped.code, 0, dropped.output);
  assertStringIncludes(
    dropped.output,
    "the snapshot pin was dropped (built from kernelRev k0, not k): run scripts/release-snapshot.ts",
  );
  assertStringIncludes(dropped.output, "pins regenerated and verified");
  const kept = await pinsWrite("exit 0", { steps: {} }, { pinsOnly: true });
  assertEquals(kept.output.includes("the snapshot pin was dropped"), false);
});

Deno.test("a train ends with the reminder to recapture when its state says the pin was dropped", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-reminder-" });
  try {
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    // The train's own ending, from its last report to the end of the file.
    const start = 'say "released: ';
    assertEquals(source.includes(start), true);
    const ending = start + source.split(start).at(-1);
    const run = async (steps: unknown) => {
      const state = join(dir, "state.json");
      await Deno.writeTextFile(state, JSON.stringify({ steps }));
      const result = await command("bash", [
        "-c",
        `set -euo pipefail
say() { printf '==> %s\\n' "$*"; }
source "$1"
state=${JSON.stringify(state)}
train=t image_release=i seal_release_of_train=s
${stepHelpers(source)}
${ending}`,
        "bash",
        join(repoRoot, "scripts/lib/snapshot-pin.sh"),
      ]);
      return new TextDecoder().decode(result.stdout);
    };
    assertStringIncludes(
      await run({ snapshot: { dropped: "built from kernelRev k0, not k" } }),
      "the snapshot pin was dropped (built from kernelRev k0, not k): run scripts/release-snapshot.ts",
    );
    for (const steps of [{}, { snapshot: { dropped: null } }]) {
      assertEquals(
        (await run(steps)).includes("the snapshot pin was dropped"),
        false,
        JSON.stringify(steps),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a train stops when --check-pin gives no verdict, and keeps the pin", async () => {
  const run = await pinsWrite("echo 'error: Uncaught' >&2; exit 1");
  assertEquals(run.code, 1, run.output);
  assertStringIncludes(
    run.output,
    "release-snapshot.ts --check-pin failed (exit 1)",
  );
  assertEquals(run.pins.snapshot, { release: "snapshot-playground-old" });
});

Deno.test("a train whose pin PR is left open still reminds to recapture a dropped pin", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release-left-open-" });
  try {
    const source = await Deno.readTextFile(
      join(repoRoot, "scripts/release-playground.sh"),
    );
    // The script's own question, up to its answer's case.
    const start = 'if [ "$pr_state" != MERGED ]; then';
    assertEquals(source.includes(start), true);
    const question = start + source.split(start)[1].split("  esac")[0] +
      "  esac\nfi\n";
    const state = join(dir, "state.json");
    await Deno.writeTextFile(
      state,
      JSON.stringify({ steps: { snapshot: { dropped: "built from k0" } } }),
    );
    const scriptPath = join(dir, "question.sh");
    await Deno.writeTextFile(
      scriptPath,
      `set -euo pipefail
say() { printf '==> %s\\n' "$*"; }
source ${JSON.stringify(join(repoRoot, "scripts/lib/snapshot-pin.sh"))}
state=${JSON.stringify(state)}
pr_state=OPEN pr_url=https://example.invalid/pull/1
${stepHelpers(source)}
${question}
echo NOT-REACHED
`,
    );
    const result = await new Deno.Command("bash", {
      args: [scriptPath],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      env: fixtureEnv(),
    }).spawn();
    const writer = result.stdin.getWriter();
    await writer.write(new TextEncoder().encode("n\n"));
    await writer.close();
    const out = await result.output();
    const output = new TextDecoder().decode(out.stdout);
    assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    assertStringIncludes(output, "left open: https://example.invalid/pull/1");
    assertStringIncludes(
      output,
      "the snapshot pin was dropped (built from k0): run scripts/release-snapshot.ts",
    );
    assertEquals(output.includes("NOT-REACHED"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** Runs `body` in bash with scripts/lib/python-set.sh sourced, and `curl`
 * answering each yurt-packages package file from `packages` (name ->
 * `version@build` list, `!` for yanked). */
async function pythonSetLib(
  body: string,
  packages: Record<string, string[]> = {},
): Promise<{ code: number; stdout: string }> {
  const dir = await Deno.makeTempDir({ prefix: "python-set-" });
  try {
    const bin = join(dir, "bin");
    await Deno.mkdir(join(dir, "packages"), { recursive: true });
    await Deno.mkdir(bin);
    for (const [name, list] of Object.entries(packages)) {
      await Deno.writeTextFile(
        join(dir, "packages", `${name}.json`),
        JSON.stringify({
          name,
          versions: list.map((r) => {
            const [version, build] = r.replace("!", "").split("@");
            return { version, build, yanked: r.startsWith("!") };
          }),
        }),
      );
    }
    await Deno.writeTextFile(
      join(bin, "curl"),
      `#!/usr/bin/env bash
url=\${!#}
cat ${JSON.stringify(join(dir, "packages"))}/"\${url##*/}"
`,
    );
    await Deno.chmod(join(bin, "curl"), 0o755);
    const result = await command("bash", [
      "-c",
      `set -euo pipefail; source ${
        JSON.stringify(join(repoRoot, "scripts/lib/python-set.sh"))
      }; cd ${JSON.stringify(dir)}; ${body}`,
    ], { env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` } });
    return {
      code: result.code,
      stdout: new TextDecoder().decode(result.stdout).trim(),
    };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const SET_AT = (builds: number[], python = "3.14.7") => ({
  python: builds.map((n) => `${python}@yurt_${n}`),
  numpy: builds.map((n) => `2.5.0@yurt_${n}`),
  pyzmq: builds.map((n) => `26.4.0@yurt_${n}`),
  "jupyter-kernel": builds.map((n) => `0.0.1@yurt_${n}`),
  "python-browser": builds.map((n) => `3.14.7@yurt_${n}`),
  "python-seal": builds.map((n) => `3.14.7@yurt_${n}`),
});

Deno.test("the slim image's python is read from its own pkg installed list", async () => {
  const image = (list?: string) => `
mkdir -p root/var/lib/yurt-pkg root/bin
touch root/bin/busybox
${
    list === undefined
      ? ""
      : `printf ${JSON.stringify(list)} > root/var/lib/yurt-pkg/installed.list`
  }
(cd root && tar -cf - bin var) | zstd -q -o slim.yurtimg
slim_image_python slim.yurtimg`;
  assertEquals(
    (await pythonSetLib(image(
      "ca-certificates\\t2026.9.25\\tyurt_0\\npython\\t3.14.7\\tyurt_0\\n",
    ))).stdout,
    "3.14.7 yurt_0",
  );
  // Today's slim image: a list without python, or (older) none at all.
  assertEquals(
    (await pythonSetLib(image("git\\t2.55.0\\tyurt_0\\n"))).stdout,
    "",
  );
  assertEquals((await pythonSetLib(image())).stdout, "");
  // Not an image at all.
  assertEquals(
    (await pythonSetLib("echo x > bad; slim_image_python bad")).code !== 0,
    true,
  );
});

Deno.test("a train needs a complete live Python set at the slim image's python build, not just the newest", async () => {
  // python at yurt_0 with yurt_0's set still live beside yurt_1's.
  assertEquals(
    (await pythonSetLib("python_set_builds 3.14.7 yurt_0", SET_AT([0, 1])))
      .stdout,
    "yurt_0",
  );
  // Only yurt_1 live: nothing the image can take.
  const newer = { ...SET_AT([1]), numpy: ["2.5.0@yurt_0", "2.5.0@yurt_1"] };
  assertEquals(
    (await pythonSetLib("python_set_builds 3.14.7 yurt_0", newer)).stdout,
    "",
  );
  // yurt_0 live, but with another python version than the image's.
  assertEquals(
    (await pythonSetLib(
      "python_set_builds 3.14.7 yurt_0",
      SET_AT([0], "3.14.8"),
    )).stdout,
    "",
  );
  // No python in the image: every complete build, newest last, as before;
  // a yanked member takes its build out.
  const yanked = {
    ...SET_AT([0, 1, 2]),
    pyzmq: ["26.4.0@yurt_0", "!26.4.0@yurt_1", "26.4.0@yurt_2"],
  };
  assertEquals(
    (await pythonSetLib("python_set_builds", yanked)).stdout,
    "yurt_0\nyurt_2",
  );
});

// ---- one automatic rerun of a failed run ------------------------------------

type RerunJobs = {
  name: string;
  conclusion: string;
  steps: { name: string; conclusion: string }[];
}[];

const hostFailed: RerunJobs = [
  {
    name: "host",
    conclusion: "failure",
    steps: [
      { name: "Inputs are well-formed", conclusion: "success" },
      { name: "Test the host against them", conclusion: "failure" },
    ],
  },
  { name: "publish", conclusion: "skipped", steps: [] },
];

/** A train resumed at [1], whose recorded run (123) the fake `gh` watches:
 * `watch` is the exit status of each successive `gh run watch`; `view` is
 * what `gh run view --json status,conclusion,attempt,jobs` answers. The
 * `gh` logs every call to gh.log and `gh run rerun` bumps the run to
 * attempt 2. */
async function rerunFixture(opts: {
  watch: number[];
  conclusion?: string;
  jobs?: RerunJobs;
  attempt?: number;
  recorded?: unknown[];
}) {
  const dir = await Deno.makeTempDir({ prefix: "release-rerun-" });
  const root = join(dir, "project");
  await Deno.mkdir(join(root, "scripts/lib"), { recursive: true });
  await copyScriptLib(root);
  await writePinnedCli(root);
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const scriptPath = join(root, "scripts/release-playground.sh");
  await Deno.writeTextFile(
    scriptPath,
    `${
      source.split("# [2] the image and the sealable cpython, one run.")[0]
    }\nfi\nprintf 'REACHED_IMAGE_STEP\\n'\n`,
  );
  const train = "playground-2026.09.28-aaaaaaa";
  const sha = "a".repeat(40);
  const stateDir = join(dir, "state/yurt-playground/releases");
  await Deno.mkdir(stateDir, { recursive: true });
  const stateFile = join(stateDir, `${train}.json`);
  await Deno.writeTextFile(
    stateFile,
    JSON.stringify({
      train,
      kernel_sha: sha,
      ports_sha: sha,
      sandbox_sha: sha,
      build_image: true,
      validate: 0,
      steps: {
        kernel_wasm: {
          run_id: 123,
          ...(opts.recorded ? { auto_reruns: opts.recorded } : {}),
        },
        native: { ref: "main" },
      },
    }),
  );
  const bin = join(dir, "bin");
  await Deno.mkdir(bin);
  const log = join(dir, "gh.log");
  const view = JSON.stringify({
    status: "completed",
    conclusion: opts.conclusion ?? "failure",
    attempt: opts.attempt ?? 1,
    jobs: opts.jobs ?? hostFailed,
  });
  await Deno.writeTextFile(join(dir, "view.json"), view);
  await Deno.writeTextFile(join(dir, "watch"), opts.watch.join("\n") + "\n");
  await Deno.writeTextFile(
    join(bin, "gh"),
    `#!/bin/bash
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  "auth status") exit 0;;
  "run view 123 --repo "*"--jq .attempt")
    # The rerun registers a few polls late: attempt 1, 1, then 2.
    if [ -e "${dir}/rerun" ]; then
      n=$(cat "${dir}/polls" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/polls"
      [ "$n" -ge 2 ] && echo 2 || echo 1
    else echo 1; fi;;
  "run view 123 --repo "*"--json jobs --jq "*) echo '["host"]';;
  "run view 123 --repo "*"--json status,conclusion --jq "*) echo "in_progress/";;
  "run view 123 --repo "*) cat "${dir}/view.json";;
  "run rerun "*) touch "${dir}/rerun";;
  "run watch "*)
    next=$(head -1 "${dir}/watch"); sed -i.bak 1d "${dir}/watch"; exit "\${next:-0}";;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
  );
  await Deno.chmod(join(bin, "gh"), 0o755);
  const result = await command(
    "bash",
    [scriptPath, "--resume", "--train", train],
    {
      env: {
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        XDG_STATE_HOME: join(dir, "state"),
        YURT_KERNEL_ROOT: join(dir, "missing-kernel-checkout"),
        YURT_RERUN_POLL_SECONDS: "0",
      },
    },
  );
  const calls = (await Deno.readTextFile(log)).split("\n").filter((l) => l);
  return {
    code: result.code,
    output: new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr),
    reruns: calls.filter((c) => c.startsWith("run rerun")),
    polls: calls.filter((c) => c.endsWith("--jq .attempt")).length,
    watches: calls.filter((c) => c.startsWith("run watch")),
    step: JSON.parse(await Deno.readTextFile(stateFile)).steps
      .kernel_wasm as {
        conclusion: string;
        auto_reruns: {
          run_id: number;
          attempt: number;
          failed_jobs: string[];
        }[];
      },
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}

Deno.test("a failed run is rerun once automatically and the train continues when it passes", async () => {
  const f = await rerunFixture({ watch: [1, 0] });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "REACHED_IMAGE_STEP");
    assertStringIncludes(f.output, "AUTOMATIC RERUN");
    assertEquals(f.reruns, [
      "run rerun 123 --repo YurtOS/yurt-sandbox --failed",
    ]);
    assertEquals(f.watches.length, 2);
    // The new attempt was polled for (1, 1, 2), not assumed.
    assertEquals(f.polls, 3);
    assertEquals(f.step.conclusion, "success");
    assertEquals(f.step.auto_reruns.length, 1);
    assertEquals(f.step.auto_reruns[0].run_id, 123);
    assertEquals(f.step.auto_reruns[0].attempt, 1);
    assertEquals(f.step.auto_reruns[0].failed_jobs, ["host"]);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a run that fails again after its rerun stops the train with both attempts' URLs", async () => {
  const f = await rerunFixture({ watch: [1, 1] });
  try {
    assertEquals(f.code, 1, f.output);
    assertEquals(f.reruns.length, 1);
    assertEquals(f.output.includes("REACHED_IMAGE_STEP"), false, f.output);
    assertStringIncludes(f.output, "runs/123/attempts/1");
    assertStringIncludes(f.output, "runs/123/attempts/2");
    assertEquals(f.step.conclusion, "failure");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a deterministic refusal, a cancelled run and a startup failure are not rerun", async () => {
  // Every step name the script treats as a refusal (a real step of the
  // release workflows, or the kernel tier gate).
  const refusalSteps = [
    "Inputs are well-formed",
    "Is this run trusted? (refuses an untrusted commit on main)",
    "The ports checkout is the requested commit",
    "The checkouts are the requested commits",
    "Resolve the kernel-v* release",
    "Download yurt_kernel.wasm from that release",
    "Fetch the kernel wasm and playground image of this train",
    "Fetch the playground image of this train",
    "Fetch the pinned yurt CLI packages",
    "Fetch the pinned playground image",
    "Install the yurt CLI the image is smoked with",
    "The packages carry the precompiled set",
    "Require the full CI tier on the kernel commit",
    // release-snapshots.yml: a wrong train or a missing REPO_READ_TOKEN.
    "Read pins",
  ];
  const cases: Parameters<typeof rerunFixture>[0][] = refusalSteps.map((
    name,
  ) => ({
    watch: [1],
    jobs: [{
      name: "check",
      conclusion: "failure",
      steps: [{ name, conclusion: "failure" }],
    }],
  }));
  cases.push(
    { watch: [1], conclusion: "cancelled" },
    { watch: [1], conclusion: "startup_failure" },
  );
  for (const opts of cases) {
    const f = await rerunFixture(opts);
    try {
      assertEquals(f.code, 1, f.output);
      assertEquals(f.reruns, [], f.output);
      assertStringIncludes(f.output, "Not rerun automatically");
      assertStringIncludes(f.output, "fix it, then");
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("--resume does not rerun a run that was already rerun automatically", async () => {
  const recorded = [{ run_id: 123, attempt: 1, failed_jobs: ["host"] }];
  // The rerun is recorded before it starts, so a train killed mid-rerun
  // resumes into the rerun's result and must not rerun it again.
  const f = await rerunFixture({ watch: [1], recorded });
  try {
    assertEquals(f.code, 1, f.output);
    assertEquals(f.reruns, [], f.output);
    assertStringIncludes(f.output, "already rerun automatically");
  } finally {
    await f.cleanup();
  }
  // A person's rerun (attempt 2) counts too.
  const byHand = await rerunFixture({ watch: [1], attempt: 2 });
  try {
    assertEquals(byHand.code, 1, byHand.output);
    assertEquals(byHand.reruns, [], byHand.output);
  } finally {
    await byHand.cleanup();
  }
});

Deno.test("a run that failed after a publish job started is not rerun", async () => {
  const afterPublish: RerunJobs = [
    { name: "build", conclusion: "success", steps: [] },
    {
      name: "publish",
      conclusion: "failure",
      steps: [
        { name: "Publish kernel-wasm-x", conclusion: "success" },
        { name: "Summarize", conclusion: "failure" },
      ],
    },
  ];
  // A publish job that ran, and, with a differently named job, a Publish
  // step that succeeded.
  const namedOther: RerunJobs = [{
    name: "ship",
    conclusion: "failure",
    steps: [
      { name: "Publish desktop-x", conclusion: "success" },
      { name: "Announce", conclusion: "failure" },
    ],
  }];
  for (const jobs of [afterPublish, namedOther]) {
    const f = await rerunFixture({ watch: [1], jobs });
    try {
      assertEquals(f.code, 1, f.output);
      assertEquals(f.reruns, [], f.output);
      assertStringIncludes(f.output, "could publish twice");
    } finally {
      await f.cleanup();
    }
  }
});

/** The pin PR's checks wait, cut out of the script and run against a fake
 * `gh`: `watch` is the exit status of each `gh pr checks --watch`;
 * `buckets` the bucket of each check, check i being a job of run 7 + i.
 * Like GitHub, the fake refuses `gh run rerun` of a run that was not
 * waited for with `gh run watch` (still running when --fail-fast returned),
 * and a rerun registers as attempt 2 only after a few polls. */
async function prChecksFixture(
  opts: {
    watch: number[];
    buckets: string[];
    /** auto_reruns already in the state file. */
    recorded?: { run_id: number; head_sha: string }[];
    /** Run ids a person already reran (attempt 2). */
    humanRerun?: number[];
    /** `gh run rerun` is refused by the API. */
    rerunRefused?: boolean;
    /** After a rerun, the PR's check list keeps showing attempt 1's failure
     * for this many more looks (the lag of the PR's check list). */
    staleLooks?: number;
    /** After a rerun, this many looks at the check list fail (a gh error). */
    errorLooks?: number;
  },
) {
  const dir = await Deno.makeTempDir({ prefix: "release-pr-rerun-" });
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const functions = source.split(
    "# ---- one automatic rerun of a failed run",
  )[1]
    .split("# ---- dispatch + watch one workflow")[0]
    .replace(/^[^\n]*\n/, "");
  const block = source.split('say "waiting for the checks on $pr_url"')[1]
    .split("  gh pr merge")[0];
  const stateFile = join(dir, "state.json");
  await Deno.writeTextFile(
    stateFile,
    JSON.stringify({
      steps: opts.recorded ? { pins_pr: { auto_reruns: opts.recorded } } : {},
    }),
  );
  await Deno.writeTextFile(
    join(dir, "run.sh"),
    `set -euo pipefail
say() { printf '==> %s\\n' "$*" >&2; }
die() { echo "release-playground: $*" >&2; exit 1; }
resume_command() { echo RESUME; }
state=${JSON.stringify(stateFile)}
pr_url=https://github.com/YurtOS/yurt-playground/pull/9
${functions}
if true; then
${block}
fi
printf 'MERGE_REACHED\\n'
`,
  );
  const log = join(dir, "gh.log");
  await Deno.writeTextFile(join(dir, "watch"), opts.watch.join("\n") + "\n");
  // The check list as `gh pr checks --json` prints it: a rerun check shows
  // attempt 1's bucket for staleLooks more looks, then passes.
  const checkLines = opts.buckets.map((bucket, i) => {
    const id = 7 + i;
    const entry = (b: string) =>
      JSON.stringify({
        name: `check ${i}`,
        bucket: b,
        link:
          `https://github.com/YurtOS/yurt-playground/actions/runs/${id}/job/1`,
      });
    return `  if [ -e "${dir}/rerun-${id}" ]; then
    n=$(cat "${dir}/looks-${id}" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/looks-${id}"
    if [ "$n" -lt ${opts.staleLooks ?? 0} ]; then echo '${
      entry(bucket)
    }'; else echo '${entry("pass")}'; fi
  else echo '${entry(bucket)}'; fi`;
  });
  const checksScript = `checks_json() {
  {
${checkLines.join("\n")}
  } | jq -s .
}`;
  const human = (opts.humanRerun ?? []).join(" ");
  const bin = join(dir, "bin");
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    join(bin, "gh"),
    `#!/bin/bash
printf '%s\\n' "$*" >> "${log}"
${checksScript}
case "$*" in
  "pr view "*"--json headRefOid"*) echo headsha1;;
  *"--json name,bucket,link"*)
    if ls "${dir}"/rerun-* >/dev/null 2>&1; then
      e=$(cat "${dir}/errs" 2>/dev/null || echo 0)
      if [ "$e" -lt ${
      opts.errorLooks ?? 0
    } ]; then echo $((e + 1)) > "${dir}/errs"; echo "gh: HTTP 502" >&2; exit 1; fi
    fi
    checks_json;;
  "pr checks"*)
    next=$(head -1 "${dir}/watch"); sed -i.bak 1d "${dir}/watch"; exit "\${next:-0}";;
  "run watch "*) touch "${dir}/done-$3";;
  "run view "*"--json attempt"*)
    id=$3
    if [ -e "${dir}/rerun-$id" ]; then
      n=$(cat "${dir}/polls-$id" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/polls-$id"
      [ "$n" -ge 2 ] && echo 2 || echo 1
    elif echo " ${human} " | grep -q " $id "; then echo 2
    else echo 1; fi;;
  "run rerun "*)
    ${opts.rerunRefused ? 'echo "refused" >&2; exit 1' : ""}
    [ -e "${dir}/done-$3" ] || { echo "run $3 is still running" >&2; exit 1; }
    touch "${dir}/rerun-$3";;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
  );
  await Deno.chmod(join(bin, "gh"), 0o755);
  const result = await command("bash", [join(dir, "run.sh")], {
    env: {
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      YURT_RERUN_POLL_SECONDS: "0",
    },
  });
  const calls = (await Deno.readTextFile(log).catch(() => ""))
    .split("\n").filter((l) => l);
  return {
    code: result.code,
    output: new TextDecoder().decode(result.stdout) +
      new TextDecoder().decode(result.stderr),
    calls,
    reruns: calls.filter((c) => c.startsWith("run rerun")),
    state: JSON.parse(await Deno.readTextFile(stateFile)),
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}

Deno.test("the pin PR's failed checks are rerun once, after every run of the PR completed, then the merge goes ahead", async () => {
  // Check 1 is a run still going when --fail-fast returned.
  const f = await prChecksFixture({
    watch: [1, 0],
    buckets: ["fail", "pending", "pass"],
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "MERGE_REACHED");
    assertEquals(f.reruns, [
      "run rerun 7 --repo YurtOS/yurt-playground --failed",
    ]);
    // The wait comes first, then the rerun, then the attempt is polled for.
    const at = (prefix: string) =>
      f.calls.findIndex((c) => c.startsWith(prefix));
    assertEquals(at("run watch 7") < at("run rerun 7"), true, f.output);
    assertEquals(at("run watch 8") < at("run rerun 7"), true, f.output);
    assertEquals(
      f.calls.filter((c) => c.startsWith("run view 7") && c.includes("attempt"))
        .length >= 4,
      true,
      f.calls.join("\n"),
    );
    assertEquals(f.state.steps.pins_pr.auto_reruns[0].run_id, 7);
    assertEquals(f.state.steps.pins_pr.auto_reruns[0].head_sha, "headsha1");
  } finally {
    await f.cleanup();
  }
});

Deno.test("the pin PR's checks stop after one rerun, and never rerun a cancelled check", async () => {
  const twice = await prChecksFixture({ watch: [1, 1], buckets: ["fail"] });
  try {
    assertEquals(twice.code, 1, twice.output);
    assertEquals(twice.reruns.length, 1);
    assertStringIncludes(twice.output, "again after the automatic rerun");
  } finally {
    await twice.cleanup();
  }
  const cancelled = await prChecksFixture({
    watch: [1],
    buckets: ["fail", "cancel"],
  });
  try {
    assertEquals(cancelled.code, 1, cancelled.output);
    assertEquals(cancelled.reruns, []);
  } finally {
    await cancelled.cleanup();
  }
});

Deno.test("the pin PR's rerun is kept per head commit and run, and a person's rerun counts", async () => {
  // Already rerun at this head commit: stop.
  const same = await prChecksFixture({
    watch: [1],
    buckets: ["fail"],
    recorded: [{ run_id: 7, head_sha: "headsha1" }],
  });
  try {
    assertEquals(same.code, 1, same.output);
    assertEquals(same.reruns, []);
    assertStringIncludes(same.output, "already rerun automatically");
  } finally {
    await same.cleanup();
  }
  // One failed check was already rerun, another was not: nothing is rerun,
  // since the first stays red whatever happens to the second.
  const mixed = await prChecksFixture({
    watch: [1],
    buckets: ["fail", "fail"],
    recorded: [{ run_id: 7, head_sha: "headsha1" }],
  });
  try {
    assertEquals(mixed.code, 1, mixed.output);
    assertEquals(mixed.reruns, []);
    assertStringIncludes(
      mixed.output,
      "Not rerun automatically: run 7 already rerun",
    );
  } finally {
    await mixed.cleanup();
  }
  // The rerun was for an earlier commit's checks: this commit gets its own.
  const newer = await prChecksFixture({
    watch: [1, 0],
    buckets: ["fail"],
    recorded: [{ run_id: 7, head_sha: "older-head" }],
  });
  try {
    assertEquals(newer.code, 0, newer.output);
    assertEquals(newer.reruns.length, 1);
    assertEquals(newer.state.steps.pins_pr.auto_reruns.length, 2);
  } finally {
    await newer.cleanup();
  }
  // A person already reran it (attempt 2).
  const byHand = await prChecksFixture({
    watch: [1],
    buckets: ["fail"],
    humanRerun: [7],
  });
  try {
    assertEquals(byHand.code, 1, byHand.output);
    assertEquals(byHand.reruns, []);
    assertStringIncludes(byHand.output, "past attempt 1");
  } finally {
    await byHand.cleanup();
  }
});

Deno.test("a rerun the API refuses is not recorded, so a --resume can try again", async () => {
  const f = await prChecksFixture({
    watch: [1],
    buckets: ["fail"],
    rerunRefused: true,
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "nothing recorded");
    assertEquals(f.state.steps.pins_pr, undefined);
  } finally {
    await f.cleanup();
  }
});

// Reuse of the previous train's kernel wasm, host and CLI (option 7 of the
// release-time report): pins.json holds the build this train would make.
const reusedReleases = [
  "kernel-wasm-prev",
  "desktop-host-prev",
  "yurt-cli-pinned",
];
const noRev = "0".repeat(40);
/** pins.json of the previous full train; `over` replaces a rev. */
function previousTrainPins(
  over: {
    kernel?: string;
    sandbox?: string;
    hostKernel?: string;
    ports?: string;
    train?: string;
    /** desktopHost.testedImage: the default is this train's image
     * identity; null leaves it out (a pin from before the record). */
    tested?: string | null;
  } = {},
) {
  return (shas: Record<string, { main: string; pr: string }>) => ({
    train: over.train ?? "playground-2026.01.01-bbbbbbb",
    kernelWasm: {
      rev: over.kernel ?? shas.kernel.main,
      releaseRepo: "YurtOS/yurt-sandbox",
      release: "kernel-wasm-prev",
    },
    image: {
      rev: over.ports ?? shas.ports.main,
      releaseRepo: "YurtOS/yurt-ports",
      release: "playground-image-pinned",
    },
    desktopHost: {
      rev: over.sandbox ?? shas.sandbox.main,
      kernelRev: over.hostKernel ?? shas.kernel.main,
      train: "playground-2026.01.01-bbbbbbb",
      releaseRepo: "YurtOS/yurt-sandbox",
      release: "desktop-host-prev",
      ...(over.tested === null ? {} : {
        testedImage: over.tested ?? imageIdentity(shas.ports.main),
      }),
    },
    yurtCli: { ...pinnedCli, rev: over.sandbox ?? shas.sandbox.main },
  });
}
async function reuseTrain(
  over: Parameters<typeof previousTrainPins>[0] = {},
  extra: Partial<Parameters<typeof imageStepFixture>[0]> = {},
) {
  return await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    stopAtPins: true,
    pins: previousTrainPins(over),
    releases: reusedReleases,
    ...extra,
  });
}
const dispatched = (f: { dispatches: string[] }, workflow: string) =>
  f.dispatches.some((d) => d.includes(workflow));

Deno.test("a train with the pinned kernel and sandbox revs dispatches neither [1] nor [3], and pins the previous releases", async () => {
  const f = await reuseTrain();
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), false, f.output);
    assertEquals(dispatched(f, "release-native.yml"), false, f.output);
    // [2] is the train's own and still builds.
    assertEquals(dispatched(f, "release-playground-image.yml"), true);
    // The kernel-v* tag is not even looked up: nothing waits for it.
    assertEquals(
      f.calls.some((c) => c.includes("releases/tags/kernel-v")),
      false,
    );
    assertStringIncludes(
      f.output,
      "PINS_REUSE kernel=YurtOS/yurt-sandbox@kernel-wasm-prev host=YurtOS/yurt-sandbox@desktop-host-prev",
    );
    assertStringIncludes(
      f.output,
      "PINS_CLI=YurtOS/yurt-sandbox@yurt-cli-pinned",
    );
    assertEquals(f.state.reuse, {
      kernel_wasm: "YurtOS/yurt-sandbox@kernel-wasm-prev",
      desktop_host: "YurtOS/yurt-sandbox@desktop-host-prev",
      yurt_cli: "YurtOS/yurt-sandbox@yurt-cli-pinned",
    });
    assertEquals(f.state.steps.kernel_wasm, {
      conclusion: "success",
      reused: true,
    });
    assertEquals(f.state.steps.native.reused, true);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a train whose kernel rev is not the pinned one builds [1] and [3] as before", async () => {
  const f = await reuseTrain({ kernel: noRev });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), true, f.output);
    assertEquals(dispatched(f, "release-native.yml"), true, f.output);
    assertEquals(f.state.reuse, undefined);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a changed sandbox rev builds [3] but reuses [1]", async () => {
  const f = await reuseTrain({ sandbox: noRev });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), false, f.output);
    assertEquals(dispatched(f, "release-native.yml"), true, f.output);
    assertEquals(
      f.state.reuse.kernel_wasm,
      "YurtOS/yurt-sandbox@kernel-wasm-prev",
    );
    assertEquals(f.state.reuse.desktop_host, undefined);
    // [3] tests against the train's kernel wasm: the previous release.
    assertStringIncludes(
      f.dispatches.find((d) => d.includes("release-native.yml"))!,
      "-f kernel_wasm_release=kernel-wasm-prev",
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a host built for another kernel, or a new ports rev, builds [3] (the image it smokes against changed)", async () => {
  for (const over of [{ hostKernel: noRev }, { ports: noRev }]) {
    const f = await reuseTrain(over);
    try {
      assertEquals(f.code, 0, f.output);
      assertEquals(dispatched(f, "release-kernel-wasm.yml"), false);
      assertEquals(
        dispatched(f, "release-native.yml"),
        true,
        JSON.stringify(over),
      );
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("--rebuild-native builds [1] and [3] although the pins hold them", async () => {
  const f = await reuseTrain({}, { extraArgs: ["--rebuild-native"] });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), true, f.output);
    assertEquals(dispatched(f, "release-native.yml"), true, f.output);
    assertEquals(f.state.reuse, undefined);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a pinned release that no longer exists is built, not reused", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    stopAtPins: true,
    pins: previousTrainPins(),
    releases: ["desktop-host-prev", "yurt-cli-pinned"],
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), true, f.output);
    assertEquals(dispatched(f, "release-native.yml"), true, f.output);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a rehearsal never reuses: it exists to build", async () => {
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    stopAtPins: true,
    pins: previousTrainPins(),
    releases: reusedReleases,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), true, f.output);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a resumed train keeps its recorded reuse: no dispatch of [1] or [3]", async () => {
  // The state file records the reuse; the fixture's default pins name
  // none of the releases.
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    stopAtPins: true,
    stateReuse: {
      kernel_wasm: "YurtOS/yurt-sandbox@kernel-wasm-prev",
      desktop_host: "YurtOS/yurt-sandbox@desktop-host-prev",
      yurt_cli: "YurtOS/yurt-sandbox@yurt-cli-pinned",
    },
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), false, f.output);
    assertEquals(dispatched(f, "release-native.yml"), false, f.output);
    assertEquals(dispatched(f, "release-playground-image.yml"), true);
    assertStringIncludes(
      f.output,
      "PINS_REUSE kernel=YurtOS/yurt-sandbox@kernel-wasm-prev host=YurtOS/yurt-sandbox@desktop-host-prev",
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a derived label skips one already pinned, since a reused kernel wasm leaves no kernel-wasm-<train> behind", async () => {
  const f = await imageStepFixture({
    validate: 0,
    ports: "main",
    kernel: "main",
    fresh: true,
    stopAtPins: true,
    noTrain: true,
    pins: (shas) =>
      previousTrainPins({
        train: `playground-${today}-${shas.kernel.main.slice(0, 7)}`,
      })(shas),
    releases: reusedReleases,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, `-${f.shas.kernel.main.slice(0, 7)}.2`);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a derived rehearsal label ends in its start second, and its resume command names it", async () => {
  const before = Math.floor(Date.now() / 1000);
  const f = await imageStepFixture({
    validate: 1,
    ports: "main",
    kernel: "main",
    fresh: true,
    noTrain: true,
    failKernelRun: true,
  });
  try {
    assertEquals(f.code, 1, f.output);
    const label = f.output.match(/train {3}(playground-\S+)-validate /)?.[1] ??
      "";
    const epoch = Number(
      label.match(
        new RegExp(
          `^playground-[0-9.]{10}-${f.shas.kernel.main.slice(0, 7)}\\.(\\d+)$`,
        ),
      )?.[1],
    );
    assertEquals(
      epoch >= before && epoch <= Date.now() / 1000,
      true,
      f.output,
    );
    assertEquals(f.dispatches.length, 1, f.calls.join("\n"));
    assertStringIncludes(f.dispatches[0], `-f train=${label}-validate`);
    assertStringIncludes(
      f.output,
      `scripts/release-playground.sh --resume --train ${label} --validate`,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("[3] builds, [1] stays reused, when the pinned host cannot be trusted as current", async () => {
  const cases: [string, Partial<Parameters<typeof imageStepFixture>[0]>][] = [
    ["workflow changed", { workflowChange: "workflow" }],
    ["composite action changed", { workflowChange: "action" }],
    ["API error", { workflowChange: "error" }],
    ["host asset missing", {
      missingAssets: ["yurt-desktop-host-aarch64-apple-darwin.tar.gz.sha256"],
    }],
    ["CLI asset missing", { missingAssets: ["yurt_0.1.0+pinned_amd64.deb"] }],
    ["host release is a draft", { drafts: ["desktop-host-prev"] }],
    ["--image-release", {
      imageRelease: "playground-image-pinned",
      extraArgs: [],
    }],
  ];
  for (const [name, extra] of cases) {
    const f = await reuseTrain({}, extra);
    try {
      assertEquals(f.code, 0, `${name}: ${f.output}`);
      assertEquals(dispatched(f, "release-kernel-wasm.yml"), false, name);
      assertEquals(dispatched(f, "release-native.yml"), true, name);
      assertEquals(f.state.reuse.desktop_host, undefined, name);
      assertEquals(typeof f.state.reuse.native_built_because, "string", name);
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("[1] builds when the kernel release is a draft or lacks its sidecar", async () => {
  for (
    const extra of [
      { drafts: ["kernel-wasm-prev"] },
      { missingAssets: ["kernel-wasm.wasm.sha256"] },
    ]
  ) {
    const f = await reuseTrain({}, extra);
    try {
      assertEquals(f.code, 0, f.output);
      assertEquals(dispatched(f, "release-kernel-wasm.yml"), true);
      assertEquals(dispatched(f, "release-native.yml"), true);
    } finally {
      await f.cleanup();
    }
  }
});

/** [4]'s snapshot step (capture_snapshots_in_ci) run on a project whose
 * origin has the pins branch `release/<train>` with `pins`, a `gh` that
 * logs its calls and serves the snapshot-pins artifact, and a `deno` that
 * answers --check-pin with `checkExit`. */
async function snapshotStep(
  pins: Record<string, unknown>,
  opts: {
    checkExit?: number;
    state?: unknown;
    /** The origin refuses the first push, having moved the branch. */
    rejectFirstPush?: boolean;
    /** The pins branch's artifacts/pins.json, verbatim (replaces `pins`). */
    rawPins?: string;
    /** The first run's watch fails after a leg published its release. */
    failFirstWatch?: boolean;
    /** Only this kind's --check-pin answers `checkExit`; the others pass. */
    checkExitKind?: string;
  } = {},
) {
  const dir = await Deno.makeTempDir({ prefix: "release-snapshot-step-" });
  const train = "playground-2026.11.29-abcdef0";
  const branch = `release/${train}`;
  const author = ["-c", "user.name=Test", "-c", "user.email=t@example.invalid"];
  const origin = join(dir, "origin.git");
  await command("git", ["init", "-q", "--bare", origin]);
  const root = join(dir, "work", "project");
  await Deno.mkdir(join(root, "artifacts"), { recursive: true });
  await command("git", ["init", "-q", "-b", "main", root]);
  await Deno.writeTextFile(
    join(root, "artifacts/pins.json"),
    opts.rawPins ?? JSON.stringify({ train, ...pins }, null, 2),
  );
  // Not a "*.md" literal: tests that read Markdown run only in the checks
  // job (tests/ci_docs_only_test.ts); this fixture's file is made here.
  const readme = join(root, ["README", "md"].join("."));
  await Deno.writeTextFile(readme, "# project\n");
  await git(root, "add", "artifacts/pins.json", readme);
  await git(root, ...author, "commit", "-qm", "pins");
  // The real commit hook boots the pinned blobs: not in git, so the step has
  // to put them in the worktree it commits in.
  await Deno.writeTextFile(join(root, "artifacts/playground.yurtimg"), "img");
  await Deno.mkdir(join(root, "artifacts/image-chunks"));
  const preCommit = join(root, ".git/hooks/pre-commit");
  await Deno.mkdir(join(root, ".git/hooks"), { recursive: true });
  await Deno.writeTextFile(
    preCommit,
    "#!/bin/sh\ntest -s artifacts/playground.yurtimg && test -d artifacts/image-chunks\n",
  );
  await Deno.chmod(preCommit, 0o755);
  await git(root, "remote", "add", "origin", origin);
  await git(root, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
  const head = await git(root, "rev-parse", "HEAD");

  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const dispatch = source.split("# ---- one automatic rerun of a failed run")[1]
    .split("# A rehearsal publishes too")[0].replace(/^[^\n]*\n/, "");
  const step = source.split("# ---- the train's snapshots, captured in CI")[1]
    .split("# [4] the pin PR, merged on a yes")[0].replace(/^[^\n]*\n/, "");
  const state = join(dir, "state.json");
  await Deno.writeTextFile(
    state,
    JSON.stringify(opts.state ?? { steps: { snapshot: { dropped: "old" } } }),
  );
  const entry = (key: string) => ({
    releaseRepo: "YurtOS/yurt-playground",
    release: `snapshot-${key}-${train}`,
    sha256: "c".repeat(64),
    size: 1,
  });
  const artifact = join(dir, "artifact.json");
  await Deno.writeTextFile(
    artifact,
    JSON.stringify(Object.fromEntries(
      [
        "snapshot",
        "tabletSnapshot",
        "goSnapshot",
        "playwrightSnapshot",
        "notebookSnapshot",
      ].map((
        k,
      ) => [k, entry(k)]),
    )),
  );
  const log = join(dir, "calls.log");
  const bin = join(dir, "bin");
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    join(bin, "gh"),
    `#!/bin/bash
printf 'gh %s\\n' "$*" >> "${log}"
case "$*" in
  "workflow run"*) rm -f "${dir}/failed";;
  "run list"*) echo 77;;
  "run watch"*)
    if [ ${
      opts.failFirstWatch ? 1 : 0
    } = 1 ] && [ ! -e "${dir}/failed-once" ]; then
      touch "${dir}/failed" "${dir}/failed-once"; exit 1
    fi;;
  "run view 77 "*"--json status,conclusion,attempt,jobs")
    echo '{"status":"completed","conclusion":"failure","attempt":1,"jobs":[{"name":"capture go","conclusion":"failure","steps":[{"name":"Capture the go snapshot","conclusion":"failure"}]}]}';;
  "api repos/YurtOS/yurt-playground/releases"*) echo "snapshot-go-${train}";;
  "run view"*) [ -e "${dir}/failed" ] && echo completed/failure || echo completed/success;;
  "run download"*) cp "${artifact}" "$(echo "$*" | sed 's/.* -D //')/snapshot-pins.json";;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
  );
  await Deno.writeTextFile(join(dir, "deno-exit"), `${opts.checkExit ?? 0}`);
  await Deno.writeTextFile(
    join(bin, "deno"),
    `#!/bin/bash
printf 'deno %s\\n' "$*" >> "${log}"
# The README's snapshot table: the real script rewrites README.md.
case "$*" in *scripts/snapshot-table.ts*) echo "table of $(git rev-parse --short HEAD)" >> README.md; exit 0;; esac
code=$(cat "${dir}/deno-exit")
case "$*" in *"${
      opts.checkExitKind ? `--kind ${opts.checkExitKind}` : ""
    }"*) ;; *) code=0;; esac
[ "$code" = 0 ] || echo "snapshot pin refused: built from k0"
exit "$code"
`,
  );
  if (opts.rejectFirstPush) {
    const hook = join(origin, "hooks/pre-receive");
    await Deno.writeTextFile(
      hook,
      `#!/bin/sh
# The push's objects are quarantined and dropped on a refusal: write ours
# to the repository itself.
unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
c="${dir}/rejected"
[ -e "$c" ] && exit 0
touch "$c"
cur=$(git rev-parse refs/heads/${branch})
blob=$(echo moved | git hash-object -w --stdin)
tree=$( { git ls-tree "$cur^{tree}"; printf '100644 blob %s\\tmoved.txt\\n' "$blob"; } | git mktree)
new=$(GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@x git commit-tree "$tree" -p "$cur" -m moved)
git update-ref refs/heads/${branch} "$new"
exit 1
`,
    );
    await Deno.chmod(hook, 0o755);
  }
  await Deno.chmod(join(bin, "gh"), 0o755);
  await Deno.chmod(join(bin, "deno"), 0o755);
  await Deno.writeTextFile(
    join(dir, "run.sh"),
    `set -euo pipefail
say() { printf '==> %s\\n' "$*" >&2; }
die() { echo "release-playground: $*" >&2; exit 1; }
resume_command() { echo RESUME; }
root=${JSON.stringify(root)}
train=${JSON.stringify(train)}
state=${JSON.stringify(state)}
source ${JSON.stringify(join(repoRoot, "scripts/lib/snapshot-pin.sh"))}
${stepHelpers(source)}
${dispatch}
${step}
capture_snapshots_in_ci ${JSON.stringify(branch)}
echo DONE
`,
  );
  const run = async () => {
    const result = await command("bash", [join(dir, "run.sh")], {
      env: {
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        // The script commits in a worktree; CI has no git identity.
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    });
    return {
      code: result.code,
      output: new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr),
    };
  };
  const first = await run();
  const calls = async () =>
    (await Deno.readTextFile(log).catch(() => ""))
      .split("\n").filter((l) => l);
  return {
    ...first,
    calls: await calls(),
    allCalls: calls,
    run,
    setCheckExit: (code: number) =>
      Deno.writeTextFile(join(dir, "deno-exit"), `${code}`),
    worktrees: () => git(root, "worktree", "list"),
    leftovers: async () => {
      const names: string[] = [];
      for await (const e of Deno.readDir(join(dir, "work"))) {
        names.push(e.name);
      }
      return names.filter((n) => n.startsWith(".snapshot-pins"));
    },
    train,
    head,
    pinsOnBranch: async () =>
      JSON.parse(await git(origin, "show", `${branch}:artifacts/pins.json`)),
    commits: () => git(origin, "rev-list", "--count", branch),
    readme: () => git(origin, "show", `${branch}:README.md`),
    hasFile: (name: string) =>
      git(origin, "ls-tree", "--name-only", branch).then((o) =>
        o.split("\n").includes(name)
      ),
    state: async () => JSON.parse(await Deno.readTextFile(state)),
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}

const heldPin = { release: "snapshot-old", sha256: "d".repeat(64) };

Deno.test("the train dispatches release-snapshots.yml for the pins branch head when a snapshot pin is missing, and pushes the merged entries", async () => {
  const f = await snapshotStep({ snapshot: heldPin });
  try {
    assertEquals(f.code, 0, f.output);
    const dispatch = f.calls.filter((c) => c.startsWith("gh workflow run"));
    assertEquals(dispatch.length, 1, f.calls.join("\n"));
    assertStringIncludes(dispatch[0], "release-snapshots.yml");
    assertStringIncludes(dispatch[0], `playground_sha=${f.head}`);
    assertStringIncludes(dispatch[0], `train=${f.train}`);
    assertStringIncludes(dispatch[0], "publish=true");
    assertStringIncludes(dispatch[0], "--ref main");
    assertEquals(
      f.calls.some((c) =>
        c.startsWith("gh run download 77") && c.includes("-n snapshot-pins")
      ),
      true,
    );
    // Each of the five entries was checked by kind.
    assertEquals(
      f.calls.filter((c) => c.startsWith("deno") && c.includes("--check-pin"))
        .length,
      5,
    );
    const pins = await f.pinsOnBranch();
    assertEquals(pins.train, f.train);
    for (
      const key of [
        "snapshot",
        "tabletSnapshot",
        "goSnapshot",
        "playwrightSnapshot",
        "notebookSnapshot",
      ]
    ) assertEquals(pins[key].release, `snapshot-${key}-${f.train}`);
    assertEquals(await f.commits(), "2");
    // The README's snapshot table is regenerated in the same commit, so
    // tests/snapshot_table_test.ts does not fail on the captured pins.
    assertEquals(
      f.calls.filter((c) => c === "deno run -A scripts/snapshot-table.ts")
        .length,
      1,
    );
    assertStringIncludes(await f.readme(), "table of ");
    assertEquals((await f.state()).steps.snapshot.dropped, null);
    assertEquals((await f.state()).steps.snapshots.run_id, 77);
  } finally {
    await f.cleanup();
  }
});

Deno.test("the pins commit carries the regenerated README snapshot table", async () => {
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const pinsCommit = source.split('checkout -q -B "$branch"')[1]
    .split('git -C "$root" commit -q')[0];
  const table = pinsCommit.indexOf("scripts/snapshot-table.ts");
  const add = pinsCommit.indexOf("add artifacts/pins.json README.md");
  assertEquals(table > 0 && add > table, true, pinsCommit);
});

Deno.test("the train dispatches no snapshot capture when the pins keep all five snapshots", async () => {
  const f = await snapshotStep({
    snapshot: heldPin,
    tabletSnapshot: heldPin,
    goSnapshot: heldPin,
    playwrightSnapshot: heldPin,
    notebookSnapshot: heldPin,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "no snapshot capture dispatched");
    assertEquals(f.calls.filter((c) => c.startsWith("gh ")), []);
    assertEquals(await f.commits(), "1");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a dropped Rust pin, which no train captures, keeps its reminder past the other five", async () => {
  const five = {
    snapshot: heldPin,
    tabletSnapshot: heldPin,
    goSnapshot: heldPin,
    playwrightSnapshot: heldPin,
    notebookSnapshot: heldPin,
  };
  const rust = "rustSnapshot: built from kernelRev k0, not k";
  const state = {
    steps: {
      snapshot: {
        dropped: `built from k0\ngoSnapshot: old\nphoneSnapshot: old\n${rust}`,
      },
    },
  };
  for (
    const [pins, left] of [
      // The five are kept; the five are captured.
      [five, rust],
      [{ snapshot: heldPin }, rust],
      // Rust's was pinned again on the branch.
      [{ ...five, rustSnapshot: heldPin }, null],
    ] as const
  ) {
    const f = await snapshotStep(pins, { state });
    try {
      assertEquals(f.code, 0, f.output);
      assertEquals((await f.state()).steps.snapshot.dropped, left);
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("the reminder to recapture names every kind", async () => {
  const result = await command("bash", [
    "-c",
    'say() { echo "$*"; }; source "$1"; remind_dropped_snapshot "rustSnapshot: old"',
    "bash",
    join(repoRoot, "scripts/lib/snapshot-pin.sh"),
  ]);
  const said = new TextDecoder().decode(result.stdout);
  for (const kind of ["tablet", "go", "playwright", "rust", "notebook"]) {
    assertStringIncludes(said.split("--kind")[1], kind);
  }
});

Deno.test("the train stops, pushing nothing, when a captured snapshot pin is refused by --check-pin", async () => {
  const f = await snapshotStep({}, { checkExit: 3 });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "captured snapshot pin was refused");
    assertStringIncludes(f.output, "built from k0");
    assertEquals(await f.commits(), "1");
  } finally {
    await f.cleanup();
  }
});

Deno.test("release-playground.sh takes --local-snapshots, and only a train without it reaches the snapshot step", async () => {
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  assertStringIncludes(source, "--local-snapshots) local_snapshots=1; shift");
  assertStringIncludes(
    source,
    'if [ "$pr_state" = OPEN ] && [ "$local_snapshots" = 0 ] && [ "$validate" = 0 ]; then\n  capture_snapshots_in_ci "$branch"',
  );
});

Deno.test("a failure after the worktree was added leaves nothing registered, and a --resume succeeds", async () => {
  const f = await snapshotStep({ snapshot: heldPin }, { checkExit: 3 });
  try {
    assertEquals(f.code, 1, f.output);
    assertEquals(await f.leftovers(), []);
    assertEquals((await f.worktrees()).includes(".snapshot-pins"), false);
    await f.setCheckExit(0);
    const again = await f.run();
    assertEquals(again.code, 0, again.output);
    // The recorded capture stays: the resume downloads it again and
    // dispatches nothing new.
    assertEquals(
      (await f.allCalls()).filter((c) => c.startsWith("gh workflow run"))
        .length,
      1,
    );
    assertEquals(
      (await f.pinsOnBranch()).goSnapshot.release.startsWith(
        "snapshot-goSnapshot-",
      ),
      true,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a push rejected because the branch moved is rebased and pushed again, never forced", async () => {
  const f = await snapshotStep({ snapshot: heldPin }, {
    rejectFirstPush: true,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "rebasing onto its new head");
    assertEquals(await f.hasFile("moved.txt"), true);
    assertEquals(
      (await f.pinsOnBranch()).tabletSnapshot.release.length > 0,
      true,
    );
    // pins, the move, the snapshots commit.
    assertEquals(await f.commits(), "3");
    assertEquals(
      (await f.allCalls()).some((c) => c.includes("--force")),
      false,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a complete published snapshot release is the capture; an incomplete one is refused", async () => {
  const dir = await Deno.makeTempDir({ prefix: "reassemble-" });
  try {
    const file = new Uint8Array(300).map((_, i) => i % 251);
    const made = join(dir, "made");
    await Deno.mkdir(made);
    const { parts } = await split(file, made, "go.seal.zip");
    const assets = [
      ...parts.map((p) => ({
        name: p.name,
        size: p.size,
        digest: `sha256:${p.sha256}`,
      })),
      { name: "go.seal.zip.sha256", size: 1, digest: null },
    ];
    const whole = await reassemblePublished("go.seal.zip", made, assets);
    assertEquals("file" in whole && whole.file.byteLength, 300);
    assertEquals(
      "file" in whole && await sha256Hex(whole.file),
      await sha256Hex(file),
    );
    // A part gone: not complete.
    await Deno.remove(join(made, "go.seal.zip.0"));
    const missing = await reassemblePublished("go.seal.zip", made, assets);
    assertEquals("problem" in missing, true);
    // No sidecar: not complete.
    await Deno.writeTextFile(join(made, "go.seal.zip.0"), "x");
    await Deno.remove(join(made, "go.seal.zip.sha256"));
    const bare = await reassemblePublished("go.seal.zip", made, assets);
    assertEquals("problem" in bare, true);
    assertStringIncludes(
      "problem" in bare ? bare.problem : "",
      "sha256 is missing",
    );
    // Parts that are not the file the sidecar names.
    await Deno.writeTextFile(
      join(made, "go.seal.zip.sha256"),
      `${"0".repeat(64)}  go.seal.zip\n`,
    );
    const wrong = await reassemblePublished("go.seal.zip", made, assets);
    assertEquals("problem" in wrong, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a snapshot-pins merge that fails stops the train and pushes nothing, instead of passing for "already on the branch"', async () => {
  // A pins.json jq cannot merge an object into.
  const f = await snapshotStep({}, { rawPins: "[]" });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "cannot merge");
    assertEquals(f.output.includes("already on"), false, f.output);
    assertEquals(f.output.includes("DONE"), false, f.output);
    assertEquals(await f.commits(), "1");
    // The reminder to capture by hand was not cleared.
    assertEquals((await f.state()).steps.snapshot.dropped, "old");
  } finally {
    await f.cleanup();
  }
});

// All five entries on the branch, one put there by hand after the recorded
// capture (its release tag has the suffix -2).
const handReplaced = {
  snapshot: heldPin,
  tabletSnapshot: heldPin,
  goSnapshot: { release: "snapshot-go-2", sha256: "e".repeat(64) },
  playwrightSnapshot: heldPin,
  notebookSnapshot: heldPin,
};
const captureRecorded = () => ({
  steps: {
    snapshot: { dropped: "old" },
    snapshots: { conclusion: "success", run_id: 77 },
  },
});

Deno.test("a resume keeps the five snapshot pins on the branch when each passes --check-pin, not the recorded capture's", async () => {
  const f = await snapshotStep(handReplaced, { state: captureRecorded() });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "DONE");
    // Neither a download of the old capture nor a new dispatch.
    assertEquals(f.calls.filter((c) => c.startsWith("gh ")), []);
    const check = "deno run -A scripts/release-snapshot.ts --check-pin";
    assertEquals(f.calls, [
      check,
      `${check} --kind tablet`,
      `${check} --kind go`,
      `${check} --kind playwright`,
      `${check} --kind notebook`,
    ]);
    assertEquals((await f.pinsOnBranch()).goSnapshot, handReplaced.goSnapshot);
    assertEquals(await f.commits(), "1");
    assertEquals(await f.leftovers(), []);
    const steps = (await f.state()).steps;
    assertEquals(steps.snapshot.dropped, null);
    assertEquals(steps.snapshots.run_id, 77);
  } finally {
    await f.cleanup();
  }
});

for (
  const [checkExit, says] of [[3, "built from k0"], [
    1,
    "failed (exit 1)",
  ]] as const
) {
  Deno.test(`a resume stops when --check-pin exits ${checkExit} for one snapshot pin on the branch, and does not put the old capture over it`, async () => {
    const f = await snapshotStep(handReplaced, {
      state: captureRecorded(),
      checkExit,
      checkExitKind: "go",
    });
    try {
      assertEquals(f.code, 1, f.output);
      assertStringIncludes(f.output, says);
      assertEquals(f.output.includes("DONE"), false, f.output);
      assertEquals(f.calls.filter((c) => c.startsWith("gh ")), []);
      assertEquals(await f.commits(), "1");
      assertEquals(await f.leftovers(), []);
      assertEquals((await f.state()).steps.snapshot.dropped, "old");
    } finally {
      await f.cleanup();
    }
  });
}

Deno.test("a resume whose branch lacks one snapshot pin takes the recorded capture, and stops when that is refused", async () => {
  const { goSnapshot: _, ...four } = handReplaced;
  const f = await snapshotStep(four, {
    state: captureRecorded(),
    checkExit: 3,
    checkExitKind: "go",
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "captured goSnapshot pin was refused");
    assertEquals(await f.commits(), "1");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a refused pin on the branch after a recorded snapshot success keeps that step, and a resume refuses again without a dispatch", async () => {
  const f = await snapshotStep(handReplaced, {
    checkExit: 3,
    state: captureRecorded(),
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "was refused by --check-pin");
    assertStringIncludes(f.output, "new --train");
    assertStringIncludes(f.output, "takes all five from the capture");
    const steps = (await f.state()).steps;
    assertEquals(steps.snapshots.conclusion, "success");
    assertEquals(steps.snapshots.run_id, 77);
    const again = await f.run();
    assertEquals(again.code, 1, again.output);
    assertStringIncludes(again.output, "new --train");
    assertEquals(
      (await f.allCalls()).filter((c) => c.startsWith("gh workflow run"))
        .length,
      0,
    );
    // The reminder stays: nothing was captured into the pins.
    assertEquals(steps.snapshot.dropped, "old");
    assertEquals(await f.commits(), "1");
  } finally {
    await f.cleanup();
  }
});

Deno.test("a refused pin on the branch with no capture recorded says that removing it captures all five", async () => {
  const f = await snapshotStep(handReplaced, { checkExit: 3 });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "resume, which captures all five");
  } finally {
    await f.cleanup();
  }
});

Deno.test("the pin PR's checks are watched only once the PR's check list shows the rerun, not attempt 1's failure", async () => {
  const f = await prChecksFixture({
    watch: [1, 0],
    buckets: ["fail", "pass"],
    staleLooks: 3,
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertStringIncludes(f.output, "MERGE_REACHED");
    const rerunAt = f.calls.findIndex((c) => c.startsWith("run rerun 7"));
    const after = f.calls.slice(rerunAt);
    const lastLook = after.map((c, i) => [c, i] as const)
      .filter(([c]) => c.includes("--json name,bucket,link")).pop()![1];
    const watchAt = after.findIndex((c) =>
      c.startsWith("pr checks") && c.includes("--watch")
    );
    // Three stale looks, then one that shows the rerun, all before the watch.
    assertEquals(
      after.slice(0, watchAt).filter((c) =>
        c.includes("--json name,bucket,link")
      ).length >= 4,
      true,
      f.calls.join("\n"),
    );
    assertEquals(lastLook < watchAt, true, f.calls.join("\n"));
  } finally {
    await f.cleanup();
  }
});

Deno.test("the pin PR's checks that never leave attempt 1's failure stop the train without a watch", async () => {
  const f = await prChecksFixture({
    watch: [1, 0],
    buckets: ["fail", "pass"],
    staleLooks: 1000,
  });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "still showed attempt 1's failure");
    assertEquals(f.output.includes("MERGE_REACHED"), false);
    assertEquals(
      f.calls.filter((c) => c.startsWith("pr checks") && c.includes("--watch"))
        .length,
      1,
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a reused kernel wasm is verified with the kernel's verify-full-tier.sh at its sha, as the workflow does", async () => {
  const f = await reuseTrain();
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(dispatched(f, "release-kernel-wasm.yml"), false);
    assertEquals(
      f.calls.some((c) =>
        c.includes("scripts/verify-full-tier.sh?ref=" + f.shas.kernel.main)
      ),
      true,
      f.calls.join("\n"),
    );
    // The script ran with the kernel sha as its argument.
    assertStringIncludes(f.output, `verified ${f.shas.kernel.main}`);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a reused kernel wasm whose full CI tier is not proven stops the train before any dispatch", async () => {
  for (const verifier of ["refuse", "missing"] as const) {
    const f = await reuseTrain({}, { verifier });
    try {
      assertEquals(f.code, 1, f.output);
      assertEquals(f.dispatches, [], f.output);
      assertStringIncludes(f.output, "--allow-unverified-kernel");
      assertStringIncludes(f.output, "--rebuild-native");
      assertEquals(f.stateLeft, false);
    } finally {
      await f.cleanup();
    }
  }
});

Deno.test("--allow-unverified-kernel reuses the kernel wasm without the check, and is passed to a build of [1]", async () => {
  const reused = await reuseTrain({}, {
    verifier: "refuse",
    extraArgs: ["--allow-unverified-kernel"],
  });
  try {
    assertEquals(reused.code, 0, reused.output);
    assertEquals(dispatched(reused, "release-kernel-wasm.yml"), false);
    assertEquals(
      reused.calls.some((c) => c.includes("verify-full-tier")),
      false,
    );
    assertStringIncludes(reused.output, "WITHOUT proof");
  } finally {
    await reused.cleanup();
  }
  const built = await reuseTrain({}, {
    extraArgs: ["--rebuild-native", "--allow-unverified-kernel"],
  });
  try {
    assertEquals(built.code, 0, built.output);
    assertStringIncludes(
      built.dispatches.find((d) => d.includes("release-kernel-wasm.yml"))!,
      "-f allow_unverified_kernel=true",
    );
  } finally {
    await built.cleanup();
  }
  // Without the flag a build passes nothing: the workflow's own gate runs.
  const plain = await reuseTrain({ kernel: noRev });
  try {
    assertEquals(
      plain.dispatches.find((d) => d.includes("release-kernel-wasm.yml"))!
        .includes("allow_unverified_kernel"),
      false,
    );
    assertEquals(
      plain.calls.some((c) => c.includes("verify-full-tier")),
      false,
    );
  } finally {
    await plain.cleanup();
  }
});

Deno.test("[3] is not reused for a host tested against another image, or one pinned without that record", async () => {
  const cases = [
    { tested: null }, // a pin from before the record
    { tested: imageIdentity("0".repeat(40)) }, // another ports rev
    { tested: imageIdentity("0".repeat(40), "d".repeat(40)) },
  ];
  for (const over of cases) {
    const f = await reuseTrain(over);
    try {
      assertEquals(f.code, 0, f.output);
      // [1] stays reused; [3] builds, since the image it tests changed.
      assertEquals(dispatched(f, "release-kernel-wasm.yml"), false);
      assertEquals(
        dispatched(f, "release-native.yml"),
        true,
        JSON.stringify(over),
      );
      assertEquals(f.state.reuse.desktop_host, undefined);
    } finally {
      await f.cleanup();
    }
  }
  // Another yurt-packages head under the same ports rev is another image.
  const f = await reuseTrain({
    tested: `ports=${"a".repeat(40)} packages=${
      "d".repeat(40)
    } jupyter=jupyter-payload-x`,
  });
  try {
    assertEquals(dispatched(f, "release-native.yml"), true, f.output);
  } finally {
    await f.cleanup();
  }
});

Deno.test("a train records the image inputs, builds [2] from that packages commit and pins them as the host's testedImage", async () => {
  const f = await reuseTrain({ kernel: noRev });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(f.state.packages_sha, packagesSha);
    assertEquals(f.state.tested_image, imageIdentity(f.shas.ports.main));
    assertStringIncludes(
      f.dispatches.find((d) => d.includes("release-playground-image.yml"))!,
      `-f packages_sha=${packagesSha}`,
    );
  } finally {
    await f.cleanup();
  }
  const run = await desktopPins(0, {
    train: "playground-old",
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  }, { testedImage: "ports=p packages=q jupyter=j" });
  assertEquals(run.code, 0, run.output);
  assertEquals(
    run.desktop?.desktopHost.testedImage,
    "ports=p packages=q jupyter=j",
  );
  // Without the record (an old state, a host named by hand) nothing is pinned.
  const none = await desktopPins(0, {
    train: "playground-old",
    kernelWasm: { rev: "k-old" },
    desktopHost: oldDesktopHost,
    yurtCli: pinnedCli,
  });
  assertEquals("testedImage" in none.desktop!.desktopHost, false);
});

Deno.test("a gh error while waiting for the rerun's checks is not an answer: the poll goes on", async () => {
  const f = await prChecksFixture({
    watch: [1, 0],
    buckets: ["fail", "pass"],
    errorLooks: 3,
  });
  try {
    assertEquals(f.code, 0, f.output);
    const rerunAt = f.calls.findIndex((c) => c.startsWith("run rerun 7"));
    const after = f.calls.slice(rerunAt);
    const watchAt = after.findIndex((c) =>
      c.startsWith("pr checks") && c.includes("--watch")
    );
    // Three failed looks, then one that answers, all before the watch.
    assertEquals(
      after.slice(0, watchAt).filter((c) =>
        c.includes("--json name,bucket,link")
      ).length >= 4,
      true,
      f.calls.join("\n"),
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("a snapshot capture is not rerun once its snapshot-*-<train> releases exist, and is when none does", async () => {
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const functions = source.split(
    "# ---- one automatic rerun of a failed run",
  )[1]
    .split("# ---- dispatch + watch one workflow")[0]
    .replace(/^[^\n]*\n/, "");
  const train = "playground-2026.11.29-abcdef0";
  const run = async (tags: string, listFails = false) => {
    const dir = await Deno.makeTempDir({ prefix: "release-snap-blocker-" });
    try {
      const bin = join(dir, "bin");
      await Deno.mkdir(bin);
      await Deno.writeTextFile(
        join(bin, "gh"),
        `#!/bin/bash
case "$*" in
  "run view 5 "*) echo '{"status":"completed","conclusion":"failure","attempt":1,"jobs":[{"name":"capture go","conclusion":"failure","steps":[{"name":"Capture the go snapshot","conclusion":"failure"}]}]}';;
  "api repos/YurtOS/yurt-playground/releases"*) ${
          listFails ? "exit 1" : `printf '%s\\n' ${tags}`
        };;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`,
      );
      await Deno.chmod(join(bin, "gh"), 0o755);
      await Deno.writeTextFile(join(dir, "state.json"), "{}");
      await Deno.writeTextFile(
        join(dir, "run.sh"),
        `set -euo pipefail
say() { :; }
die() { echo "$*" >&2; exit 1; }
resume_command() { echo RESUME; }
state=${JSON.stringify(join(dir, "state.json"))}
train=${train}
${functions}
echo "WHY=$(rerun_blocker snapshots YurtOS/yurt-playground 5)"
`,
      );
      const r = await command("bash", [join(dir, "run.sh")], {
        env: { PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` },
      });
      return new TextDecoder().decode(r.stdout) +
        new TextDecoder().decode(r.stderr);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  };
  assertStringIncludes(
    await run(`snapshot-go-${train} other-tag`),
    "recapture is refused at publish",
  );
  assertStringIncludes(await run("other-tag", true), "could not list");
  assertStringIncludes(
    await run(`snapshot-${train}`),
    "recapture is refused at publish",
  );
  // Another train's releases (a rehearsal's, or another's) are not this
  // train's.
  for (
    const tag of [
      "snapshot-go-other-train",
      `snapshot-${train}-validate`,
      `snapshot-go-${train}-validate`,
      `snapshot-goSnapshot-${train}`,
    ]
  ) assertEquals((await run(tag)).trim(), "WHY=", tag);
});

Deno.test("a hand-named host is not pinned as tested against this train's image; this train's own is", async () => {
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const marker = "# What [3]'s host was tested against";
  const block = marker + source.split(marker)[1]
    .split("# The desktop part of the pins")[0];
  const train = "playground-2026.11.29-abcdef0";
  const run = async (hostRelease: string, reuse: boolean) => {
    const dir = await Deno.makeTempDir({ prefix: "release-tested-image-" });
    try {
      const state = join(dir, "state.json");
      await Deno.writeTextFile(
        state,
        JSON.stringify({
          tested_image: "ports=p packages=q jupyter=j",
          ...(reuse
            ? { reuse: { desktop_host: "YurtOS/yurt-sandbox@h" } }
            : {}),
        }),
      );
      await Deno.writeTextFile(
        join(dir, "run.sh"),
        `set -euo pipefail
pins_only=0 train=${train} host_release=${hostRelease} state=${
          JSON.stringify(state)
        }
${block}
echo "TESTED=$tested_image"
`,
      );
      const r = await command("bash", [join(dir, "run.sh")]);
      return new TextDecoder().decode(r.stdout);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  };
  assertStringIncludes(
    await run(`desktop-host-${train}`, false),
    "TESTED=ports=p packages=q jupyter=j",
  );
  assertStringIncludes(
    await run("desktop-host-prev", true),
    "TESTED=ports=p packages=q jupyter=j",
  );
  assertEquals((await run("desktop-host-by-hand", false)).trim(), "TESTED=");
});

Deno.test("--allow-unverified-kernel is recorded in the state, and the pin PR says it was used", async () => {
  const f = await reuseTrain({}, {
    verifier: "refuse",
    extraArgs: ["--allow-unverified-kernel"],
  });
  try {
    assertEquals(f.code, 0, f.output);
    assertEquals(f.state.allow_unverified_kernel, true);
  } finally {
    await f.cleanup();
  }
  const plain = await reuseTrain();
  try {
    assertEquals(plain.state.allow_unverified_kernel, undefined);
  } finally {
    await plain.cleanup();
  }
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  assertStringIncludes(
    source,
    '[ "$allow_unverified_kernel" = 1 ] && echo " WARNING: --allow-unverified-kernel was used',
  );
});

Deno.test("a snapshots run that failed after a leg published is not rerun; a --resume dispatches again and merges the pins", async () => {
  const f = await snapshotStep({ snapshot: heldPin }, { failFirstWatch: true });
  try {
    assertEquals(f.code, 1, f.output);
    assertStringIncludes(f.output, "Not rerun automatically");
    assertStringIncludes(f.output, "already exists");
    assertStringIncludes(f.output, "fix it, then RESUME");
    assertEquals(f.calls.filter((c) => c.startsWith("gh run rerun")), []);
    assertEquals(await f.commits(), "1");
    const again = await f.run();
    assertEquals(again.code, 0, again.output);
    assertEquals(
      (await f.allCalls()).filter((c) => c.startsWith("gh workflow run"))
        .length,
      2,
    );
    const pins = await f.pinsOnBranch();
    for (
      const key of [
        "snapshot",
        "tabletSnapshot",
        "goSnapshot",
        "playwrightSnapshot",
        "notebookSnapshot",
      ]
    ) assertEquals(pins[key].release, `snapshot-${key}-${f.train}`);
  } finally {
    await f.cleanup();
  }
});

Deno.test("the rerun blocker's snapshot tag prefixes are release-snapshot.ts's (RELEASE_KINDS)", async () => {
  const { RELEASE_KINDS } = await import("../src/snapshot_pin.ts");
  const source = await Deno.readTextFile(
    join(repoRoot, "scripts/release-playground.sh"),
  );
  const listed = source.match(/for prefix in ([^;]+); do/)![1].split(" ");
  assertEquals(
    listed.sort(),
    Object.values(RELEASE_KINDS).map((k) => k.tagPrefix).sort(),
  );
});
