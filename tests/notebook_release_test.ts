import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";
import { snapshotMatchesPins } from "../scripts/build-static.ts";
import {
  checkedCatalog,
  checkNotebookFile,
  liveNotebookSet,
  verifyNotebook,
} from "../scripts/lib/notebook_release.ts";
import {
  checkPin,
  releaseNotes,
  snapshotPinProblem,
  split,
} from "../scripts/release-snapshot.ts";
import { encodeNotebookImage } from "../src/notebook_image.ts";
import type { Catalog } from "../src/packages.ts";
import { parsePins, type SnapshotPin } from "../src/pins.ts";
import { NO_COMPLETE_SET } from "../src/python_install.ts";
import { NOTEBOOK_FORMAT, notebookIdentity } from "../src/snapshot_pin.ts";

const SET = `python-seal@3.14.7-yurt_10:${"5".repeat(64)}`;
const raw = JSON.parse(
  await Deno.readTextFile(new URL("../artifacts/pins.json", import.meta.url)),
);
delete raw.notebookSnapshot;
const pins = parsePins(raw);
const identity = { ...notebookIdentity(pins), pythonSet: SET };

const IMAGE = {
  version: 10,
  kernelMemory: new Uint8Array(16).fill(1),
  processes: [{
    pid: 1,
    wasmBytes: Uint8Array.of(5, 6),
    memory: Uint8Array.of(7, 8, 9),
  }],
} as unknown as SandboxSealImage;

/** An image on disk, and its pin as release-snapshot.ts writes it. */
async function made(dir: string, builtFrom = { ...identity, indexVersion: 7 }) {
  const zip = await (await encodeNotebookImage(
    { image: IMAGE, pty: 1, pid: 1 },
    builtFrom,
  )).bytes();
  const path = `${dir}/notebook.seal.zip`;
  await Deno.writeFile(path, zip);
  const { sha256, partsPin } = await split(zip, dir, "notebook.seal.zip");
  const pin: SnapshotPin = {
    releaseRepo: "YurtOS/yurt-playground",
    release: "snapshot-notebook-t",
    format: NOTEBOOK_FORMAT,
    sha256,
    size: zip.byteLength,
    parts: partsPin,
    builtFrom,
    memoryBytes: 16,
  };
  return { path, pin };
}

async function inDir(test: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await test(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const CPUINFO = "processor\t: 0\nflags\t\t: atomics simd128\n";

Deno.test("a notebook image is released only whole and made from these pins and this Python", () =>
  inDir(async (dir) => {
    const { path, pin } = await made(dir);
    assertEquals(await checkNotebookFile(path, identity), {
      ok: true,
      builtFrom: pin.builtFrom,
      memoryBytes: 16,
    });
    const problem = async (expected = identity) => {
      const check = await checkNotebookFile(path, expected);
      return check.ok ? "" : check.problem;
    };
    assertStringIncludes(
      await problem({ ...identity, pythonSet: "another" }),
      "pythonSet",
    );
    await Deno.truncate(path, pin.size - 40);
    assertEquals(await problem() !== "", true);
    await Deno.remove(path);
    assertEquals(await problem() !== "", true);
    await made(dir, identity as typeof identity & { indexVersion: number });
    assertStringIncludes(await problem(), "index_version");
  }));

Deno.test("a train keeps the notebook's pin while it is of these pins and the newest python-seal", () =>
  inDir(async (dir) => {
    const { pin } = await made(dir);
    const problem = (
      answer: string | undefined,
      notebookSnapshot: unknown = pin,
    ) =>
      snapshotPinProblem(
        { ...pins, notebookSnapshot },
        () => Promise.resolve(answer),
        "notebook",
      );
    assertEquals(await problem(SET), undefined);
    assertEquals(await problem(undefined), undefined);
    assertStringIncludes(await problem("newer") ?? "", "offers newer");
    assertStringIncludes(await problem(SET, { ...pin, format: 4 }) ?? "", "4");
    // --check-pin reads the notebook's entry, not the desktop's.
    const path = `${dir}/pins.json`;
    await Deno.writeTextFile(path, JSON.stringify(raw));
    const live = () => () => Promise.resolve(SET);
    assertEquals((await checkPin(path, live, "notebook")).ok, false);
    await Deno.writeTextFile(
      path,
      JSON.stringify({ ...raw, notebookSnapshot: pin }),
    );
    assertEquals(await checkPin(path, live, "notebook"), { ok: true });
  }));

Deno.test("the live python-seal: none on the full image, none offered, or no answer", async () => {
  const none = { metadata: new Map() } as unknown as Catalog;
  const slim = { browserImage: pins.browserImage };
  assertEquals(
    await liveNotebookSet({}, () => Promise.reject(new Error("asked"))),
    null,
  );
  assertEquals(
    await liveNotebookSet(slim, () => Promise.reject(new Error("offline"))),
    undefined,
  );
  assertEquals(
    await liveNotebookSet(slim, () => Promise.resolve(none)),
    NO_COMPLETE_SET,
  );
  // A host that never answers is no answer, in time.
  const stalled = () =>
    checkedCatalog(
      10,
      (_url, _limit, _onBytes, signal) =>
        new Promise((_, reject) => {
          signal!.addEventListener("abort", () => reject(signal!.reason));
        }),
    );
  assertEquals(await liveNotebookSet(slim, stalled), undefined);
});

Deno.test("a notebook image a page does not start from is not released", () =>
  inDir(async (dir) => {
    const { pin } = await made(dir);
    const verify = (
      started: { printed: string; refused?: string; verified?: never },
    ) =>
      verifyNotebook(pin, raw, (served) => {
        assertEquals(served.notebookSnapshot, pin);
        return Promise.resolve(started);
      });
    await verify({ printed: `6\n${CPUINFO}` });
    await assertRejects(() => verify({ printed: "7\n" }), Error, "not 6");
    await assertRejects(
      () => verify({ printed: "6\nflags\t\t: simd128 relaxed-simd\n" }),
      Error,
      "not every browser has: relaxed-simd",
    );
    await assertRejects(
      () => verify({ printed: `6\n${CPUINFO}`, refused: "damaged" }),
      Error,
      "damaged",
    );
    await assertRejects(
      () =>
        verify({
          printed: `6\n${CPUINFO}`,
          verified: { key: "k", indexVersion: 7 } as never,
        }),
      Error,
      "installed Python",
    );
  }));

Deno.test("the static build publishes only the pinned notebook image", () =>
  inDir(async (dir) => {
    const { path, pin } = await made(dir);
    const matches = (notebookSnapshot: unknown) =>
      snapshotMatchesPins(path, { ...pins, notebookSnapshot }, "notebook");
    assertEquals(await matches(pin), true);
    assertEquals(await matches(undefined), false);
    // Another file of the same build.
    const other = structuredClone(pin);
    other.parts.sha256[0] = "0".repeat(64);
    assertEquals(await matches(other), false);
  }));

Deno.test("the notebook's release says what it is", () =>
  inDir(async (dir) => {
    const notes = releaseNotes("t", (await made(dir)).pin, "notebook");
    assertStringIncludes(notes, "Suspend/Resume notebook");
    assertStringIncludes(notes, SET);
    assertEquals(/no process|undefined|\?start/.test(notes), false, notes);
  }));
