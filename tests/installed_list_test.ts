import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  FRESH_SANDBOX,
  freshSandboxFailed,
  INSTALLED_DB_PATH,
  INSTALLED_LIST_PATH,
  installedMarks,
  installedNames,
  installedReleases,
  installedReport,
  installedReporter,
  type SandboxFiles,
} from "../src/installed_list.ts";

const LIST = "ca-certificates\t2026.9.25\tyurt_0\n" +
  "git\t2.55.0\tyurt_0\n" +
  "python\t3.14.7\tyurt_0\n";
const encode = (text: string) => new TextEncoder().encode(text);

/** A sandbox's files: `readWhole` as one VFS read answers. */
function files(have: Record<string, string>): SandboxFiles {
  return {
    readWhole: (path) =>
      Promise.resolve(
        have[path] === undefined ? undefined : encode(have[path]),
      ),
    exists: (path) => Promise.resolve(have[path] !== undefined),
    isFile: (path) => Promise.resolve(have[path] !== undefined),
  };
}

Deno.test("installedNames is the first field of each NAME<TAB>VERSION<TAB>BUILD line", () => {
  assertEquals(
    installedNames(encode(LIST)),
    ["ca-certificates", "git", "python"],
  );
  // An empty list: nothing installed.
  assertEquals(installedNames(new Uint8Array()), []);
  // A last line without its newline is still a line.
  assertEquals(installedNames(encode("rtk\t0.50.0\t1")), ["rtk"]);
  // An older pkg's row: an odd name, an empty build. Only NAME must be there.
  assertEquals(installedNames(encode("Old_Name\t1\t\n")), ["Old_Name"]);
});

Deno.test("installedNames refuses a broken list", () => {
  // pkg replaces the list whole, by a rename: a bad line is a broken list,
  // refused rather than half read.
  for (
    const bad of [
      "git 2.55.0 yurt_0\n",
      "git\t2.55.0\n",
      "git\t2.55.0\tyurt_0\textra\n",
      "\t2.55.0\tyurt_0\n",
      "git\t2.55.0\tyurt_0\n\n",
    ]
  ) {
    assertThrows(
      () => installedNames(encode(bad)),
      Error,
      "is not NAME<TAB>VERSION<TAB>BUILD",
      JSON.stringify(bad),
    );
  }
  assertThrows(
    () => installedNames(encode(LIST + "broken\n")),
    Error,
    "line 4",
  );
  // Not UTF-8: refused, not read with replacement characters.
  assertThrows(
    () => installedNames(new Uint8Array([0x67, 0xff, 0x09, 0x31, 0x09, 0x31])),
    Error,
    "pkg's installed list is broken: not UTF-8",
  );
});

Deno.test("installedReport is the list's names, or why they cannot be told", async () => {
  assertEquals(
    await installedReport(files({ [INSTALLED_LIST_PATH]: LIST })),
    { type: "pkg-installed", names: ["ca-certificates", "git", "python"] },
  );
  assertEquals(
    await installedReport(
      files({ [INSTALLED_LIST_PATH]: "", [INSTALLED_DB_PATH]: "db" }),
    ),
    { type: "pkg-installed", names: [] },
  );
  // No list and no database: no pkg state, nothing installed.
  assertEquals(await installedReport(files({})), {
    type: "pkg-installed",
    names: [],
  });
  // A database without a list: a pkg that keeps none (the images before
  // yurt-pkg#59), or one whose write of it failed. Unknown, never nothing
  // installed; and expected, so quiet.
  assertEquals(
    await installedReport(files({ [INSTALLED_DB_PATH]: "db" })),
    { type: "pkg-installed", unlisted: true },
  );
  // A broken list, and a read that fails.
  assertEquals(
    await installedReport(files({ [INSTALLED_LIST_PATH]: "broken\n" })),
    {
      type: "pkg-installed",
      error: "pkg's installed list: line 1 is not NAME<TAB>VERSION<TAB>BUILD",
    },
  );
  assertEquals(
    await installedReport({
      readWhole: () => Promise.reject(new Error("read /x: is a directory")),
      exists: () => Promise.resolve(true),
      isFile: () => Promise.resolve(true),
    }),
    { type: "pkg-installed", error: "read /x: is a directory" },
  );
});

/** The Packages panel's marks, driven as the page drives them; each
 * render recorded as [names marked, the note]. */
function panel() {
  const renders: [string[], string | undefined][] = [];
  const notes: string[] = [];
  let asks = 0;
  const marks = installedMarks(
    () => asks++,
    (known) => renders.push([[...known].sort(), notes.at(-1) || undefined]),
    (note) => notes.push(note),
  );
  return { marks, renders, notes, asks: () => asks };
}

Deno.test("the panel asks for a read every time it opens", () => {
  const { marks, asks } = panel();
  marks.opened();
  marks.opened();
  assertEquals(asks(), 2);
});

Deno.test("the panel marks what a list names, and an install's guess until the list says", () => {
  const { marks, renders } = panel();
  marks.report({ type: "pkg-installed", names: ["git"] });
  assertEquals(renders.at(-1), [["git"], undefined]);
  // An install: its plan's names at once...
  marks.installed(marks.installStarted(), ["jq", "libonig"]);
  assertEquals(renders.at(-1), [["git", "jq", "libonig"], undefined]);
  // ...until the read after it, which wins.
  marks.report({ type: "pkg-installed", names: ["git", "jq"] });
  assertEquals(renders.at(-1), [["git", "jq"], undefined]);
});

Deno.test("the panel keeps its own marks, quietly, when pkg keeps no list", () => {
  const { marks, renders } = panel();
  marks.installed(marks.installStarted(), ["rtk"]);
  marks.report({ type: "pkg-installed", unlisted: true });
  // No note: on an image before yurt-pkg#59 this is every read.
  assertEquals(renders.at(-1), [["rtk"], undefined]);
});

Deno.test("the panel clears its marks and says why when they cannot be told", () => {
  const note = (why: string) =>
    `cannot tell which packages are installed: ${why}`;
  const { marks, renders } = panel();
  marks.report({ type: "pkg-installed", names: ["git"] });
  marks.report({ type: "pkg-installed", error: "broken" });
  assertEquals(renders.at(-1), [[], note("broken")]);
  // The next read that works hides the note.
  marks.report({ type: "pkg-installed", names: ["git"] });
  assertEquals(renders.at(-1), [["git"], undefined]);
  // A fresh sandbox, and one that did not boot.
  marks.report(FRESH_SANDBOX);
  assertEquals(renders.at(-1), [[], note("a fresh sandbox is starting")]);
  marks.report(freshSandboxFailed("not crossOriginIsolated"));
  assertEquals(renders.at(-1), [
    [],
    note("a fresh sandbox did not start: not crossOriginIsolated"),
  ]);
});

Deno.test("an install in a dropped sandbox marks nothing in the fresh one", () => {
  const { marks, renders } = panel();
  const started = marks.installStarted();
  marks.report(FRESH_SANDBOX);
  marks.installed(started, ["rtk"]);
  assertEquals(renders.at(-1)?.[0], []);
  // One started in the fresh sandbox does.
  marks.installed(marks.installStarted(), ["jq"]);
  assertEquals(renders.at(-1)?.[0], ["jq"]);
});

Deno.test("the coordinator reports reads of the in-tab sandbox, a dropped sandbox, and a failed fresh boot", async () => {
  const posted: unknown[] = [];
  let current: SandboxFiles | undefined = files({
    [INSTALLED_LIST_PATH]: LIST,
  });
  const reporter = installedReporter(
    (report) => posted.push(report),
    () => current,
  );
  await reporter.read();
  assertEquals(posted.at(-1), {
    type: "pkg-installed",
    names: ["ca-certificates", "git", "python"],
  });
  reporter.dropped();
  assertEquals(posted.at(-1), FRESH_SANDBOX);
  reporter.freshFailed("boom");
  assertEquals(posted.at(-1), freshSandboxFailed("boom"));
  // No in-tab sandbox (the desktop app's, or none yet): nothing to read.
  current = undefined;
  const before = posted.length;
  await reporter.read();
  assertEquals(posted.length, before);
});

Deno.test("the coordinator reports at boot, after every install, on a panel open, and on a fresh sandbox", () => {
  // Which lifecycle points call the reporter: read from the worker's
  // source, scoped to each point's own code (the worker cannot run here).
  const worker = Deno.readTextFileSync(
    new URL("../src/coordinator_worker.ts", import.meta.url),
  );
  const body = (from: string, to: string) => {
    const start = worker.indexOf(from);
    assert(start >= 0, from);
    return worker.slice(start, worker.indexOf(to, start));
  };
  assert(
    /packageSession = session;\s*void installed\.read\(\);/.test(
      body("booted: (session) =>", "},"),
    ),
  );
  assert(
    // The function's last statement: after every install, failed or not.
    /finally \{\s*await installed\.read\(\);\s*\}$/.test(
      body("async function servePackages", "\n}\n"),
    ),
  );
  assert(
    /finally \{[^}]*await installed\.read\(\);\s*\}\s*\};\s*$/.test(
      body("installPython = python === undefined", "  /** Boot, install"),
    ),
  );
  assert(
    /if \(msg\.type === "pkg-read-installed"\) await installed\.read\(\);/
      .test(worker),
  );
  assert(
    /^\s*installed\.dropped\(\);/m.test(body("const dropSandbox", "\n  };\n")),
  );
  assert(
    /installed\.freshFailed\(bootError \?\? "unknown"\);/.test(
      body(
        "if (packageSession === undefined) {\n        pythonMissing",
        "\n      }\n",
      ),
    ),
  );
});

Deno.test("the page reports, asks on open, guesses per install, and renders new rows", () => {
  // Where the page calls the panel's marks: read from its source, scoped
  // to each point's own code (the page needs a DOM to run).
  const page = Deno.readTextFileSync(
    new URL("../src/page.ts", import.meta.url),
  );
  const body = (from: string, to: string) => {
    const start = page.indexOf(from);
    assert(start >= 0, from);
    return page.slice(start, page.indexOf(to, start));
  };
  // Every report the coordinator posts reaches the marks.
  assert(
    /^if \(msg\.type === "pkg-installed"\) \{\s*lookForPandas\("reset" in msg\);\s*installedPanel\.report\(msg\);\s*$/
      .test(body('if (msg.type === "pkg-installed")', "\n    }\n")),
  );
  // Every open of the panel asks for a read, before anything else.
  assert(
    /^const show = async \(\) => \{\s*installedPanel\.opened\(\);/.test(
      body("const show = async", "\n  };\n"),
    ),
  );
  // An install's sandbox is taken before it is awaited, and its guess is
  // given back with it after.
  const install = body("const install = async", "\n  };\n");
  const started = install.indexOf(
    "const started = installedPanel.installStarted();",
  );
  const awaited = install.indexOf("await packageInstall(");
  const guessed = install.indexOf("installedPanel.installed(started,");
  assert(started >= 0 && awaited > started && guessed > awaited, install);
  // The rows, once built, show the current marks.
  assert(
    /rows\.set\(name, \{ row, button, done, refused \}\);\s*\}\s*installedPanel\.render\(\);\s*$/
      .test(
        body("for (const { name, version, size } of offered)", "\n  };\n"),
      ),
  );
});

Deno.test("the panel writes its note only when the note changes", () => {
  const { marks, notes } = panel();
  marks.report({ type: "pkg-installed", error: "broken" });
  marks.report({ type: "pkg-installed", error: "broken" });
  marks.render();
  marks.installed(marks.installStarted(), ["jq"]);
  assertEquals(notes, ["cannot tell which packages are installed: broken"]);
  // Gone with a read that works (empty: the line collapses), once.
  marks.report({ type: "pkg-installed", names: [] });
  marks.report({ type: "pkg-installed", unlisted: true });
  assertEquals(notes.at(-1), "");
  assertEquals(notes.length, 2);
});

Deno.test("the read chain's ends: the page asks with pkg-read-installed, the in-tab session reads its VFS", () => {
  const source = (file: string) =>
    Deno.readTextFileSync(new URL(`../src/${file}`, import.meta.url));
  assert(
    /askInstalled = \(\) =>\s*worker\.postMessage\(\{ type: "pkg-read-installed" \}\);/
      .test(source("page.ts")),
  );
  const boot = source("boot.ts");
  const files = boot.slice(
    boot.indexOf("    files: {"),
    boot.indexOf("\n    },", boot.indexOf("    files: {")),
  );
  assert(
    /readWhole: \(path\) =>\s*new Promise\(\(resolve\) => resolve\(vfsReadWhole\(mk, path\)\)\)/
      .test(files),
    files,
  );
  assert(
    /exists: \(path\) =>\s*new Promise\(\(resolve\) => resolve\(vfsStat\(mk, path\) !== undefined\)\)/
      .test(files),
    files,
  );
});

Deno.test("the panel renders marks on its buttons and the note on its line", () => {
  const page = Deno.readTextFileSync(
    new URL("../src/page.ts", import.meta.url),
  );
  const start = page.indexOf("function wirePackages(");
  const wiring = page.slice(start, page.indexOf("\n}\n", start));
  assert(
    /renderInstalled = \(known\) => \{[^]*?const installed = new Set\(known\);[^]*?groupPackages\(\s*names,\s*installed,\s*inImage,\s/
      .test(wiring),
  );
  assert(
    /showInstalledNote = \(note\) => installedError\.textContent = note;/
      .test(wiring),
  );
});

Deno.test("the note's line stays in the accessibility tree when empty", () => {
  const html = Deno.readTextFileSync(
    new URL("../public/index.html", import.meta.url),
  );
  // Its element: a live status region, never hidden.
  const element = html.slice(
    html.lastIndexOf("<p", html.indexOf('id="packages-installed-error"')),
    html.indexOf(">", html.indexOf('id="packages-installed-error"')) + 1,
  );
  assert(/role="status"/.test(element) && /aria-live="polite"/.test(element));
  assert(!/\bhidden\b/.test(element), element);
  // Every rule that names it: collapsed by margin, never display:none or
  // visibility:hidden, which drop it from the tree as `hidden` does.
  const rules = [...html.matchAll(/#packages-installed-error[^{]*\{([^}]*)\}/g)]
    .map((match) => match[1]);
  assert(rules.length > 0);
  for (const rule of rules) {
    assert(!/display:\s*none|visibility:\s*hidden/.test(rule), rule);
  }
  assert(rules.some((rule) => /margin:\s*0\b/.test(rule)));
});

Deno.test("the sandbox's installed releases, for pinning a set to what pkg already has", async () => {
  const files = (list?: string): SandboxFiles => ({
    readWhole: () =>
      Promise.resolve(
        list === undefined ? undefined : new TextEncoder().encode(list),
      ),
    exists: () => Promise.resolve(false),
    isFile: () => Promise.resolve(false),
  });
  assertEquals(
    await installedReleases(
      files("ca-certificates\t2026.9.25\tyurt_0\npython\t3.14.7\tyurt_0\n"),
    ),
    [
      { name: "ca-certificates", version: "2026.9.25", build: "yurt_0" },
      { name: "python", version: "3.14.7", build: "yurt_0" },
    ],
  );
  // No list: nothing installed.
  assertEquals(await installedReleases(files()), []);
  // No files of the page's own (the desktop app): cannot tell.
  assertEquals(await installedReleases(undefined), undefined);
  // A broken list is said, not taken for nothing installed.
  await assertRejects(
    () => installedReleases(files("python 3.14.7\n")),
    Error,
    "NAME<TAB>VERSION<TAB>BUILD",
  );
});
