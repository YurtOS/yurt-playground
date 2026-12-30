// A pinned snapshot stays restorable while the live index still offers the
// exact releases it was sealed with (yurt-playground#474): a newer build
// published since does not refuse it; a yanked or changed release does. The
// same holds for the Python install a browser stored (yurt-playground#490).
import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { type Catalog, resolveSet } from "../src/packages.ts";
import { liveAnswers, livePythonSet } from "../src/python_install.ts";
import { installWithLayer, layerKey } from "../src/python_layer.ts";
import {
  BOOT_SETUP,
  type BuiltFrom,
  checkPythonSet,
  SnapshotMismatch,
} from "../src/snapshot_pin.ts";

type Version = {
  version: string;
  build: string;
  url: string;
  sha256: string;
  size: number;
  yanked?: boolean;
};

const release = (
  name: string,
  version: string,
  build: string,
  shaByte: string,
  extra: Partial<Version> = {},
): Version => ({
  version,
  build,
  url: `artifacts/${name}/${version}/${name}-${version}-${build}.yurtpkg`,
  sha256: shaByte.repeat(32),
  size: 1,
  ...extra,
});

const catalog = (packages: Record<string, Version[]>): Catalog =>
  ({
    metadata: new Map(
      Object.entries(packages).map(([name, versions]) => [
        name,
        { file: { name, versions: versions.map((v) => ({ ...v })) } },
      ]),
    ),
  }) as unknown as Catalog;

const IMAGE = "cd".repeat(32);
// Two members of the set (one yurt_N build) and a command line tool (its
// own newest release).
const request = { set: ["python", "numpy", "jq"], image: IMAGE };

/** What the train sealed: the yurt_1 set and jq 1.8.2-1. */
const SEALED = {
  python: release("python", "3.14.7", "yurt_1", "11"),
  numpy: release("numpy", "2.3.0", "yurt_1", "12"),
  jq: release("jq", "1.8.2", "1", "13"),
};
const sealedKey = layerKey(IMAGE, [
  { name: "python", ...SEALED.python },
  { name: "numpy", ...SEALED.numpy },
  { name: "jq", ...SEALED.jq },
]);
const built: BuiltFrom = {
  kernelSha256: "ab".repeat(32),
  kernelRev: "3d32068f59dcbbffd1aa7a9482e6b5e6f75472b1",
  sealVersion: 10,
  bootSetup: BOOT_SETUP,
  imageSha256: IMAGE,
  pythonSealSha256: "ef".repeat(32),
  pythonSet: sealedKey,
};

/** The index after a newer build of every package was published. */
const NEWER = {
  python: [SEALED.python, release("python", "3.14.7", "yurt_2", "21")],
  numpy: [SEALED.numpy, release("numpy", "2.3.0", "yurt_2", "22")],
  jq: [SEALED.jq, release("jq", "1.8.2", "yurt_1", "23")],
};

const ask = (index: Catalog, sealed?: string | null) =>
  livePythonSet(request, 1000, () => Promise.resolve(index), sealed);

Deno.test("a newer build published since the seal does not refuse the snapshot", async () => {
  const answer = await ask(catalog(NEWER), sealedKey);
  assertEquals(answer, sealedKey);
  checkPythonSet(built, answer);
  // Through the boot's shared read too.
  assertEquals(
    await liveAnswers(request, () => Promise.resolve(catalog(NEWER)))
      .pythonSet(sealedKey),
    sealedKey,
  );
});

Deno.test("a train's question (no sealed set) still gets the newest set", async () => {
  const newest = await ask(catalog(NEWER));
  assertNotEquals(newest, sealedKey);
  assertEquals(
    newest,
    layerKey(IMAGE, [
      { name: "python", ...NEWER.python[1] },
      { name: "numpy", ...NEWER.numpy[1] },
      { name: "jq", ...NEWER.jq[1] },
    ]),
  );
  assertThrows(() => checkPythonSet(built, newest), SnapshotMismatch);
});

Deno.test("a yanked sealed build refuses the snapshot", async () => {
  for (const name of ["python", "numpy", "jq"] as const) {
    const index = {
      ...NEWER,
      [name]: [
        { ...SEALED[name], yanked: true },
        ...NEWER[name].slice(1),
      ],
    };
    const answer = await ask(catalog(index), sealedKey);
    assertNotEquals(answer, sealedKey, name);
    assertThrows(
      () => checkPythonSet(built, answer),
      SnapshotMismatch,
      "the live index offers",
      name,
    );
  }
});

Deno.test("a sealed release whose archive changed refuses the snapshot", async () => {
  for (const name of ["python", "numpy", "jq"] as const) {
    const index = {
      ...NEWER,
      [name]: [
        { ...SEALED[name], sha256: "99".repeat(32) },
        ...NEWER[name].slice(1),
      ],
    };
    const answer = await ask(catalog(index), sealedKey);
    assertNotEquals(answer, sealedKey, name);
    assertThrows(() => checkPythonSet(built, answer), SnapshotMismatch);
  }
});

Deno.test("a sealed release no longer listed refuses the snapshot", async () => {
  for (const name of ["python", "numpy", "jq"] as const) {
    const answer = await ask(
      catalog({ ...NEWER, [name]: NEWER[name].slice(1) }),
      sealedKey,
    );
    assertNotEquals(answer, sealedKey, name);
    assertThrows(() => checkPythonSet(built, answer), SnapshotMismatch);
  }
});

Deno.test("a sealed key for another image refuses the snapshot", async () => {
  const otherImage = sealedKey.replace(IMAGE, "ee".repeat(32));
  const answer = await ask(catalog(NEWER), otherImage);
  assertNotEquals(answer, otherImage);
  assertThrows(
    () => checkPythonSet({ ...built, pythonSet: otherImage }, answer),
    SnapshotMismatch,
  );
});

Deno.test("an unreadable index still takes the snapshot, as before", async () => {
  const answer = await livePythonSet(
    request,
    1000,
    () => Promise.reject(new Error("offline")),
    sealedKey,
  );
  assertEquals(answer, undefined);
  checkPythonSet(built, answer);
});

/** A visit whose sandbox needs Python: the live index is `index` when the
 * page asks about the stored install, and `later` when pkg's install reads
 * it. `intact` false is a store that finds its layer damaged. */
async function visit(
  index: Catalog,
  options: { stored?: string; intact?: boolean; later?: Catalog } = {},
) {
  let stored = options.stored;
  const applied: string[] = [];
  let reads = 0;
  const live = liveAnswers(request, () => {
    reads++;
    return Promise.resolve(index);
  });
  const from = await installWithLayer<string>({
    image: IMAGE,
    pristine: true,
    layer: {
      drainChanged: () => ["/usr/local/bin/python3"],
      capture: () => ["new install"],
      apply: (entries) => void applied.push(...entries),
    },
    store: {
      storedKey: () => Promise.resolve(stored),
      get: (key) =>
        Promise.resolve(
          options.intact !== false && key === stored
            ? ["old install"]
            : undefined,
        ),
      put: (key) => {
        stored = key;
        return Promise.resolve();
      },
      drop: () => Promise.resolve(),
    },
    liveKey: (kept) => live.layerKey(kept),
    install: (between) => {
      between.before();
      between.after();
      return Promise.resolve(
        layerKey(IMAGE, resolveSet(options.later ?? index, request.set)),
      );
    },
    probe: () => Promise.resolve(true),
    progress: () => {},
  });
  return { from, applied, stored, reads };
}

const newestKey = layerKey(IMAGE, [
  { name: "python", ...NEWER.python[1] },
  { name: "numpy", ...NEWER.numpy[1] },
  { name: "jq", ...NEWER.jq[1] },
]);

Deno.test("a newer build published since keeps the stored Python install", async () => {
  assertEquals(await visit(catalog(NEWER), { stored: sealedKey }), {
    from: "layer",
    applied: ["old install"],
    stored: sealedKey,
    reads: 1,
  });
});

Deno.test("an install is kept under the releases it installed, not the ones the page asked about", async () => {
  // The newer set is published between the page's question and pkg's own
  // read of the index.
  const before = catalog({
    python: [SEALED.python],
    numpy: [SEALED.numpy],
    jq: [SEALED.jq],
  });
  assertEquals(await visit(before, { later: catalog(NEWER) }), {
    from: "pkg",
    applied: [],
    stored: newestKey,
    reads: 1,
  });
});

Deno.test("a stored install with a yanked, changed or removed release is replaced", async () => {
  for (const name of ["python", "numpy", "jq"] as const) {
    for (
      const old of [
        [{ ...SEALED[name], yanked: true }],
        [{ ...SEALED[name], sha256: "99".repeat(32) }],
        [],
      ]
    ) {
      const index = { ...NEWER, [name]: [...old, ...NEWER[name].slice(1)] };
      assertEquals(
        await visit(catalog(index), { stored: sealedKey }),
        { from: "pkg", applied: [], stored: newestKey, reads: 1 },
        name,
      );
    }
  }
});

Deno.test("a damaged stored install is replaced under the new install's key, not its own", async () => {
  assertEquals(
    await visit(catalog(NEWER), { stored: sealedKey, intact: false }),
    { from: "pkg", applied: [], stored: newestKey, reads: 1 },
  );
});
