import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";
import { sha256Hex } from "../src/integrity.ts";
import {
  decodeNotebookImage,
  encodeNotebookImage,
  usableNotebookImage,
} from "../src/notebook_image.ts";
import type { BuiltFrom, Pins } from "../src/pins.ts";
import {
  NOTEBOOK_FORMAT,
  NOTEBOOK_SETUP,
  notebookIdentity,
  pinnedPartDigests,
  SnapshotMismatch,
} from "../src/snapshot_pin.ts";

const HEX = (digit: string) => digit.repeat(64);
const SET = `python-seal@3.14.7-yurt_9:${HEX("5")}`;

function site(slim: boolean): Pins {
  const pin = (digit: string) => ({
    repo: "YurtOS/x",
    rev: "r1",
    path: "p",
    build: "b",
    sha256: HEX(digit),
  });
  const pins: Pins = {
    kernelWasm: pin("1"),
    image: pin("2"),
    ...(slim ? { browserImage: pin("3") } : {}),
  };
  pins.notebookSnapshot = {
    releaseRepo: "YurtOS/x",
    release: "r",
    format: NOTEBOOK_FORMAT,
    sha256: HEX("a"),
    size: 10,
    parts: { bytes: 20, sha256: [HEX("b")] },
    builtFrom: {
      ...notebookIdentity(pins),
      ...(slim ? { pythonSet: SET, indexVersion: 197 } : { pythonSet: null }),
    },
    memoryBytes: 4,
  };
  return pins;
}

// Only the fields the file itself reads; the host checks the rest.
const IMAGE = {
  version: 10,
  kernelToken: 1n << 63n,
  kernelBuildDigest: new Uint8Array(32).fill(7),
  kernelMemory: Uint8Array.of(1, 2, 3, 4),
  processes: [{
    pid: 1,
    argv: [new TextEncoder().encode("python3")],
    wasmBytes: Uint8Array.of(5, 6),
    memory: Uint8Array.of(7, 8, 9),
  }],
} as unknown as SandboxSealImage;

Deno.test("a notebook image round-trips, and one of another build is refused", async () => {
  const builtFrom: BuiltFrom = {
    ...notebookIdentity(site(true)),
    pythonSet: SET,
  };
  const file = await encodeNotebookImage(
    { image: IMAGE, pty: 3, pid: 1 },
    builtFrom,
  );
  assertEquals(await decodeNotebookImage(file.stream(), { builtFrom }), {
    image: IMAGE,
    pty: 3,
    pid: 1,
    builtFrom,
  });
  await assertRejects(
    () =>
      decodeNotebookImage(file.stream(), {
        builtFrom: { ...builtFrom, kernelSha256: HEX("9") },
      }),
    SnapshotMismatch,
    "kernelSha256",
  );
  await assertRejects(() =>
    decodeNotebookImage(file.slice(0, file.size / 2).stream(), { builtFrom })
  );
});

Deno.test("a page starts only from an image of its own pins and an offered Python", () => {
  const offered = (id: string) => id === SET;
  const { builtFrom } = usableNotebookImage(site(true), true, offered);
  assertEquals([builtFrom.pythonSet, builtFrom.indexVersion], [SET, 197]);
  usableNotebookImage(site(false), false, () => false);

  const refused = (pins: Pins, slim: boolean, offers = offered) =>
    assertThrows(
      () => usableNotebookImage(pins, slim, offers),
      SnapshotMismatch,
    );
  refused(site(true), true, () => false);
  refused(site(false), true);
  refused(site(true), false);
  const other = site(true);
  other.kernelWasm.sha256 = HEX("9");
  refused(other, true);
  for (
    const change of [
      { format: 4 },
      { builtFrom: { ...notebookIdentity(other), pythonSet: SET } },
      { size: 0 },
    ]
  ) {
    const pins = site(true);
    pins.notebookSnapshot = { ...pins.notebookSnapshot as object, ...change };
    refused(pins, true);
  }
});

Deno.test("another snapshot's restore keeps the notebook image's parts", () => {
  assert(pinnedPartDigests(site(true)).includes(HEX("b")));
});

// The page takes an image by its NOTEBOOK_SETUP: one made with an older cell
// server must not start under this one's page.
Deno.test("NOTEBOOK_SETUP is bumped with what the image holds", async () => {
  const read = (path: string) =>
    Deno.readFile(new URL(`../${path}`, import.meta.url));
  const now = await sha256Hex(
    new Uint8Array([
      ...await read("public/demo/cell_server.py"),
      ...await read("src/notebook_guest.ts"),
      ...await read("src/notebook_stage.ts"),
    ]),
  );
  assertEquals(
    { setup: NOTEBOOK_SETUP, holds: now },
    {
      setup: 5,
      holds: "11848541c159b5de94da73a92a657dec640938a25f3903187f6779b280847e06",
    },
    "bump NOTEBOOK_SETUP (src/snapshot_pin.ts) and write both here",
  );
});
