#!/usr/bin/env -S deno run --allow-all
/**
 * verify-snapshots.ts -- each pinned sandbox snapshot holds what its kind
 * is for (src/snapshot_pin.ts SNAPSHOT_KINDS), and no more:
 *
 *   desktop  the Python set (src/python_install.ts PYTHON_SET: python,
 *            numpy, pyzmq, jupyter-kernel); the Notebook starts on it
 *   tablet   the interpreter alone (TABLET_PYTHON_SET); no Jupyter. A
 *            phone restores it too
 *   go       the go package (GO_SET) and a warm build cache, no Python: a
 *            desktop page's with `?env=go`; a first build compiles no
 *            standard library package
 *   rust     the rust package and the clang it links with, and
 *            ~/main.rs, which compiles and runs, as does a new cargo
 *            project; no Python (`?env=rust`)
 *
 * and they are ordered by what they hold: desktop > tablet, in download
 * size, kernel memory and the RAM a restore takes. A snapshot is
 * a seal with no process in it (src/sandbox_snapshot.ts refuses one with
 * any), so nothing is running or imported at capture: what differs is what
 * is installed (and precompiled) in its Linux, and what a restore starts.
 *
 * Usage: deno run -A scripts/verify-snapshots.ts [--files] [--live [--kind K]]
 *
 *   (none)   check artifacts/pins.json's snapshot pins: present,
 *            each kind's packages (the capture's pkg list), its Python set
 *            key, the sizes and their order. Exit 1 with one line per
 *            problem. Run it once a train's snapshots are pinned and
 *            measured: mid-train, release-playground.sh drops the pins and
 *            each capture adds one, so the fast test
 *            (tests/verify_snapshots_test.ts) checks the committed pins
 *            with `complete: false` (the pins present, and their order)
 *   --files  also read each installed file in public/snapshot/
 *            (YURT_INSTALL_SNAPSHOT=1 scripts/install-pinned-artifacts.sh):
 *            its sha256 and its header's memory and contents are the pin's
 *   --live   also restore each one in headless Chromium in its device's
 *            emulation (`?start&platform=<kind>`), and probe the restored
 *            Linux through window.yurt: `ps`, `command -v python3`, the
 *            imports, /proc/meminfo, `df`, on the desktop the
 *            Notebook's start, and on Go's a first `go build -x` (which
 *            must compile only its own package) and the same build again
 *            (which must end within GO_REBUILD_LIMIT_SECONDS). Prints one
 *            JSON line per kind
 *   --kind   only this kind, for --live
 *
 * scripts/release-snapshot.ts makes the same checks on each capture before
 * it publishes it (verifyCapturedSnapshot), all but restorePeakMiB, which is
 * measured later.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSnapshotPin, type SnapshotPin } from "../src/pins.ts";
import {
  BROWSER_PYTHON_PACKAGE,
  formatRefusal,
  GO_SET,
  kindQuery,
  PLAYWRIGHT_SET,
  RUST_SET,
  SNAPSHOT_KIND_NAMES,
  SNAPSHOT_KINDS,
  type SnapshotKind,
  storeRefusal,
  TABLET_PYTHON_SET,
  TOOL_PACKAGES,
} from "../src/snapshot_pin.ts";
import { BROWSER_PYTHON_PATH, PYTHON_SET } from "../src/python_install.ts";
import { cargoCheckLine } from "../src/capture_outcome.ts";
import { keySpecs } from "../src/python_layer.ts";
import { cpuFeatures, featureProblem } from "./lib/portable_wasm.ts";

/** A Python set, less python-browser: a snapshot made before that package
 * has none, and is not restored while the live index can be read (it no
 * longer matches the index's key). One whose set key names it must hold it
 * ({@link verifySnapshotPins}), and the probe tells whether it is in use
 * (`browserPythonUnused`). */
const withoutBrowserPython = (set: readonly string[]) =>
  set.filter((name) => name !== BROWSER_PYTHON_PACKAGE);

/** What each kind holds and what a restore of it can do. */
export const SNAPSHOT_EXPECTED: Record<SnapshotKind, {
  /** Packages its pkg list must have. */
  has: readonly string[];
  /** Packages it must not have. */
  lacks: readonly string[];
  /** The packages its set key (`builtFrom.pythonSet`) names. */
  set: readonly string[];
  /** python3 is on the PATH after a restore. */
  python: boolean;
  /** go is on the PATH after a restore, and a first build of a program
   * importing GO_WARMUP_IMPORTS compiles no package of the standard
   * library (the build cache holds them). */
  go: boolean;
  /** After a restore, rustc compiles ~/main.rs and the program runs, and
   * cargo builds and runs a new project offline. */
  rust: boolean;
  /** node loads playwright-core and the yurt-chrome module after a
   * restore (src/playwright_setup.ts). */
  playwright: boolean;
  /** Python modules that import after a restore. */
  imports: readonly string[];
  /** The Notebook (Jupyter) starts after a restore. */
  notebook: boolean;
}> = {
  desktop: {
    has: withoutBrowserPython(PYTHON_SET),
    lacks: [...GO_SET, ...PLAYWRIGHT_SET, ...RUST_SET],
    set: withoutBrowserPython(PYTHON_SET),
    python: true,
    go: false,
    rust: false,
    playwright: false,
    imports: ["numpy", "zmq"],
    notebook: true,
  },
  tablet: {
    has: withoutBrowserPython(TABLET_PYTHON_SET),
    lacks: [
      ...PYTHON_SET.filter((name) => !TABLET_PYTHON_SET.includes(name)),
      ...GO_SET,
      ...PLAYWRIGHT_SET,
      ...RUST_SET,
    ],
    set: withoutBrowserPython(TABLET_PYTHON_SET),
    python: true,
    go: false,
    rust: false,
    playwright: false,
    imports: [],
    notebook: false,
  },
  go: {
    has: GO_SET,
    lacks: [...PYTHON_SET, ...PLAYWRIGHT_SET, ...RUST_SET],
    set: GO_SET,
    python: false,
    go: true,
    rust: false,
    playwright: false,
    imports: [],
    notebook: false,
  },
  playwright: {
    has: PLAYWRIGHT_SET,
    lacks: [...PYTHON_SET, ...GO_SET, ...RUST_SET],
    set: PLAYWRIGHT_SET,
    python: false,
    go: false,
    rust: false,
    playwright: true,
    imports: [],
    notebook: false,
  },
  rust: {
    has: RUST_SET,
    lacks: [...PYTHON_SET, ...GO_SET, ...PLAYWRIGHT_SET],
    set: RUST_SET,
    python: false,
    go: false,
    rust: true,
    playwright: false,
    imports: [],
    notebook: false,
  },
};

/** Largest first: each kind of a chain holds less than the one before
 * it. Go's and Playwright's are beside the desktop's Python one, not below
 * it: each is the slim image with something else installed. */
export const SNAPSHOT_SIZE_ORDERS: readonly (readonly SnapshotKind[])[] = [
  ["desktop", "tablet"],
];

/** Kinds a train may leave unpinned even when complete: Go's is an
 * opt-in a desktop page offers only once it is pinned (src/page.ts), and
 * Playwright's page installs live without one (src/playwright_demo.ts).
 * Rust's is like Go's. A train without them is whole. Pinned, they are
 * checked like the rest. */
export const OPTIONAL_KINDS: readonly SnapshotKind[] = [
  "go",
  "playwright",
  "rust",
];

/** Every problem with `pins`' snapshot entries; none is a pass. With
 * `complete: false` a kind that is not pinned, or not measured yet (no
 * restorePeakMiB), is no problem -- a train between its image and its
 * captures -- and the order is checked among the kinds present. An
 * {@link OPTIONAL_KINDS} kind that is not pinned is never a problem. */
export function verifySnapshotPins(
  pins: Record<string, unknown>,
  { complete = true, rootStore }: {
    complete?: boolean;
    /** Whether the pinned kernel's root is a YurtFS store: every pin must
     * then be of a zip that carries it, and otherwise of one without;
     * undefined, either (as src/snapshot_pin.ts acceptedSnapshot). */
    rootStore?: boolean;
  } = {},
): string[] {
  const problems: string[] = [];
  const parsed: Partial<Record<SnapshotKind, SnapshotPin>> = {};
  for (const kind of SNAPSHOT_KIND_NAMES) {
    const { pinKey } = SNAPSHOT_KINDS[kind];
    const entry = pins[pinKey];
    if (entry === undefined) {
      if (complete && !OPTIONAL_KINDS.includes(kind)) {
        problems.push(`${kind}: no ${pinKey} pin`);
      }
      continue;
    }
    let pin: SnapshotPin;
    try {
      pin = parseSnapshotPin(entry);
    } catch (error) {
      problems.push(`${kind}: ${pinKey} does not parse: ${error}`);
      continue;
    }
    parsed[kind] = pin;
    const format = formatRefusal(pin.format);
    if (format !== undefined) {
      problems.push(`${kind}: the pinned snapshot ${format}`);
    }
    const store = storeRefusal(pin.store !== undefined, rootStore);
    if (store !== undefined) {
      problems.push(`${kind}: the pinned snapshot ${store}`);
    }
    const expected = SNAPSHOT_EXPECTED[kind];
    if (pin.contents === undefined) {
      problems.push(`${kind}: the pin records no contents`);
    } else {
      const names = new Set(pin.contents.packages.map((p) => p.name));
      for (const name of expected.has) {
        if (!names.has(name)) problems.push(`${kind}: lacks ${name}`);
      }
      for (const name of expected.lacks) {
        if (names.has(name)) problems.push(`${kind}: holds ${name}`);
      }
    }
    const set = pin.builtFrom.pythonSet;
    // Every snapshot installs the command line tools with its packages
    // (src/snapshot_pin.ts TOOL_PACKAGES; yurt-ports#369). One whose set
    // key names any of them must hold all of them; one made before names
    // none, and no longer matches the live index's key, so it is never
    // restored (the live check, scripts/release-snapshot.ts).
    if (set !== null && pin.contents !== undefined) {
      const inKey = new Set(
        set.slice(set.indexOf("/") + 1).split("+").map((part) =>
          part.slice(0, part.indexOf("@"))
        ),
      );
      const held = new Set(pin.contents.packages.map((p) => p.name));
      const browser = `${BROWSER_PYTHON_PACKAGE}@`;
      const keyed = keySpecs(set)
        .find((part) => part.startsWith(browser))?.split(":")[0];
      const has = pin.contents.packages
        .map((p) => `${p.name}@${p.version}-${p.build}`)
        .find((spec) => spec.startsWith(browser));
      if (keyed !== has) {
        problems.push(
          `${kind}: its Python set key has ${
            keyed ?? `no ${BROWSER_PYTHON_PACKAGE}`
          }, its packages ${has ?? "none"}`,
        );
      }
      if (TOOL_PACKAGES.some((name) => inKey.has(name))) {
        for (const name of TOOL_PACKAGES) {
          if (!inKey.has(name)) {
            problems.push(`${kind}: its Python set key lacks ${name}`);
          }
          if (!held.has(name)) problems.push(`${kind}: lacks ${name}`);
        }
      }
    }
    if (set === null) {
      problems.push(`${kind}: built with no Python set`);
    } else {
      const inSet = new Set(
        set.slice(set.indexOf("/") + 1).split("+").map((part) =>
          part.slice(0, part.indexOf("@"))
        ),
      );
      for (const name of expected.set) {
        if (!inSet.has(name)) {
          problems.push(`${kind}: its Python set key lacks ${name}`);
        }
      }
      for (const name of expected.lacks) {
        if (inSet.has(name)) {
          problems.push(`${kind}: its Python set key holds ${name}`);
        }
      }
    }
    if (pin.memoryBytes === undefined) {
      problems.push(`${kind}: the pin records no memoryBytes`);
    }
    if (complete && pin.restorePeakMiB === undefined) {
      problems.push(
        `${kind}: the pin records no restorePeakMiB (scripts/measure-boot.ts)`,
      );
    }
  }
  const measures: [string, (pin: SnapshotPin) => number | undefined][] = [
    ["size", (pin) => pin.size],
    ["memoryBytes", (pin) => pin.memoryBytes],
    ["restorePeakMiB", (pin) => pin.restorePeakMiB],
  ];
  for (const [name, of] of measures) {
    for (const order of SNAPSHOT_SIZE_ORDERS) {
      // Each measured kind against the next measured one: a kind missing
      // in between does not hide the order of the two around it.
      const measured = order.filter((kind) =>
        parsed[kind] !== undefined && of(parsed[kind]!) !== undefined
      );
      for (let i = 1; i < measured.length; i++) {
        const bigger = measured[i - 1];
        const smaller = measured[i];
        const a = of(parsed[bigger]!)!;
        const b = of(parsed[smaller]!)!;
        if (!(a > b)) {
          problems.push(
            `${name}: ${bigger} (${a}) is not larger than ${smaller} (${b})`,
          );
        }
      }
    }
  }
  return problems;
}

/** What a live restore of one kind showed. */
export type SnapshotProbe = {
  kind: SnapshotKind;
  /** The page restored the snapshot (did not boot the image instead). */
  restored: boolean;
  /** The kernel memory the restore reported, in bytes. */
  restoredBytes: number | null;
  processes: string[];
  python: boolean;
  /** The browser's build of python3 is still beside it, not in its place
   * (src/python_install.ts `useBrowserPython`). */
  browserPythonUnused: boolean;
  /** go is on the PATH. */
  go: boolean;
  /** rustc compiled ~/main.rs and the program ran. */
  rust: boolean;
  /** Why it did not, when rustc is on the PATH. */
  rustError?: string;
  /** cargo made a new project, built it offline and ran it. */
  cargo: boolean;
  /** Why it did not. */
  cargoError?: string;
  /** node loads playwright-core and yurt-chrome. */
  playwright: boolean;
  /** The standard library packages a first `go build` of the warm-up's
   * imports compiled (none on a warm cache); null when go is absent. */
  goCompiled: string[] | null;
  /** That build's seconds. */
  goBuildSeconds: number | null;
  /** The seconds of the same build again, with nothing left to compile;
   * null when go is absent or a build failed. */
  goRebuildSeconds: number | null;
  /** Why the second build failed, when it did. */
  goRebuildError?: string;
  /** Each probed module: whether it imported. */
  imports: Record<string, boolean>;
  notebook: boolean;
  memTotalKiB: number | null;
  df: string;
  /** The CPU features the restored sandbox shows; null when it shows none. */
  cpuFeatures: string[] | null;
};

/** The modules a live probe tries, on every kind. */
export const PROBED_IMPORTS = ["numpy", "zmq"];

/** The most an up-to-date `go build` may take in a restored page. It only
 * reads the build cache, so it should be fast: 3.9 to 4.1 s on the GitHub
 * runner (13 samples, one run, 2026-12-23) and 1.9 s on an Apple Silicon Mac,
 * where it took 11 to 15 s before the fix (#508). */
export const GO_REBUILD_LIMIT_SECONDS = 10;

/** Every way `probe` differs from what its kind should do. */
export function verifySnapshotProbe(
  probe: SnapshotProbe,
  pin?: SnapshotPin,
): string[] {
  const { kind } = probe;
  const expected = SNAPSHOT_EXPECTED[kind];
  const problems: string[] = [];
  if (!probe.restored) problems.push(`${kind}: not restored from its snapshot`);
  if (
    pin?.memoryBytes !== undefined && probe.restoredBytes !== null &&
    probe.restoredBytes !== pin.memoryBytes
  ) {
    problems.push(
      `${kind}: restored ${probe.restoredBytes} bytes of kernel memory, the pin says ${pin.memoryBytes}`,
    );
  }
  const features = featureProblem(probe.cpuFeatures);
  if (features !== undefined) problems.push(`${kind}: ${features}`);
  if (probe.python !== expected.python) {
    problems.push(
      `${kind}: python3 is ${probe.python ? "" : "not "}on the PATH`,
    );
  }
  if (probe.browserPythonUnused) {
    problems.push(`${kind}: python3 is not the browser's build`);
  }
  if (probe.go !== expected.go) {
    problems.push(`${kind}: go is ${probe.go ? "" : "not "}on the PATH`);
  }
  if (probe.rust !== expected.rust) {
    problems.push(
      `${kind}: rustc ${
        probe.rust ? "compiles and runs" : "does not compile and run"
      } ~/main.rs${
        probe.rustError === undefined ? "" : `: ${probe.rustError}`
      }`,
    );
  }
  if (probe.cargo !== expected.rust) {
    problems.push(
      `${kind}: cargo ${
        probe.cargo ? "builds and runs" : "does not build and run"
      } a new project offline${
        probe.cargoError === undefined ? "" : `: ${probe.cargoError}`
      }`,
    );
  }
  if (probe.playwright !== expected.playwright) {
    problems.push(
      `${kind}: node ${
        probe.playwright ? "loads" : "does not load"
      } playwright-core and yurt-chrome`,
    );
  }
  if (expected.go && probe.goCompiled !== null && probe.goCompiled.length > 0) {
    problems.push(
      `${kind}: a first go build compiled the standard library's ${
        probe.goCompiled.join(", ")
      } (the build cache is cold)`,
    );
  }
  if (probe.goRebuildError !== undefined) {
    problems.push(`${kind}: ${probe.goRebuildError}`);
  }
  if (
    expected.go && probe.goRebuildSeconds !== null &&
    probe.goRebuildSeconds > GO_REBUILD_LIMIT_SECONDS
  ) {
    problems.push(
      `${kind}: an up-to-date go build took ${probe.goRebuildSeconds} s, the limit is ${GO_REBUILD_LIMIT_SECONDS} s`,
    );
  }
  for (const [module, imported] of Object.entries(probe.imports)) {
    const should = expected.imports.includes(module);
    if (imported !== should) {
      problems.push(
        `${kind}: import ${module} ${imported ? "works" : "fails"}`,
      );
    }
  }
  if (probe.notebook !== expected.notebook) {
    problems.push(
      `${kind}: the Notebook ${probe.notebook ? "started" : "did not start"}`,
    );
  }
  return problems;
}

const DESCRIPTOR: Record<SnapshotKind, string | undefined> = {
  desktop: undefined,
  tablet: "iPad Pro 11",
  go: undefined,
  playwright: undefined,
  rust: undefined,
};

/** A program unlike the warm-up's own (src/capture_outcome.ts
 * GO_WARMUP_PROGRAM), importing only its packages: its first build must
 * compile its own package and nothing of the standard library. */
export const GO_PROBE_PROGRAM = [
  "package main",
  "",
  'import ("bufio"; "fmt"; "os"; "strings")',
  "",
  "func main() {",
  "\tr := bufio.NewReader(os.Stdin)",
  "\tname, _ := r.ReadString(10)",
  '\tfmt.Printf("hello, %s\\n", strings.ToUpper(strings.TrimSpace(name)))',
  "}",
  "",
].join("\n");

/** The packages `go build -x`'s output (`-x` echoes each compile with its
 * `-p <import path>`) compiled, the program's own `main` aside. */
export function compiledPackages(buildLog: string): string[] {
  return [
    ...buildLog.matchAll(/\/compile\b[^\n]* -p ([^\s]+)/g),
  ].map((match) => match[1]).filter((path) => path !== "main");
}

type PageYurt = {
  ready: Promise<unknown>;
  exec(
    command: string,
    opts?: { timeoutMs?: number },
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
};

async function probeKind(
  kind: SnapshotKind,
  url: string,
): Promise<SnapshotProbe> {
  const { chromium, devices } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const name = DESCRIPTOR[kind];
    const context = await browser.newContext(
      name === undefined ? {} : devices[name],
    );
    const page = await context.newPage();
    const logs: string[] = [];
    page.on("console", (message) => logs.push(message.text()));
    await page.goto(`${url}/?start&${kindQuery(kind)}`);
    await page.waitForFunction(
      () => (globalThis as { yurt?: unknown }).yurt !== undefined,
      undefined,
      { timeout: 60_000 },
    );
    await page.evaluate(() =>
      (globalThis as unknown as { yurt: PageYurt }).yurt.ready
    );
    const exec = (command: string, timeoutMs = 120_000) =>
      page.evaluate(
        ([line, timeout]) =>
          (globalThis as unknown as { yurt: PageYurt }).yurt.exec(line, {
            timeoutMs: timeout,
          }),
        [command, timeoutMs] as const,
      );
    const python = (await exec("command -v python3")).code === 0;
    const browserPythonUnused =
      (await exec(`[ -e ${BROWSER_PYTHON_PATH} ]`)).code === 0;
    const imports: Record<string, boolean> = {};
    for (const module of PROBED_IMPORTS) {
      imports[module] = python &&
        (await exec(`python3 -c 'import ${module}'`)).code === 0;
    }
    const go = (await exec("command -v go")).code === 0;
    const playwright = (await exec(
      `node -e 'require("yurt-chrome"); require("playwright-core")'`,
    )).code === 0;
    let rust = false;
    let rustError: string | undefined;
    if ((await exec("command -v rustc")).code === 0) {
      const built = await exec(
        "cd /tmp && rustc -o rust-probe ~/main.rs 2>&1 && ./rust-probe; " +
          "code=$?; rm -f rust-probe; exit $code",
        10 * 60_000,
      );
      rust = built.code === 0;
      if (!rust) {
        rustError = `exited ${built.code}: ${built.stdout.slice(-300)}`;
      }
    }
    let cargo = false;
    let cargoError: string | undefined;
    if ((await exec("command -v cargo")).code === 0) {
      const built = await exec(cargoCheckLine(), 10 * 60_000);
      cargo = built.code === 0;
      if (!cargo) {
        cargoError = `exited ${built.code}: ${built.stdout.slice(-300)}`;
      }
    } else if (kind === "rust") {
      cargoError = "cargo is not on the PATH";
    }
    let goCompiled: string[] | null = null;
    let goBuildSeconds: number | null = null;
    let goRebuildSeconds: number | null = null;
    let goRebuildError: string | undefined;
    if (go) {
      await page.evaluate(
        (text) =>
          (globalThis as unknown as {
            yurt: { fs: { write(p: string, d: string): Promise<void> } };
          }).yurt.fs.write("/tmp/go-probe.go", text),
        GO_PROBE_PROGRAM,
      );
      const started = Date.now();
      // Bounded well past a warm build (seconds), short of a cold one.
      const build = await exec(
        "cd /tmp && go build -x -o /tmp/go-probe go-probe.go 2>&1",
        10 * 60_000,
      );
      goBuildSeconds = Math.round((Date.now() - started) / 1000);
      goCompiled = build.code === 0
        ? compiledPackages(build.stdout)
        : [`(go build exited ${build.code}: ${build.stdout.slice(-300)})`];
      if (build.code === 0) {
        const again = Date.now();
        const rebuild = await exec(
          "cd /tmp && go build -o /tmp/go-probe go-probe.go 2>&1",
        );
        if (rebuild.code === 0) {
          goRebuildSeconds = Math.round((Date.now() - again) / 100) / 10;
          console.log(
            `${kind}: an up-to-date go build took ${goRebuildSeconds} s (limit ${GO_REBUILD_LIMIT_SECONDS} s)`,
          );
        } else {
          goRebuildError = `a second go build exited ${rebuild.code}: ${
            rebuild.stdout.slice(-300)
          }`;
        }
      }
    }
    let notebook = false;
    if (kind === "desktop") {
      notebook = await page.waitForFunction(
        () =>
          document.querySelector("[data-testid=notebook-status]")
            ?.textContent === "ready",
        undefined,
        { timeout: 300_000, polling: 250 },
      ).then(() => true, () => false);
    } else {
      // Given the time a desktop's start takes after its shell, so a
      // late start shows.
      notebook = await page.waitForFunction(
        () =>
          document.querySelector("[data-testid=notebook-status]")
            ?.textContent === "ready",
        undefined,
        { timeout: 30_000, polling: 250 },
      ).then(() => true, () => false);
    }
    // After the Notebook's start, so its kernel shows.
    const ps = await exec("ps -o pid,user,args");
    const meminfo = (await exec("cat /proc/meminfo")).stdout;
    const df = (await exec("df -k")).stdout.trim();
    const cpuinfo = (await exec("cat /proc/cpuinfo")).stdout;
    const line = logs.find((text) => /bytes of kernel memory/.test(text));
    const refusal = logs.find((text) => /booting the image instead/.test(text));
    if (refusal !== undefined) console.error(`${kind}: ${refusal}`);
    const bytes = line?.match(/(\d+) bytes of kernel memory/)?.[1];
    const memTotal = meminfo.match(/MemTotal:\s+(\d+)/)?.[1];
    return {
      kind,
      restored: line !== undefined && refusal === undefined,
      restoredBytes: bytes === undefined ? null : Number(bytes),
      processes: ps.stdout.trim().split("\n").slice(1).map((row) => row.trim()),
      python,
      browserPythonUnused,
      go,
      rust,
      rustError,
      cargo,
      cargoError,
      playwright,
      goCompiled,
      goBuildSeconds,
      goRebuildSeconds,
      goRebuildError,
      imports,
      notebook,
      memTotalKiB: memTotal === undefined ? null : Number(memTotal),
      df,
      cpuFeatures: cpuFeatures(cpuinfo),
    };
  } finally {
    await browser.close();
  }
}

/** Checks a snapshot just captured (its file at its place in
 * public/snapshot/), before it is published or pinned, and throws an error
 * with every problem found: its `pin` entry
 * (verifySnapshotPins) and what a page that pins it restores
 * (verifySnapshotProbe). `pins` is artifacts/pins.json, which does not name
 * it yet; the page must be bundled (scripts/serve.ts ensureBundle).
 * scripts/release-snapshot.ts runs it, so the release workflow does. A
 * restorePeakMiB is not asked for: scripts/measure-boot.ts measures it on
 * the pinned snapshot, later. */
export async function verifyCapturedSnapshot(
  kind: SnapshotKind,
  pin: SnapshotPin,
  pins: Record<string, unknown>,
  probe: typeof probeKind = probeKind,
): Promise<void> {
  // Only this kind's entry: another may be of an older train or shape.
  const withPin = { ...pins };
  for (const name of SNAPSHOT_KIND_NAMES) {
    delete withPin[SNAPSHOT_KINDS[name].pinKey];
  }
  withPin[SNAPSHOT_KINDS[kind].pinKey] = pin;
  const { kernelRootIsStore } = await import("./lib/snapshot_file.ts");
  const problems = verifySnapshotPins(withPin, {
    complete: false,
    rootStore: kernelRootIsStore(pins),
  });
  const { servePageWithPins } = await import("./serve.ts");
  const server = servePageWithPins(withPin);
  try {
    const shown = await probe(kind, `http://127.0.0.1:${server.addr.port}`);
    console.log(JSON.stringify(shown));
    problems.push(...verifySnapshotProbe(shown, pin));
  } finally {
    await server.shutdown();
  }
  if (problems.length > 0) {
    throw new Error(
      `the ${kind} snapshot failed its checks; this run did not publish or pin it (if ${pin.release} is already published, every run reuses it: delete that release and its tag by hand if it is bad):\n${
        problems.join("\n")
      }`,
    );
  }
}

if (import.meta.main) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const pins = JSON.parse(
    await Deno.readTextFile(join(root, "artifacts/pins.json")),
  );
  const { kernelRootIsStore } = await import("./lib/snapshot_file.ts");
  const problems = verifySnapshotPins(pins, {
    rootStore: kernelRootIsStore(pins),
  });
  const pinOf = (kind: SnapshotKind): SnapshotPin | undefined => {
    try {
      return parseSnapshotPin(pins[SNAPSHOT_KINDS[kind].pinKey]);
    } catch {
      return undefined;
    }
  };
  if (Deno.args.includes("--files")) {
    const { sha256Hex } = await import("../src/integrity.ts");
    const { partDigests } = await import("../src/image_parts.ts");
    const { snapshotHeaderFacts } = await import("../src/sandbox_snapshot.ts");
    for (const kind of SNAPSHOT_KIND_NAMES) {
      const pin = pinOf(kind);
      if (pin === undefined) continue;
      const path = join(root, "public", SNAPSHOT_KINDS[kind].name);
      const bytes = await Deno.readFile(path).catch(() => undefined);
      if (bytes === undefined) {
        problems.push(`${kind}: no file ${path}`);
        continue;
      }
      if (await sha256Hex(bytes) !== pin.sha256) {
        problems.push(`${kind}: ${path} is not the pinned file`);
      }
      // The page checks each part the site publishes against these.
      if (
        JSON.stringify(await partDigests(bytes)) !== JSON.stringify(pin.parts)
      ) {
        problems.push(`${kind}: ${path}'s parts are not the pinned parts`);
      }
      const facts = await snapshotHeaderFacts(new Blob([bytes]).stream());
      if (facts.memoryBytes !== pin.memoryBytes) {
        problems.push(
          `${kind}: the file's memoryBytes ${facts.memoryBytes} is not the pin's ${pin.memoryBytes}`,
        );
      }
      if (JSON.stringify(facts.contents) !== JSON.stringify(pin.contents)) {
        problems.push(`${kind}: the file's contents are not the pin's`);
      }
    }
  }
  if (Deno.args.includes("--live")) {
    const at = Deno.args.indexOf("--kind");
    const only = at < 0 ? undefined : (Deno.args[at + 1] ?? "") as SnapshotKind;
    if (only !== undefined && !SNAPSHOT_KIND_NAMES.includes(only)) {
      console.error(
        `--kind takes one of ${SNAPSHOT_KIND_NAMES.join(", ")}, not ${only}`,
      );
      Deno.exit(2);
    }
    const { ensureBundle } = await import("./serve.ts");
    const { handlePlaygroundRequest } = await import("../src/serve.ts");
    await ensureBundle();
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen: () => {} },
      handlePlaygroundRequest,
    );
    try {
      for (const kind of SNAPSHOT_KIND_NAMES) {
        if (only !== undefined && kind !== only) continue;
        const probe = await probeKind(
          kind,
          `http://127.0.0.1:${server.addr.port}`,
        );
        console.log(JSON.stringify(probe));
        problems.push(...verifySnapshotProbe(probe, pinOf(kind)));
      }
    } finally {
      await server.shutdown();
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`snapshot: ${problem}`);
    Deno.exit(1);
  }
  console.log("snapshots verified: " + SNAPSHOT_KIND_NAMES.join(", "));
}
