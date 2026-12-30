#!/usr/bin/env -S deno run --allow-all
/**
 * release-snapshot.ts -- capture the sealed sandbox `?snapshot=1` restores
 * (src/sandbox_snapshot.ts) for the train artifacts/pins.json names, publish
 * it as a yurt-playground release, and pin it.
 *
 * The snapshot is the kernel's memory after the Python set was installed in
 * the browser, so it is captured by the page itself, locally, in headless
 * Chromium: no CI job builds it. Run it after a train changed the kernel,
 * the image or the Python set (release-playground.sh drops a snapshot pin
 * that no longer matches and says so).
 *
 *   1. serve this checkout (the dev server) and open `/?start&snapshot=capture`:
 *      the page boots the pinned slim image, installs the Python set from
 *      the live repository, precompiles it, seals the sandbox and downloads
 *      the file (public/snapshot/sandbox.seal.zip);
 *   2. check that the file decodes in full and was built from the pins and
 *      from the Python set the live index offers (a capture starts only
 *      when the index answers with a complete set);
 *   3. split it into the site's parts and hash them;
 *   4. restore it in headless Chromium and check what it holds and does
 *      (scripts/verify-snapshots.ts verifyCapturedSnapshot): any problem
 *      stops here, with nothing published and no pin written;
 *   5. create the prerelease `snapshot-<train>` on YurtOS/yurt-playground
 *      (never "latest") with the parts and a .sha256, or find it already
 *      there with the same file (a no-op);
 *   6. write the `snapshot` entry into artifacts/pins.json.
 *
 * Usage: deno run -A scripts/release-snapshot.ts [--kind K] [--dry-run] [--resume] [--tag TAG] [--pins-out FILE]
 *        deno run -A scripts/release-snapshot.ts --check-pin [--kind K] [--pins PATH]
 *
 *   --kind     desktop (default), tablet (a phone restores it too), go,
 *              playwright or notebook
 *              (src/snapshot_pin.ts RELEASE_KINDS); go's capture installs
 *              the go package and compiles its standard library into the
 *              build cache, the slow part (captureTimeoutMs); playwright's
 *              installs node and stages playwright-core and the yurt-chrome
 *              module (src/playwright_setup.ts); notebook's is
 *              the Suspend/Resume notebook with its Python running, which no
 *              page captures (scripts/lib/notebook_release.ts)
 *
 *   --dry-run  everything but the release and the pins write
 *   --resume   (not for notebook) reuse public/snapshot/sandbox.seal.zip when it is a capture
 *              of this train and of the live Python set (a capture is never
 *              the same bytes twice, so a release cut by an earlier run
 *              matches only its own file)
 *   --tag      the release tag (default snapshot-<train>): a second snapshot
 *              of one train, e.g. after a BOOT_SETUP bump, takes a new tag
 *              (snapshot-<train>-2); a published release is never replaced
 *   --pins-out FILE  write the pin entry (`{"<pinKey>": {...}}`) to FILE
 *              instead of editing artifacts/pins.json in place, and skip the
 *              clean-checkout checks (a CI run checks out one exact commit
 *              and hands the entry on: .github/workflows/release-snapshots.yml);
 *              written with --dry-run too (no release is created then, so
 *              the entry names a tag that does not exist yet)
 *   --check-pin  exit 0 when artifacts/pins.json's (or PATH's) snapshot
 *              entry may stay: well formed, this page's format, built from
 *              these pins and of the Python set the live index offers -- or
 *              the index cannot be had (downloaded in time and parsed), as
 *              the page then restores it too; else exit 3 with a
 *              "snapshot pin refused: <reason>"
 *              line on stderr (scripts/lib/snapshot-pin.sh); exit 1 is a
 *              failure to check
 *
 * It refuses to run from a kernel checkout that is not at the pinned rev
 * or a playground checkout that is not its branch's pushed head, either
 * with uncommitted changes.
 *
 * Needs: the pinned blobs (scripts/install-pinned-artifacts.sh), the sibling
 * yurtos-kernel at the pinned rev (the page bundle), Playwright's Chromium
 * (`deno run -A npm:playwright@1.55.0 install chromium`), network access
 * (the page installs Python from YurtOS/yurt-packages), and `gh` with write
 * access to YurtOS/yurt-playground releases.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HIDE_RELAXED_SIMD } from "./lib/portable_wasm.ts";
import { ensureBundle, kernelRoot, servePageWithPins } from "./serve.ts";
import { checkSnapshotFile, kernelRootIsStore } from "./lib/snapshot_file.ts";
import {
  captureNotebook,
  checkNotebookFile,
  liveNotebookSet,
  verifyNotebook,
} from "./lib/notebook_release.ts";
import { verifyCapturedSnapshot } from "./verify-snapshots.ts";
import {
  livePythonSet,
  NO_COMPLETE_SET,
  pythonInstallRequest,
} from "../src/python_install.ts";
import { imagePartRange, imagePartsManifest } from "../src/image_parts.ts";
import { sha256Hex } from "../src/integrity.ts";
import {
  loadPins,
  parsePins,
  type Pins,
  type SnapshotPin,
} from "../src/pins.ts";
import {
  checkPythonSet,
  goSetRequest,
  NOTEBOOK_FORMAT,
  notebookIdentity,
  pinnedNotebookImage,
  pinnedSnapshot,
  playwrightSetRequest,
  RELEASE_KINDS,
  type ReleaseKind,
  rustSetRequest,
  SANDBOX_SNAPSHOT_NAME,
  SNAPSHOT_KINDS,
  snapshotHeaderFacts,
  snapshotIdentity,
  type SnapshotKind,
  SnapshotMismatch,
  tabletPythonRequest,
} from "../src/sandbox_snapshot.ts";

const REPO = "YurtOS/yurt-playground";
const ASSET = "sandbox.seal.zip";
/** Go warms its standard library cache before sealing. This took 47 minutes
 * on December 14. The December 10 capture timed out after an hour (#442).
 * Reserve 15 minutes of the 90-minute job for setup, the check of the
 * restored snapshot and publication. */
export function captureTimeoutMs(kind: SnapshotKind): number {
  return (kind === "go" ? 75 : 15) * 60_000;
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pinsPath = join(root, "artifacts/pins.json");
const snapshotPath = join(root, "public", SANDBOX_SNAPSHOT_NAME);

const say = (text: string) => console.error(`release-snapshot: ${text}`);
const die = (text: string): never => {
  say(text);
  Deno.exit(1);
};

async function gh(
  args: string[],
  { allowFailure = false } = {},
): Promise<{ ok: boolean; stdout: string }> {
  const out = await new Deno.Command("gh", {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stderr = new TextDecoder().decode(out.stderr);
  if (!out.success && !allowFailure) {
    die(`gh ${args.join(" ")} failed: ${stderr}`);
  }
  return { ok: out.success, stdout: new TextDecoder().decode(out.stdout) };
}

/** The variables git itself says point it at a repository
 * (`git rev-parse --local-env-vars`: GIT_DIR, GIT_INDEX_FILE, ...). */
let localGitVariables: Set<string> | undefined;

/** This process's environment without the variables that point git at a
 * repository (a git hook sets GIT_DIR and GIT_INDEX_FILE): git then reads
 * the checkout it is run in, with everything else -- credentials, an SSH
 * agent, a proxy, GIT_ASKPASS, GIT_SSL_CAINFO -- as the caller has it. */
export function withoutGitVariables(): Record<string, string> {
  localGitVariables ??= new Set(
    new TextDecoder().decode(
      new Deno.Command("git", {
        args: ["rev-parse", "--local-env-vars"],
        stdout: "piped",
        stderr: "null",
      }).outputSync().stdout,
    ).split("\n").filter((name) => name !== ""),
  );
  return Object.fromEntries(
    Object.entries(Deno.env.toObject()).filter(([name]) =>
      !localGitVariables!.has(name)
    ),
  );
}

/** Why the checkout at `dir` is not at `rev` with a clean tree (paths in
 * `ignored` aside), or undefined when it is. `rev` "upstream" is its
 * branch's pushed head: no commit the PR that carries the pin lacks. */
export async function checkoutProblem(
  dir: string,
  rev: string,
  ignored: string[] = [],
): Promise<string | undefined> {
  const git = async (...args: string[]) => {
    const out = await new Deno.Command("git", {
      args: ["-C", dir, ...args],
      stdout: "piped",
      stderr: "piped",
      // A hook's GIT_DIR or GIT_INDEX_FILE would point elsewhere: every
      // other variable (an SSH agent, a proxy) is kept.
      clearEnv: true,
      env: withoutGitVariables(),
    }).output();
    if (!out.success) {
      throw new Error(new TextDecoder().decode(out.stderr).trim());
    }
    return new TextDecoder().decode(out.stdout).trim();
  };
  try {
    const head = await git("rev-parse", "HEAD");
    // The pushed head as the remote has it now, not as last fetched.
    if (rev === "upstream") await git("fetch", "-q");
    const want = rev === "upstream" ? await git("rev-parse", "@{u}") : rev;
    if (head !== want) {
      return `the checkout ${dir} is at ${head}, not ${
        rev === "upstream" ? `its pushed head ${want}` : `the pinned ${want}`
      }`;
    }
    const dirty = await git(
      "status",
      "--porcelain",
      "--untracked-files=no",
      "--",
      ".",
      ...ignored.map((path) => `:!${path}`),
    );
    if (dirty !== "") {
      return `the checkout ${dir} has uncommitted changes:\n${dirty}`;
    }
    return undefined;
  } catch (error) {
    return `cannot read the checkout ${dir}: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
}

/** Why the pins' snapshot entry may not stay, or undefined when it may:
 * well formed, of this page's format, built from these pins, and of the
 * Python set the live index offers. `live` is the page's own answer
 * (livePythonSet): undefined -- the index could not be had in time and
 * parsed --
 * keeps the pin, as the page then restores it too; an index without a
 * complete set does not. */
export async function snapshotPinProblem(
  pins: Pins,
  live: () => Promise<string | null | undefined>,
  kind: ReleaseKind = "desktop",
  /** Whether the pinned kernel's root is a YurtFS store: a pin of a zip
   * without one is then refused ({@link kernelRootIsStore}). */
  rootStore?: boolean,
): Promise<string | undefined> {
  try {
    const pin = kind === "notebook"
      ? pinnedNotebookImage(pins)
      : pinnedSnapshot(pins, kind, rootStore);
    const set = await live();
    if (set === undefined) {
      say("the live package index could not be read; the pin is kept");
    }
    checkPythonSet(pin.builtFrom, set);
    return undefined;
  } catch (error) {
    // Only the verdict "not this train's" is an answer; a crash is not,
    // and must not drop a pin (scripts/lib/snapshot-pin.sh).
    if (error instanceof SnapshotMismatch) return error.message;
    throw error;
  }
}

/** `--check-pin`'s exit for a refused pin, and the stderr line that
 * carries the reason: anything else -- exit 1, a crash -- is a failure to
 * check, which must not drop a pin. */
export const PIN_REFUSED_EXIT = 3;
export const PIN_REFUSED_MARKER = "snapshot pin refused: ";

/** The page's answer for the Python a snapshot of `kind` under `pins`
 * holds now: the set (desktop), python alone (tablet), Go's go package
 * (go), node (playwright), or python-seal (notebook). */
export const liveSetOf = (pins: Pins, kind: ReleaseKind = "desktop") => () =>
  kind === "notebook" ? liveNotebookSet(pins) : livePythonSet(
    kind === "tablet"
      ? tabletPythonRequest(pins)
      : kind === "go"
      ? goSetRequest(pins)
      : kind === "playwright"
      ? playwrightSetRequest(pins)
      : kind === "rust"
      ? rustSetRequest(pins)
      : pythonInstallRequest(pins),
  );

/** Why a capture cannot start on the live index's answer: one it cannot
 * read (which set would this be?) or one without a complete set (none to
 * install). Before the capture, not after its minutes of install. */
export function captureSetProblem(
  live: string | null | undefined,
  kind: ReleaseKind = "desktop",
): string | undefined {
  const what = kind === "go"
    ? "go package"
    : kind === "playwright"
    ? "node package"
    : kind === "rust"
    ? "rust package"
    : kind === "notebook"
    ? "python-seal package"
    : "Python set";
  if (live === undefined) {
    return `cannot read the live package index (20 s): which ${what} is this?`;
  }
  if (live === NO_COMPLETE_SET) {
    return `the live package index offers no complete ${what} to capture`;
  }
  return undefined;
}

/** `--check-pin`: whether the snapshot entry of the pins at `path` may
 * stay; release-playground.sh asks before carrying it into a train. */
export async function checkPin(
  path = pinsPath,
  live: (pins: Pins, kind: ReleaseKind) => () => Promise<
    string | null | undefined
  > = liveSetOf,
  kind: ReleaseKind = "desktop",
  rootStore?: boolean,
): Promise<{ ok: true } | { ok: false; problem: string }> {
  const pins = await loadPins(path);
  const problem = await snapshotPinProblem(
    pins,
    live(pins, kind),
    kind,
    rootStore,
  );
  return problem === undefined ? { ok: true } : { ok: false, problem };
}

/** Step 1: the page captures the snapshot into `out` (the file it
 * downloads). `query` is the page's query string (scripts/snapshot-local.ts
 * adds `packages=`). */
export async function capture(
  {
    query = "start&snapshot=capture",
    out = snapshotPath,
    timeoutMs = captureTimeoutMs("desktop"),
  } = {},
): Promise<void> {
  // Here, not at the top: the tests import this module's checks.
  const { chromium } = await import("playwright");
  say("bundling the page");
  await ensureBundle();
  // The page reads the pins without their snapshot entry: the one being
  // replaced may be of an older shape, and a capture does not need it.
  const pins = JSON.parse(await Deno.readTextFile(pinsPath));
  delete pins.snapshot;
  delete pins.tabletSnapshot;
  delete pins.goSnapshot;
  delete pins.playwrightSnapshot;
  delete pins.rustSnapshot;
  const server = servePageWithPins(pins, {
    workerPrelude: HIDE_RELAXED_SIMD,
  });
  const url = `http://127.0.0.1:${server.addr.port}/?${query}`;
  // Playwright's pinned Chromium, not real Chrome (scripts/browser.ts): a
  // browser that updates itself could change what a snapshot contains
  // between releases. verify-snapshots.ts uses the same build.
  const browser = await chromium.launch();
  let watch: number | undefined;
  try {
    const page = await browser.newPage({ acceptDownloads: true });
    page.on("console", (message) => {
      const text = message.text();
      if (message.type() === "error" || /snapshot/.test(text)) {
        say(`page: ${text.slice(0, 300)}`);
      }
    });
    say(`capturing at ${url}`);
    const download = page.waitForEvent("download", { timeout: timeoutMs });
    // Handled from the start: if the navigation below throws, closing the
    // browser rejects this too, and that must not hide the real error.
    download.catch(() => {});
    // The page marks the capture's outcome on <html> (src/page.ts): a
    // boot, install or capture that failed ends the boot with an error.
    // The status line is only shown, never parsed: progress names
    // packages ("libgpg-error") that would read as failures.
    const failed = page.waitForFunction(
      () => document.documentElement.dataset.snapshotCapture === "failed",
      undefined,
      { timeout: timeoutMs, polling: 500 },
    ).then(async () => {
      throw new Error(
        `the capture failed: ${await page.evaluate(() =>
          document.documentElement.dataset.snapshotCaptureError
        )}`,
      );
    });
    failed.catch(() => {});
    let last = "";
    watch = setInterval(async () => {
      const status = (await page.locator("#status").textContent()
        .catch(() => "")) ?? "";
      if (status !== last) say(`status: ${(last = status).slice(0, 160)}`);
    }, 1000);
    await page.goto(url);
    const file = await Promise.race([download, failed]);
    await Deno.mkdir(dirname(out), { recursive: true });
    await file.saveAs(`${out}.tmp`);
    await Deno.rename(`${out}.tmp`, out);
  } finally {
    clearInterval(watch);
    await browser.close();
    await server.shutdown();
  }
}

export type PartInfo = { name: string; sha256: string; size: number };

/** What keeps an existing release from being the one for these parts:
 * every part must be there with this sha256 (GitHub's own digest of the
 * upload) and size, and so must the `sidecar` (the whole file's .sha256,
 * which the caller then reads). Empty when it holds them. */
export function releaseProblems(
  assets: { name: string; size: number; digest: string | null }[],
  parts: PartInfo[],
  sidecar: string,
): string[] {
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const missingSidecar = byName.has(sidecar) ? [] : [`${sidecar} is missing`];
  return [
    ...missingSidecar,
    ...parts.flatMap((part) => {
      const asset = byName.get(part.name);
      if (asset === undefined) return [`${part.name} is missing`];
      const sha256 = asset.digest?.replace(/^sha256:/, "") ?? "(none)";
      return [
        ...(sha256 === part.sha256
          ? []
          : [`${part.name} has sha256 ${sha256}, not ${part.sha256}`]),
        ...(asset.size === part.size
          ? []
          : [`${part.name} is ${asset.size} bytes, not ${part.size}`]),
      ];
    }),
  ];
}

/** Step 3: the parts as the site and the release publish them, written
 * to `dir`. */
export async function split(file: Uint8Array, dir: string, asset = ASSET) {
  const manifest = imagePartsManifest(asset, file.byteLength);
  const parts: PartInfo[] = [];
  for (const [index, name] of manifest.parts.entries()) {
    const [start, end] = imagePartRange(index, file.byteLength)!;
    const bytes = file.subarray(start, end);
    await Deno.writeFile(join(dir, name), bytes);
    parts.push({
      name,
      sha256: await sha256Hex(bytes),
      size: bytes.byteLength,
    });
  }
  const sha256 = await sha256Hex(file);
  await Deno.writeTextFile(
    join(dir, `${asset}.sha256`),
    `${sha256}  ${asset}\n`,
  );
  return {
    sha256,
    parts,
    /** The pin's record of them (src/pins.ts SnapshotPin `parts`). */
    partsPin: {
      bytes: manifest.partBytes,
      sha256: parts.map((part) => part.sha256),
    },
    files: manifest.parts.map((name) => join(dir, name)),
  };
}

export function releaseNotes(
  train: string,
  pin: SnapshotPin,
  kind: ReleaseKind = "desktop",
): string {
  const built = pin.builtFrom;
  const ASSET = RELEASE_KINDS[kind].asset;
  const what = kind === "desktop"
    ? "the Python set was installed and precompiled"
    : kind === "tablet"
    ? "python alone was installed and precompiled"
    : kind === "go"
    ? "the go package was installed and its standard library compiled into the build cache"
    : kind === "playwright"
    ? "node was installed and playwright-core and the yurt-chrome module staged in the login home"
    : kind === "rust"
    ? "the rust package was installed and main.rs compiled, run and left in the login home"
    : "nothing was installed";
  const notebook = kind === "notebook";
  return [
    ...(notebook
      ? [
        `The sandbox the Suspend/Resume notebook starts from for ${train}: the`,
        "in-tab Yurt kernel's memory and its Python's, sealed before the first cell.",
        "",
        `Kernel memory: ${pin.memoryBytes ?? "(not recorded)"} bytes.`,
      ]
      : [
        kind === "go"
          ? `The sealed sandbox a desktop page restores for Go (\`?env=go\`) for ${train}: the`
          : kind === "playwright"
          ? `The sealed sandbox a desktop page restores for Playwright (\`?env=playwright\`) for ${train}: the`
          : kind === "rust"
          ? `The sealed sandbox a desktop page restores for Rust (\`?env=rust\`) for ${train}: the`
          : `The sealed sandbox a ${kind} page restores by default for ${train}: the`,
        `in-tab Yurt kernel's memory after the slim image booted and ${what},`,
        "with no process left in it.",
        "",
        `This Linux: ${
          pin.contents?.remark ?? "(not recorded)"
        }. Kernel memory:`,
        `${pin.memoryBytes ?? "(not recorded)"} bytes.`,
      ]),
    "",
    "A restore needs every one of these to be the page's own:",
    "",
    `- kernel wasm sha256 \`${built.kernelSha256}\``,
    `- yurtos-kernel rev (the page's JS host) \`${built.kernelRev}\``,
    `- seal image version \`${built.sealVersion}\``,
    `- page boot setup \`${built.bootSetup}\``,
    `- image sha256 \`${built.imageSha256}\``,
    `- the train's sealable CPython (pythonSeal) sha256 \`${built.pythonSealSha256}\``,
    `- the Python set installed, as the live index offers it \`${built.pythonSet}\``,
    "",
    `Zip format ${pin.format}, ${
      notebook
        ? "the kernel's memory, and Python's program and memory"
        : pin.store === undefined
        ? "the kernel memory alone"
        : `with its YurtFS root store (lineage ${pin.store.identity.lineage}, sequence ${pin.store.identity.sequence})`
    }. \`${ASSET}\` is published in ${
      imagePartsManifest(ASSET, pin.size).parts.length
    } parts`,
    `(\`${ASSET}.0\`...; joined they are the zip), ${pin.size} bytes in all, sha256 \`${pin.sha256}\``,
    `(\`${ASSET}.sha256\`). A restore checks each part against its pinned sha256`,
    `before any of its bytes is used: ${
      pin.parts.sha256.map((sha256, at) => `\`${ASSET}.${at}\` \`${sha256}\``)
        .join(", ")
    }.`,
    "",
    ...(notebook
      ? [
        "Made by `scripts/release-snapshot.ts --kind notebook`, which runs",
        "`scripts/notebook-image.ts` on a python-seal that `pkg` verified, from a",
      ]
      : [
        "Captured locally by `scripts/release-snapshot.ts`: the page served by the",
        `dev server, \`/?start&snapshot=${
          SNAPSHOT_KINDS[kind].capture
        }\` in headless Chromium, from a`,
      ]),
    "checkout whose artifacts/pins.json names this train.",
  ].join("\n");
}

/** The text `--pins-out` writes: the entry under its pins.json key, so the
 * entries of several kinds merge with `jq -s add`. */
export function pinsOutText(pinKey: string, pin: SnapshotPin): string {
  return `${JSON.stringify({ [pinKey]: pin }, null, 2)}\n`;
}

/** The file a complete published release holds, put back together from the
 * parts and sidecar downloaded into `dir`, or why the release is not
 * complete: the sidecar and every part must be there, the parts must make
 * the file the sidecar names, and the release's own asset digests and sizes
 * must be those of the parts (releaseProblems). */
export async function reassemblePublished(
  asset: string,
  dir: string,
  assets: { name: string; size: number; digest: string | null }[],
): Promise<{ file: Uint8Array } | { problem: string }> {
  const sidecar = `${asset}.sha256`;
  let want: string;
  try {
    want = (await Deno.readTextFile(join(dir, sidecar))).split(/\s+/)[0];
  } catch {
    return { problem: `${sidecar} is missing` };
  }
  const indexes: number[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const m = entry.name.startsWith(`${asset}.`)
      ? /^(\d+)$/.exec(entry.name.slice(asset.length + 1))
      : null;
    if (m) indexes.push(Number(m[1]));
  }
  indexes.sort((a, b) => a - b);
  if (indexes.length === 0 || indexes.some((n, i) => n !== i)) {
    return { problem: `its parts are not ${asset}.0 to ${asset}.N in full` };
  }
  const chunks = await Promise.all(
    indexes.map((n) => Deno.readFile(join(dir, `${asset}.${n}`))),
  );
  const file = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    file.set(chunk, at);
    at += chunk.byteLength;
  }
  const got = await sha256Hex(file);
  if (got !== want) {
    return { problem: `its parts hold sha256 ${got}, ${sidecar} says ${want}` };
  }
  const check = await Deno.makeTempDir({ prefix: "yurt-snapshot-check-" });
  try {
    const { parts } = await split(file, check, asset);
    const problems = releaseProblems(assets, parts, sidecar);
    if (problems.length > 0) return { problem: problems.join("; ") };
  } finally {
    await Deno.remove(check, { recursive: true });
  }
  return { file };
}

/** What to do when the target release exists but does not hold this capture.
 * Publishing refuses (an error); a dry run only warns, so a proving run on a
 * train whose releases exist still ends with the new capture's pin entry. */
export function mismatchOutcome(
  tag: string,
  problems: string[],
  published: string | undefined,
  dryRun: boolean,
): { refuse: boolean; message: string } {
  const holds = published === undefined
    ? "a different snapshot"
    : `sha256 ${published}`;
  if (dryRun) {
    return {
      refuse: false,
      message: `WARNING: would refuse to publish: ${tag} exists and holds ` +
        `${holds} (${problems.join("; ")})`,
    };
  }
  return {
    refuse: true,
    message: `${REPO} ${tag} already exists and does not hold this ` +
      `snapshot: ${problems.join("; ")}. Rerun with --resume and the file it ` +
      "was made from, or give a new --tag.",
  };
}

/** `--kind desktop|tablet|go|playwright|rust|notebook` (default desktop), taken out of
 * `args`. */
function kindOption(args: string[]): ReleaseKind {
  const at = args.indexOf("--kind");
  if (at < 0) return "desktop";
  const value = args[at + 1];
  args.splice(at, 2);
  const kinds = Object.keys(RELEASE_KINDS);
  if (!kinds.includes(value)) {
    die(`--kind takes ${kinds.join(", ")}, not ${value}`);
  }
  return value as ReleaseKind;
}

async function main(): Promise<void> {
  const args = [...Deno.args];
  const flag = (name: string) => {
    const at = args.indexOf(name);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
  };
  if (flag("--check-pin")) {
    let path = pinsPath;
    const pinsAt = args.indexOf("--pins");
    if (pinsAt >= 0) {
      path = args[pinsAt + 1] ?? die("--pins needs a path");
      args.splice(pinsAt, 2);
    }
    const checkKind = kindOption(args);
    if (args.length > 0) die(`unknown arguments: ${args.join(" ")}`);
    const verdict = await checkPin(
      path,
      liveSetOf,
      checkKind,
      kernelRootIsStore(await loadPins(path)),
    );
    if (!verdict.ok) {
      // The verdict "not this train's", apart from any other failure
      // (exit 1): only this one drops the pin (scripts/lib/snapshot-pin.sh).
      console.error(`${PIN_REFUSED_MARKER}${verdict.problem}`);
      Deno.exit(PIN_REFUSED_EXIT);
    }
    return say("the pinned snapshot is this train's");
  }
  const dryRun = flag("--dry-run");
  const resume = flag("--resume");
  const kind = kindOption(args);
  const { asset: ASSET, name, pinKey, tagPrefix } = RELEASE_KINDS[kind];
  const snapshotPath = join(root, "public", name);
  let tagArg: string | undefined;
  const tagAt = args.indexOf("--tag");
  if (tagAt >= 0) {
    tagArg = args[tagAt + 1] ?? die("--tag needs a tag");
    args.splice(tagAt, 2);
  }
  let pinsOut: string | undefined;
  const pinsOutAt = args.indexOf("--pins-out");
  if (pinsOutAt >= 0) {
    pinsOut = args[pinsOutAt + 1] ?? die("--pins-out needs a file");
    args.splice(pinsOutAt, 2);
  }
  if (args.length > 0) die(`unknown arguments: ${args.join(" ")}`);
  const raw = JSON.parse(await Deno.readTextFile(pinsPath));
  // The snapshot entry is what this script replaces: an older one (of
  // another train, or an older shape) is not read.
  const pins = parsePins({ ...raw, snapshot: undefined });
  const train: string = raw.train ?? die("artifacts/pins.json names no train");
  const tag = tagArg ?? `${tagPrefix}${train}`;
  for (const blob of ["yurt_kernel.wasm", "playground-slim.yurtimg"]) {
    await Deno.stat(join(root, "artifacts", blob)).catch(() =>
      die(
        `artifacts/${blob} is missing: run scripts/install-pinned-artifacts.sh`,
      )
    );
  }

  // The page is bundled from these two checkouts: the snapshot is theirs.
  // --pins-out is the CI run, which checks out exactly these commits
  // (detached, no upstream) and writes no pins here.
  if (pinsOut === undefined) {
    const kernelProblem = await checkoutProblem(
      kernelRoot(),
      pins.kernelWasm.rev,
      // The page's bundle writes the kernel checkout's lockfile.
      ["deno.lock"],
    );
    if (kernelProblem !== undefined) die(kernelProblem);
    // This script writes the pins.
    const pageProblem = await checkoutProblem(root, "upstream", [
      "artifacts/pins.json",
    ]);
    if (pageProblem !== undefined) die(pageProblem);
  }

  // A capture of this train and of the set the live index offers now,
  // that decodes in full: reused with --resume; anything else (another
  // train or set, a damaged file) is captured again.
  const live = await liveSetOf(pins, kind)();
  const setProblem = captureSetProblem(live, kind);
  if (setProblem !== undefined) die(setProblem);
  // A kernel whose root is a store makes zips with it: one without is
  // not this train's.
  const rootStore = kernelRootIsStore(pins);
  const thisTrains = () =>
    kind === "notebook"
      ? checkNotebookFile(snapshotPath, {
        ...notebookIdentity(pins),
        pythonSet: live!,
      })
      : checkSnapshotFile(
        snapshotPath,
        { ...snapshotIdentity(pins), pythonSet: live! },
        { decode: true, rootStore },
      );
  // Publishing: a complete release of this tag is the capture, whatever a
  // new capture would hold (captures are not byte-reproducible), so a rerun
  // or a resume after a partial run converges on what was published. An
  // incomplete one is refused: deleting a release is the owner's.
  let reused = false;
  if (!dryRun) {
    const view = await gh(
      ["release", "view", tag, "--repo", REPO, "--json", "assets"],
      { allowFailure: true },
    );
    if (view.ok) {
      const downloaded = await Deno.makeTempDir({ prefix: "yurt-published-" });
      try {
        await gh([
          "release",
          "download",
          tag,
          "--repo",
          REPO,
          "--dir",
          downloaded,
          "--pattern",
          `${ASSET}.*`,
        ], { allowFailure: true });
        const got = await reassemblePublished(
          ASSET,
          downloaded,
          JSON.parse(view.stdout).assets,
        );
        if ("problem" in got) {
          return die(
            `${REPO} ${tag} exists but is incomplete (${got.problem}). ` +
              "Delete that release and its tag by hand, then rerun: this " +
              "script never deletes a release.",
          );
        }
        await Deno.mkdir(dirname(snapshotPath), { recursive: true });
        await Deno.writeFile(snapshotPath, got.file);
        reused = true;
        say(`${REPO} ${tag} is complete: reusing its snapshot, no capture`);
      } finally {
        await Deno.remove(downloaded, { recursive: true });
      }
    }
  }
  // Which index_version `pkg` verified a notebook's Python under is only the
  // capture's word, so a file from elsewhere is not taken; it is made quickly.
  let check = reused || (resume && kind !== "notebook")
    ? await thisTrains()
    : undefined;
  if (check?.ok) {
    say(`${reused ? "published" : "--resume"}: reusing ${snapshotPath}`);
    // A capture bundles the page; step 4 needs it too.
    await ensureBundle();
  } else {
    if (check !== undefined) say(`--resume: capturing again: ${check.problem}`);
    if (kind === "notebook") {
      await ensureBundle();
      await captureNotebook(raw, live!);
    } else {
      await capture({
        query: `start&snapshot=${SNAPSHOT_KINDS[kind].capture}`,
        out: snapshotPath,
        timeoutMs: captureTimeoutMs(kind),
      });
    }
    // Step 2.
    check = await thisTrains();
  }
  if (!check.ok) {
    return die(`the capture is not this train's: ${check.problem}`);
  }
  const builtFrom = check.builtFrom;
  say("the capture decodes in full");
  const facts: Pick<
    SnapshotPin,
    "format" | "memoryBytes" | "contents" | "store"
  > = "memoryBytes" in check
    ? {
      format: NOTEBOOK_FORMAT,
      memoryBytes: check.memoryBytes as number,
    }
    : await snapshotHeaderFacts((await Deno.open(snapshotPath)).readable);
  const file = await Deno.readFile(snapshotPath);
  const dir = await Deno.makeTempDir({ prefix: "yurt-snapshot-" });
  try {
    const { sha256, parts, partsPin, files } = await split(file, dir, ASSET);
    const pin: SnapshotPin = {
      releaseRepo: REPO,
      release: tag,
      // The capture's own format: 4 when it carries a root store.
      format: facts.format,
      sha256,
      size: file.byteLength,
      parts: partsPin,
      builtFrom,
      memoryBytes: facts.memoryBytes,
      ...(facts.contents === undefined ? {} : { contents: facts.contents }),
      ...(facts.store === undefined ? {} : { store: facts.store }),
    };
    say(
      `${ASSET}: ${pin.size} bytes, ${parts.length} parts, ${facts.memoryBytes} bytes of kernel memory, ${
        facts.store === undefined ? "no root store" : "its root store"
      }, sha256 ${sha256}; this Linux: ${
        facts.contents?.remark ?? "(not recorded)"
      }`,
    );

    // Step 4: throws on any problem, so nothing below runs.
    say("restoring the snapshot to check it");
    if (kind === "notebook") await verifyNotebook(pin, raw);
    else await verifyCapturedSnapshot(kind, pin, raw);
    say("the restored snapshot passed its checks");

    // Step 5.
    const existing = await gh(
      ["release", "view", tag, "--repo", REPO, "--json", "assets"],
      { allowFailure: true },
    );
    if (existing.ok) {
      const sidecar = `${ASSET}.sha256`;
      const assets = JSON.parse(existing.stdout).assets;
      const problems = releaseProblems(assets, parts, sidecar);
      let published: string | undefined;
      // A release of another file name (a train's earlier format) has no
      // such asset, and `gh release download` would die on it.
      if (assets.some((asset: { name: string }) => asset.name === sidecar)) {
        published = (await gh([
          "release",
          "download",
          tag,
          "--repo",
          REPO,
          "--pattern",
          sidecar,
          "--output",
          "-",
        ])).stdout.split(/\s+/)[0];
        if (published !== sha256) {
          problems.unshift(`${sidecar} says ${published}, not ${sha256}`);
        }
      }
      if (problems.length > 0) {
        const outcome = mismatchOutcome(tag, problems, published, dryRun);
        if (outcome.refuse) die(outcome.message);
        say(outcome.message);
      } else {
        say(
          `${tag} already holds every part of this snapshot; nothing to upload`,
        );
      }
    } else if (dryRun) {
      say(`--dry-run: would create the prerelease ${REPO} ${tag}`);
    } else {
      const notes = join(dir, "notes.md");
      await Deno.writeTextFile(notes, releaseNotes(train, pin, kind));
      await gh([
        "release",
        "create",
        tag,
        "--repo",
        REPO,
        "--prerelease",
        "--latest=false",
        "--title",
        `Sandbox snapshot (${kind}) for ${train}`,
        "--notes-file",
        notes,
        ...files,
        join(dir, `${ASSET}.sha256`),
      ]);
      say(`released ${REPO} ${tag}`);
    }

    // Step 6.
    if (pinsOut !== undefined) {
      await Deno.mkdir(dirname(resolve(pinsOut)), { recursive: true });
      await Deno.writeTextFile(pinsOut, pinsOutText(pinKey, pin));
      return say(`wrote the ${pinKey} entry to ${pinsOut}`);
    }
    if (dryRun) {
      say(`--dry-run: would pin\n${JSON.stringify(pin, null, 2)}`);
      return;
    }
    raw[pinKey] = pin;
    await Deno.writeTextFile(pinsPath, `${JSON.stringify(raw, null, 2)}\n`);
    say("pinned in artifacts/pins.json; commit it");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

if (import.meta.main) await main();
