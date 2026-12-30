/**
 * `?snapshot=capture`'s parts that can be tested apart from the DOM and
 * the worker: what the worker runs to precompile the Python set, how it
 * announces the captured file; how the page marks the capture's outcome
 * where scripts/release-snapshot.ts waits for it, and hands the file to
 * the browser as a download.
 */

import type { Platform } from "./device.ts";
import { shLine } from "./playwright_setup.ts";
import type { SnapshotKind } from "./snapshot_pin.ts";

/** Why a capture refuses to run on a page of `platform`, or undefined when it
 * may. Only a desktop page captures: a phone or tablet page is shell-only and
 * never starts the capture's install, so without this it waited forever,
 * silently (#356). The kind (`capture-tablet`, ...) picks what is captured,
 * not the page's platform. */
export function captureRefusal(platform: Platform): string | undefined {
  if (platform === "desktop") return undefined;
  return `a snapshot capture runs on the desktop page only, and this page runs as the ${platform}'s: capture in a desktop browser, at desktop size, without &platform`;
}

/** Where the outcome is marked: `<html>`'s dataset in the page
 * (`data-snapshot-capture`, `data-snapshot-capture-error`). */
export type CaptureMark = {
  snapshotCapture?: string;
  snapshotCaptureError?: string;
};

/** The reason a failed capture gets when no caller names one. */
export const NO_SNAPSHOT = "the boot ended without a snapshot";

/** The boot ended. In a capture, any end but the captured file -- an
 * error, a shell-only session, a worker that died -- is a failed capture;
 * `why` names it when the caller knows. A named reason stays: a later one
 * replaces only the generic {@link NO_SNAPSHOT}. */
export function markBootEnded(
  mark: CaptureMark,
  capturing: boolean,
  why?: string,
): void {
  if (!capturing || mark.snapshotCapture === "captured") return;
  mark.snapshotCapture = "failed";
  // An empty reason names nothing.
  const named = (mark.snapshotCaptureError ?? "") !== "" &&
    mark.snapshotCaptureError !== NO_SNAPSHOT;
  if (!named) mark.snapshotCaptureError = why || NO_SNAPSHOT;
}

/** The captured file arrived: save it, mark the capture, end the boot --
 * or, when saving throws, end the boot with that as the failure and say
 * so (`fail`, the page's status line), so the release script and the
 * reader hear of it at once. */
export function finishCapture(
  mark: CaptureMark,
  save: () => void,
  endBoot: (why?: string) => void,
  fail: (message: string) => void,
): void {
  try {
    save();
  } catch (error) {
    const message = `saving the snapshot failed: ${
      error instanceof Error ? error.message : String(error)
    }`;
    endBoot(message);
    fail(message);
    return;
  }
  // Captured: whatever ends the boot after this is no failure.
  mark.snapshotCapture = "captured";
  endBoot();
}

/** How long the page keeps the file's object URL after the download
 * started: revoked at once, Firefox and Safari can cut the download short. */
export const DOWNLOAD_URL_KEEP_MS = 30_000;

/** What saving a download needs from the page. */
export type DownloadHost = {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  /** A link appended to the document, clicked, and removed. */
  click(href: string, name: string): void;
  later(run: () => void, ms: number): void;
};

/** Save `blob` as `name`, and let the page's hold on it go once the
 * download surely has its own. */
export function saveDownload(
  host: DownloadHost,
  blob: Blob,
  name: string,
): void {
  const href = host.createObjectURL(blob);
  host.click(href, name);
  host.later(() => host.revokeObjectURL(href), DOWNLOAD_URL_KEEP_MS);
}

/** What the worker posts for a captured file. */
export type CapturedMessage =
  | { type: "status"; text: string }
  | { type: "snapshot-captured"; blob: Blob; ms: number };

/** The worker's announcement of a captured file: its status line first,
 * then the file -- so the page's own failure to save it, if any, comes
 * after the status and is the last word. */
export function postCaptured(
  post: (message: CapturedMessage) => void,
  blob: Blob,
  ms: number,
): void {
  post({
    type: "status",
    text: `snapshot captured (${blob.size} bytes); ` +
      "the sealed machine runs no Jupyter",
  });
  post({ type: "snapshot-captured", blob, ms });
}

/**
 * The program a capture runs (as root, in the guest's python3) to write
 * bytecode for the Python set: the login user cannot write __pycache__
 * there, so every start compiled the modules again. The directories are
 * the interpreter's own (sysconfig's stdlib and purelib, where the set is
 * installed), not a version's path, each walked once (purelib usually lies
 * inside stdlib). A directory that is missing, or a module that does not
 * compile, is a non-zero exit that fails the capture -- a snapshot without
 * its bytecode is not sealed.
 */
export const PRECOMPILE_PROGRAM = `
import compileall, os, sys, sysconfig
paths = sorted({sysconfig.get_path("stdlib"), sysconfig.get_path("purelib")})
missing = [path for path in paths if not os.path.isdir(path)]
if missing:
    sys.exit("a Python library directory to compile is missing: " + ", ".join(missing))
roots = [path for path in paths
         if not any(path.startswith(other + os.sep) for other in paths)]
compiled = [compileall.compile_dir(path, quiet=1) for path in roots]
sys.exit(0 if all(compiled) else 1)
`;

/** Whether a capture precompiles before the seal: one that installed
 * Python (the desktop's set, the tablet's interpreter), whose modules ship
 * as source. Not Go's, which warms its build cache instead
 * ({@link captureWarmsGo}), nor Playwright's (node) or
 * Rust's (its libraries ship compiled). */
export function capturePrecompiles(
  kind: SnapshotKind,
): boolean {
  return kind === "desktop" || kind === "tablet";
}

/** Deleted files stay in the kernel's memory until something is written over
 * them, and a snapshot is that memory: the package files an install
 * downloaded, and the interpreter python-browser replaces, were a third of
 * the tablet's. MiB of zeros a capture writes over them and deletes; below
 * what that kind's install frees, as more would only grow the sandbox's
 * memory. Go's is not measured, so not cleared. Rust's install downloads 141.5 MiB of
 * packages: its snapshot is 260 MB with 64, 181 MB with 140 (2026-12-30). */
const ZERO_FREED_MIB = {
  desktop: 40,
  tablet: 48,
  playwright: 12,
  go: 0,
  rust: 140,
};

/** The shell line that does it, as root (`undefined`: nothing to clear).
 * Files of 4 MiB, not of 1: every `dd` is a process with a memory of its own,
 * and Rust's 140 of them in a row ended in "dd: Out of memory". */
export function zeroFreedLine(
  kind: keyof typeof ZERO_FREED_MIB,
): string | undefined {
  const mib = ZERO_FREED_MIB[kind];
  if (mib === 0) return undefined;
  return shLine(
    `sudo sh -c 'set -e; d=/tmp/zero-freed; mkdir $d; i=0; ` +
      `while [ $i -lt ${mib} ]; do ` +
      `dd if=/dev/zero of=$d/$i bs=65536 count=64; ` +
      `i=$((i+4)); done; rm -r $d'`,
  );
}

/** Whether a capture builds Go's warm-up program before the seal: the Go
 * snapshot's (`?snapshot=capture-go`). */
export function captureWarmsGo(
  kind: SnapshotKind,
): boolean {
  return kind === "go";
}

/** Whether a capture stages playwright-core, the yurt-chrome module and
 *  the example before the seal (src/playwright_setup.ts): the Playwright
 *  snapshot's (`?snapshot=capture-playwright`), whose set is node. */
export function captureStagesPlaywright(
  kind: SnapshotKind,
): boolean {
  return kind === "playwright";
}

/** The packages Go's warm-up program imports: what a first program
 * reads and writes with (fmt, bufio, os, strings) and a few more a small
 * one reaches for. Each is compiled into the build cache with everything
 * it imports, so a user's first `go run` of a program that imports only
 * these compiles that program's own package and links it. Kept small:
 * every package's objects are kernel memory in the snapshot. */
export const GO_WARMUP_IMPORTS = [
  "bufio",
  "fmt",
  "os",
  "strings",
  "strconv",
  "sort",
  "math",
  "time",
  "errors",
];

/** The Go program the warm-up builds: it uses every package of
 * {@link GO_WARMUP_IMPORTS} (blank imports beside the four it calls). No
 * single quote or `$` in it: it rides in a shell heredoc inside one. */
export const GO_WARMUP_PROGRAM = [
  "package main",
  "",
  "import (",
  ...GO_WARMUP_IMPORTS.map((name) =>
    ["bufio", "fmt", "os", "strings"].includes(name)
      ? `\t"${name}"`
      : `\t_ "${name}"`
  ),
  ")",
  "",
  "func main() {",
  "\tline, _ := bufio.NewReader(os.Stdin).ReadString(10)",
  "\tfmt.Println(strings.TrimSpace(line))",
  "}",
  "",
].join("\n");

/** Where the login user's `go` keeps its build cache: `go env GOCACHE`
 * with HOME=/home/user (src/boot.ts LOGIN_HOME), which every shell the
 * page starts has. The warm-up runs as that user, so the files it
 * writes are the user's own to reuse. */
export const GO_BUILD_CACHE = "/home/user/.cache/go-build";

/** The shell script a Go capture runs as the login user: build the
 * warm-up program as a file argument (`go build main.go`, as a first
 * `go run main.go` does, outside any module) in a scratch directory,
 * then remove the directory, go's work directory (GOTMPDIR) with it; the
 * build cache (`cache`) is what stays. It
 * fails when `go` does, or when the cache is not where the user's go
 * looks. */
export function goWarmupScript(cache = GO_BUILD_CACHE): string {
  return [
    "set -e",
    `[ "$(go env GOCACHE)" = ${cache} ]`,
    "dir=$(mktemp -d /tmp/go-warmup.XXXXXX)",
    'cd "$dir"',
    `cat > main.go <<EOF\n${GO_WARMUP_PROGRAM}EOF`,
    // Its work directory too: this go leaves its $WORK (46 MiB of
    // objects) behind in /tmp, which the snapshot would carry.
    'GOTMPDIR="$dir" go build -o warmup main.go',
    "cd /",
    'rm -rf "$dir"',
    `[ -d ${cache} ]`,
  ].join("\n");
}

/** The shell line that runs {@link goWarmupScript}. */
export function goWarmupLine(cache = GO_BUILD_CACHE): string {
  return `exec /bin/sh -c '${goWarmupScript(cache).replace(/'/g, "'\\''")}'`;
}

/** Whether a capture compiles and leaves ~/main.rs before the seal: the
 * Rust snapshot's (`?snapshot=capture-rust`). */
export function captureStagesRust(kind: SnapshotKind): boolean {
  return kind === "rust";
}

/** The program a Rust page starts with, `~/main.rs`: `rustc main.rs &&
 * ./main`. No `$`, backtick or backslash in it: it rides in a shell
 * heredoc. */
export const RUST_MAIN_PROGRAM = [
  "use std::collections::BTreeMap;",
  "",
  "fn main() {",
  '    let text = "hello from rust in your browser";',
  "    let mut letters = BTreeMap::new();",
  "    for letter in text.chars().filter(|c| c.is_alphabetic()) {",
  "        *letters.entry(letter).or_insert(0) += 1;",
  "    }",
  '    println!("{text}");',
  "    for (letter, count) in &letters {",
  '        println!("{letter} {}", "#".repeat(*count));',
  "    }",
  "}",
  "",
].join("\n");

const singleQuoted = (script: string) =>
  `exec /bin/sh -c '${script.replace(/'/g, "'\\''")}'`;

const rustExampleScript = (home: string) =>
  `[ -e ${home}/main.rs ] || cat > ${home}/main.rs <<EOF\n${RUST_MAIN_PROGRAM}EOF`;

/** The shell line that writes ~/main.rs, as the login user, unless there is
 * one. */
export function rustExampleLine(home = "/home/user"): string {
  return singleQuoted(rustExampleScript(home));
}

/** What a visitor types for a first Cargo project, with no network: a new
 * project, built and run. Fails when any of it does. */
const CARGO_CHECK = [
  "cargo new hello",
  "cd hello",
  "cargo run --offline",
];

/** The restore check's: {@link CARGO_CHECK} in a scratch directory it
 * removes, with the login user's own Cargo settings. */
export function cargoCheckLine(): string {
  return singleQuoted([
    "dir=$(mktemp -d /tmp/cargo-check.XXXXXX) || exit",
    `(set -e; cd "$dir"; ${CARGO_CHECK.join("; ")}) 2>&1`,
    "code=$?",
    'rm -rf "$dir"',
    "exit $code",
  ].join("\n"));
}

/** The shell script a Rust capture runs as the login user: write
 * ~/main.rs, compile and run it, then make, build and run a Cargo project,
 * all in a scratch directory it removes. A snapshot whose rustc, cargo,
 * linker or program does not work is refused. It is a check, not a cache:
 * the standard library ships compiled, so a build leaves nothing that would
 * make a visitor's first one faster. */
export function rustWarmupScript(home = "/home/user"): string {
  return [
    "set -e",
    rustExampleScript(home),
    "dir=$(mktemp -d /tmp/rust-warmup.XXXXXX)",
    `TMPDIR="$dir" rustc -o "$dir/main" ${home}/main.rs`,
    '"$dir/main" >/dev/null',
    'cd "$dir"',
    'export TMPDIR="$dir" CARGO_HOME="$dir/cargo-home"',
    ...CARGO_CHECK,
    "cd /",
    'rm -rf "$dir"',
  ].join("\n");
}

/** The shell line that runs {@link rustWarmupScript}. */
export function rustWarmupLine(home = "/home/user"): string {
  return singleQuoted(rustWarmupScript(home));
}

/** The shell line that runs {@link PRECOMPILE_PROGRAM}. */
export function precompileLine(python = "sudo python3"): string {
  return `exec ${python} -c '${PRECOMPILE_PROGRAM.replace(/'/g, "'\\''")}'`;
}
