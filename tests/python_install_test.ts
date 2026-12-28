import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  type Catalog,
  InstallStalled,
  type RunWatch,
} from "../src/packages.ts";
import { parsePins } from "../src/pins.ts";
import {
  IndexUnreadable,
  liveAnswers,
  liveLayerKey,
  livePythonSet,
  NO_COMPLETE_SET,
  PYTHON_LABEL,
  PYTHON_SET,
  pythonInstallRequest,
  pythonInstallState,
  recordedSeal,
  sealId,
  useBrowserPython,
} from "../src/python_install.ts";

const artifact = {
  repo: "YurtOS/yurt-ports",
  rev: "r",
  build: "b",
  path: "p",
  sha256: "a".repeat(64),
};
const base = { kernelWasm: artifact, image: artifact };

Deno.test("pins without a slim image: nothing to install, as before", () => {
  const pins = parsePins(base);
  assertEquals(pins.browserImage, undefined);
  assertEquals(pythonInstallRequest(pins), undefined);
  assertEquals(pythonInstallState(pins).available, false);
  assertEquals(pythonInstallState(undefined).available, false);
});

Deno.test("a slim image installs the Python set, Python first, from the live index", () => {
  const pins = parsePins({
    ...base,
    browserImage: { ...artifact, sha256: "D".repeat(64) },
  });
  assertEquals(pins.browserImage?.sha256, "d".repeat(64));
  assertEquals(pythonInstallRequest(pins), {
    label: PYTHON_LABEL,
    // The command line tools the slim image has no more (yurt-ports#369)
    // come with the set, in the same pkg install.
    set: [
      "python",
      "numpy",
      "pyzmq",
      "jupyter-kernel",
      "python-browser",
      "zsh",
      "make",
      "jq",
      "sqlite",
      "zstd",
      "xz",
    ],
    // A stored install is kept per slim image (src/python_layer.ts).
    image: "d".repeat(64),
  });
  assertEquals(PYTHON_SET[0], "python");
  assertEquals(pythonInstallState(pins), { available: true, reason: "" });
});

Deno.test("the browser's interpreter takes python3's place; without it python3 stays", async () => {
  // The script itself, in a scratch root and without sudo.
  const root = await Deno.makeTempDir();
  const run = async (_files: unknown[], script: string) => {
    const { code, stdout, stderr } = await new Deno.Command("sh", {
      args: [
        "-c",
        script.replaceAll("/usr/local", root).replace("sudo ", ""),
      ],
    }).output();
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    return { code, stdout: text(stdout), stderr: text(stderr) };
  };
  const browser = `${root}/lib/yurt/python3-browser.wasm`;
  const python3 = `${root}/bin/python3`;
  const warned: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args) => warned.push(args);
  try {
    await Deno.mkdir(`${root}/bin`);
    await Deno.mkdir(`${root}/lib/yurt`, { recursive: true });
    await Deno.writeTextFile(python3, "ordinary");
    // A second run: nothing to move.
    assertEquals(
      await useBrowserPython({ stageAndRun: run }, PYTHON_SET),
      true,
    );
    assertEquals(await Deno.readTextFile(python3), "ordinary");
    await Deno.writeTextFile(browser, "browser", { mode: 0o755 });
    assertEquals(
      await useBrowserPython({ stageAndRun: run }, PYTHON_SET),
      true,
    );
    assertEquals(await Deno.readTextFile(python3), "browser");
    assertEquals((await Deno.stat(python3)).mode! & 0o777, 0o755);
    // Moved: one interpreter in the tab's memory, not two.
    await assertRejects(() => Deno.stat(browser), Deno.errors.NotFound);
    assertEquals(warned, []);
    // A failure is said, and fails no install.
    assertEquals(
      await useBrowserPython({
        stageAndRun: () =>
          Promise.resolve({ code: 1, stdout: "", stderr: "no root" }),
      }, PYTHON_SET),
      false,
    );
    assertEquals(
      await useBrowserPython({
        stageAndRun: () => Promise.reject(new Error("no spawn")),
      }, PYTHON_SET),
      false,
    );
    assertEquals(warned.length, 2);
  } finally {
    console.warn = warn;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a sandbox that stops answering during the move is a stalled install", async () => {
  // As runStaged (src/session_packages.ts): a run given up on rejects.
  const hung = (beats: number) => ({
    stageAndRun: (_files: unknown[], _script: string, watch?: RunWatch) =>
      new Promise<never>((_, reject) => {
        let left = beats;
        const beat = setInterval(() => {
          if (left-- > 0) watch!.alive();
        }, 20);
        watch!.signal.addEventListener("abort", () => {
          clearInterval(beat);
          reject(new Error("the install stopped watching this run"));
        });
      }),
  });
  await assertRejects(
    () => useBrowserPython(hung(0), PYTHON_SET, 50),
    InstallStalled,
  );
  // While it beats, it is not stalled.
  const start = performance.now();
  await assertRejects(
    () => useBrowserPython(hung(10), PYTHON_SET, 100),
    InstallStalled,
  );
  assertEquals(performance.now() - start >= 250, true);
  // A run reads the signal only while its script runs: one that never starts,
  // or whose clean-up never ends, is given up on as well.
  const deaf = { stageAndRun: () => new Promise<never>(() => {}) };
  await assertRejects(
    () => useBrowserPython(deaf, PYTHON_SET, 50),
    InstallStalled,
  );
});

Deno.test("a set without the browser's interpreter runs nothing after its install", async () => {
  const stageAndRun = () => Promise.reject(new Error("a run"));
  assertEquals(await useBrowserPython({ stageAndRun }, ["go"]), true);
});

Deno.test("only an install with the browser's interpreter is kept for later visits", async () => {
  // A scoped source check (the worker is not loadable in a test).
  const source = await Deno.readTextFile(
    new URL("../src/coordinator_worker.ts", import.meta.url),
  );
  assertEquals(
    /if \(\s*await useBrowserPython\(workerPackageHost\(session\), python\.set\)\s*\) \{\s*between\.after\(\);\s*\}/
      .test(source),
    true,
  );
  assertEquals(source.split("between.after").length, 2);
});

Deno.test("a slim image pin is an artifact pin like the others", () => {
  assertThrows(() =>
    parsePins({ ...base, browserImage: { ...artifact, sha256: "" } })
  );
});

Deno.test("only a set the index does not offer is 'no complete set'; a crash is thrown", async () => {
  const catalog = (versions: unknown[]) =>
    ({
      metadata: new Map([["python", { file: { versions } }]]),
    }) as unknown as Catalog;
  const request = { set: ["python"], image: "img" };
  // Answered, without the set.
  assertEquals(
    await livePythonSet(request, 1000, () => Promise.resolve(catalog([]))),
    NO_COMPLETE_SET,
  );
  // Not downloaded: no verdict.
  assertEquals(
    await livePythonSet(
      request,
      1000,
      () => Promise.reject(new IndexUnreadable("down")),
    ),
    undefined,
  );
  // Downloaded, but not an index the page can parse: no answer either.
  assertEquals(
    await livePythonSet(
      request,
      1000,
      () => Promise.reject(new SyntaxError("index.json is not JSON")),
    ),
    undefined,
  );
  // A catalog the code cannot read is a crash, not an answer.
  await assertRejects(
    () =>
      livePythonSet(
        request,
        1000,
        () => Promise.resolve({ metadata: null } as unknown as Catalog),
      ),
    TypeError,
  );
});

Deno.test("a pythonSeal entry of another shape is left out of the pins, not a failed boot", () => {
  for (const pythonSeal of [{ sha256: 7 }, "seal", null, { release: "r" }]) {
    const pins = parsePins({ ...base, pythonSeal });
    assertEquals(pins.pythonSeal, undefined, JSON.stringify(pythonSeal));
  }
  assertEquals(
    parsePins({ ...base, pythonSeal: { sha256: "AB".repeat(32) } }).pythonSeal,
    { sha256: "ab".repeat(32) },
  );
});

Deno.test("an index that cannot be had keeps its cause and is said, not silent", async () => {
  const cause = new SyntaxError("index.json is not JSON");
  await assertRejects(
    async () => {
      try {
        await liveLayerKey(
          "img",
          ["python"],
          1000,
          () => Promise.reject(cause),
        );
      } catch (error) {
        assertEquals((error as Error).cause, cause);
        throw error;
      }
    },
    IndexUnreadable,
  );
  const said: unknown[][] = [];
  const info = console.info;
  console.info = (...args: unknown[]) => said.push(args);
  try {
    assertEquals(
      await livePythonSet(
        { set: ["python"], image: "img" },
        1000,
        () => Promise.reject(cause),
      ),
      undefined,
    );
  } finally {
    console.info = info;
  }
  assertEquals(said.length, 1);
  assertEquals((said[0][1] as Error).cause, cause);
});

Deno.test("one boot's two questions to the live index come from one read of it", async () => {
  let loads = 0;
  const catalog = { metadata: new Map() } as unknown as Catalog;
  const live = liveAnswers({ set: ["python"], image: "img" }, () => {
    loads++;
    return Promise.resolve(catalog);
  });
  assertEquals(await live.pythonSet(), NO_COMPLETE_SET);
  assertEquals(await live.layerKey(), undefined);
  assertEquals(loads, 1);
  // A page that installs no Python asks nothing.
  const none = liveAnswers(undefined, () => {
    loads++;
    return Promise.resolve(catalog);
  });
  assertEquals(await none.pythonSet(), null);
  assertEquals(await none.layerKey(), undefined);
  assertEquals(loads, 1);
});

Deno.test("a boot keeps its read of the live index, a failed one included, until the install's question is answered", async () => {
  const catalog = { metadata: new Map() } as unknown as Catalog;
  const reads: ("fail" | "ok")[] = ["fail", "ok", "ok"];
  let loads = 0;
  const live = liveAnswers({ set: ["python"], image: "img" }, () => {
    const result = reads[loads++];
    return result === "fail"
      ? Promise.reject(new TypeError("network down"))
      : Promise.resolve(catalog);
  });
  const info = console.info;
  console.info = () => {};
  try {
    // The snapshot's question fails; the install's, in the same boot,
    // waits no second time on the index.
    assertEquals(await live.pythonSet(), undefined);
    await assertRejects(() => live.layerKey(), IndexUnreadable);
    assertEquals(loads, 1);
    // Answered: a later question (a retry on this sandbox) reads again.
    assertEquals(await live.layerKey(), undefined);
    assertEquals(loads, 2);
    assertEquals(await live.pythonSet(), NO_COMPLETE_SET);
    assertEquals(loads, 3);
  } finally {
    console.info = info;
  }
});

Deno.test("each boot makes its own live answers (coordinator_worker's begin)", async () => {
  // The worker cannot run here: its begin() is checked as written.
  const worker = await Deno.readTextFile(
    new URL("../src/coordinator_worker.ts", import.meta.url),
  );
  const begin = worker.match(/const begin = async \(\) => \{\n\s*(.*)\n/);
  // A tablet's restore asks about its snapshot's python, as it installs
  // none itself.
  assertEquals(
    begin?.[1],
    "live = liveAnswers(msg.python ?? msg.snapshotPython);",
  );
  // ...and ends its read once startSandbox has returned.
  assertEquals(
    /const started = await startSandbox\(\{[^]*?\n {4}\}\);\n(?:\s*\/\/.*\n)*\s*live\.finish\(\);/
      .test(worker),
    true,
  );
  assertEquals(
    worker.includes(
      "livePythonSet: (sealed: string | null) => live.pythonSet(sealed),",
    ),
    true,
  );
  // The stored install's key goes into the question, and a new install is
  // kept under the releases its own index read resolved to.
  assertEquals(
    worker.includes("liveKey: (stored) => live.layerKey(stored),"),
    true,
  );
  assertEquals(
    /install: async \(between\) => \{[^]*?resolved: \(releases\) => \{\s*if \(python\.image === undefined\) return;\s*key = layerKey\(python\.image, \[\.\.\.releases\]\);[^]*?installing: between\.before,[^]*?between\.after\(\);\s*\}\s*return key;/
      .test(worker),
    true,
  );
});

Deno.test("a boot with no install's question drops its read when it is over", async () => {
  let loads = 0;
  const live = liveAnswers({ set: ["python"], image: "img" }, () => {
    loads++;
    return Promise.reject(new TypeError("network down"));
  });
  const info = console.info;
  console.info = () => {};
  try {
    // A restore asks once; the boot ends with no install's question.
    assertEquals(await live.pythonSet(), undefined);
    live.finish();
    // A later Install on this sandbox reads the index again.
    await assertRejects(() => live.layerKey(), IndexUnreadable);
    assertEquals(loads, 2);
  } finally {
    console.info = info;
  }
});

/** A catalog with the whole Python set at each of `builds`. */
function setCatalog(builds: number[]): Catalog {
  const versions: Record<string, string> = {
    python: "3.14.7",
    numpy: "2.5.0",
    pyzmq: "26.4.0",
    "jupyter-kernel": "0.0.1",
    "python-browser": "3.14.7",
    // The command line tools: one release each, at their own build.
    zsh: "5.9.0",
    make: "4.4.1",
    jq: "1.8.2",
    sqlite: "3.53.1",
    zstd: "1.5.7",
    xz: "5.8.1",
  };
  return {
    metadata: new Map(
      Object.entries(versions).map(([name, version]) => [name, {
        bytes: new Uint8Array(),
        file: {
          name,
          versions: builds.map((n) => ({
            version,
            build: `yurt_${n}`,
            url: `artifacts/${name}/${name}-${version}-yurt_${n}.yurtpkg`,
            sha256: `${name}${n}`.padEnd(64, "0"),
            size: 1,
            depends: [],
            yanked: false,
          })),
        },
      }]),
    ),
  } as unknown as Catalog;
}

Deno.test("a slim image that ships python names it, and its set is the one at that python's build", async () => {
  const slim = { ...artifact, sha256: "d".repeat(64) };
  const pins = parsePins({
    ...base,
    browserImage: { ...slim, python: { version: "3.14.7", build: "yurt_0" } },
  });
  const request = pythonInstallRequest(pins)!;
  assertEquals(request.installed, [
    { name: "python", version: "3.14.7", build: "yurt_0" },
  ]);
  // python at yurt_0 with yurt_0's set still live: that set, not yurt_1's
  // -- for the snapshot and the stored layer as for the install.
  const both = () => Promise.resolve(setCatalog([0, 1]));
  const key = await livePythonSet(request, 1000, both);
  assertEquals(key?.includes("python@3.14.7-yurt_0"), true, key ?? "");
  // (The tools are not the set's: they take their own newest build.)
  assertEquals(key?.includes("numpy@2.5.0-yurt_1"), false, key ?? "");
  assertEquals(key?.includes("python@3.14.7-yurt_1"), false, key ?? "");
  // Only yurt_1 live: no set this image can take.
  assertEquals(
    await livePythonSet(request, 1000, () => Promise.resolve(setCatalog([1]))),
    NO_COMPLETE_SET,
  );
  // No python in the image: the newest set, as before.
  const today = pythonInstallRequest(
    parsePins({ ...base, browserImage: slim }),
  )!;
  assertEquals("installed" in today, false);
  assertEquals(
    (await livePythonSet(today, 1000, both))?.includes("python@3.14.7-yurt_1"),
    true,
  );
});

Deno.test("a slim image's python entry of another shape is a broken pin", () => {
  for (
    const python of [
      "3.14.7-yurt_0",
      { version: "3.14.7" },
      { version: "", build: "yurt_0" },
      { version: "3.14.7", build: "0" },
    ]
  ) {
    assertThrows(
      () => parsePins({ ...base, browserImage: { ...artifact, python } }),
      Error,
      "browserImage.python",
      JSON.stringify(python),
    );
  }
});

Deno.test("a suspended notebook's own Python is found while the index offers it, however new the newest", () => {
  const release = (build: string, over = {}) => ({
    version: "3.14.7",
    build,
    yanked: false,
    sha256: build.replace(/[^0-9a-f]/g, "0").padEnd(64, "0"),
    size: 10,
    url: `artifacts/python-seal/3.14.7/python-seal-3.14.7-${build}.yurtpkg`,
    ...over,
  });
  const catalog = (over = {}, builds = ["yurt_6", "yurt_7"]) =>
    ({
      index: { schema: 1, index_version: 2, expires_at: "", packages: {} },
      indexBytes: new Uint8Array(),
      indexBundle: new Uint8Array(),
      metadata: new Map([["python-seal", {
        bytes: new Uint8Array(),
        file: {
          name: "python-seal",
          versions: builds.map((b) => release(b, b === "yurt_6" ? over : {})),
        },
      }]]),
    }) as unknown as Catalog;
  const id = sealId(release("yurt_6"));
  assertEquals(recordedSeal(catalog(), id)?.build, "yurt_6");
  // Withdrawn, republished with other bytes, or gone: not the one it ran.
  assertEquals(recordedSeal(catalog({ yanked: true }), id), undefined);
  assertEquals(
    recordedSeal(catalog({ sha256: "f".repeat(64) }), id),
    undefined,
  );
  assertEquals(recordedSeal(catalog({}, ["yurt_7"]), id), undefined);
  // A record this page did not write.
  for (
    const bad of ["", "python-seal", `${id};${id}`, `python;${id}`, null, 7]
  ) {
    assertEquals(recordedSeal(catalog(), bad), undefined, `${bad}`);
  }
});
