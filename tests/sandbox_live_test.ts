import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";
import type { Pins } from "../src/pins.ts";
import { writeZip, ZipStreamReader } from "../src/snapshot_zip.ts";
import {
  decodeSandboxSnapshot,
  encodeSandboxSnapshot,
  FORMAT,
  manifestSigningBytes,
  replacer,
  reviver,
  snapshotIdentity,
} from "../src/sandbox_snapshot.ts";
import { signBytes } from "../src/save_key.ts";
import {
  decodeLoadedSnapshot,
  LoadRefused,
  savedBuiltFrom,
  sealRefusal,
} from "../src/sandbox_file.ts";
import {
  decodeLive,
  encodeLive,
  LIVE_FORMAT,
  type LiveManifest,
  LOAD_PROCESSES_MAX_BYTES,
  LOAD_PROCESSES_MAX_SMALL_BYTES,
  processesRefusal,
  type SavedTerminals,
  SCREEN_MAX,
} from "../src/sandbox_live.ts";
import {
  GUEST_MEMORY_RESERVATION_BYTES,
  MIN_GUEST_MEMORY_RESERVATION_BYTES,
} from "../src/guest_memory_reservation.ts";

const PAGE = 64 * 1024;
const KEY = await crypto.subtle.generateKey(
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign", "verify"],
) as CryptoKey;
const PINS = {
  kernelWasm: { sha256: "ab".repeat(32), rev: "a".repeat(40) },
  image: { sha256: "cd".repeat(32) },
  browserImage: { sha256: "ef".repeat(32) },
} as unknown as Pins;

const filled = (length: number, seed: number) =>
  Uint8Array.from({ length }, (_, i) => (i * seed + (i >> 8)) % 251);
const text = (value: string) => new TextEncoder().encode(value);

const WASM = filled(5000, 3);

function leader(pid: number, wasmBytes = WASM) {
  return {
    loaderPolicy: { secure: false, libraryPath: ["/lib"] },
    startupLinkPlan: undefined,
    pid,
    wasmBytes,
    argv: [text("sh"), text("")],
    env: [text("A=1")],
    auxv: [{ type: 6, value: 65536n }],
    memory: filled(2 * PAGE, pid),
    continuation: {
      // Not the host's own shape: every kind the format keeps, nested.
      slots: new Map<unknown, unknown>([[1, new Set([2n, "x"])], ["k", null]]),
      words: new Uint32Array(filled(4096, 7).buffer),
      few: new BigInt64Array([-1n, 5n]),
      sizeWordAddr: null,
      callerStack: undefined,
      floats: [NaN, -0, Infinity, 1.5],
    },
    threads: [{
      tid: pid + 100,
      point: { kind: "wrapper", fnPtr: 1, arg: 2 },
      continuation: { dataAddr: 8 },
    }],
    jitModules: [{ hostId: 1, bytes: filled(700, 11) }],
  };
}

function running(): SandboxSealImage {
  return {
    version: 10,
    kernelToken: 0x1234n,
    kernelMemory: filled(85 * PAGE, 5),
    // Equal bytes, once as the same object and once as a copy.
    processes: [leader(2), leader(3), leader(4, WASM.slice())],
    hostWaits: [{
      parkKey: 1n,
      ticket: 2n,
      sourceKind: 1,
      param: 0n,
      pid: 3,
      tid: 3,
      remainingNs: 1n << 62n,
    }],
    sharedBackings: [{ id: 9n, bytes: filled(600 * 1024, 13) }],
    tcpReceive: [],
    hostMounts: [],
    startupMounts: null,
    hostFiles: [],
    hostDirectories: [],
    hostHandleCounters: { file: 0n, selector: 0n },
    monotonicNs: 5n,
    realtimeOffsetNs: 0n,
    kernelBuildDigest: new Uint8Array(32).fill(0xab),
    captureWallNs: 1n,
    realtimePinNs: null,
  } as unknown as SandboxSealImage;
}

const TERMINALS: SavedTerminals = {
  open: [
    { id: 0, pid: 2, pty: 0, screen: btoa("$ ls\r\n") },
    { id: 5, pid: 3, pty: 1 },
  ],
  active: 5,
};
const sign = (bytes: Uint8Array<ArrayBuffer>) => signBytes(KEY, bytes);
const save = (
  image = running(),
  terminals?: SavedTerminals,
  smallDevice = false,
) =>
  encodeSandboxSnapshot(
    { ...image, ...(terminals && { terminals }) },
    savedBuiltFrom(PINS),
    undefined,
    sign,
    smallDevice,
  );
const load = (file: Blob, small = false) =>
  decodeLoadedSnapshot(file.stream(), snapshotIdentity(PINS), small, [KEY]);

type Entry = { name: string; bytes: Uint8Array };
type Raw = Record<string, unknown> & { live: LiveManifest };

async function entriesOf(file: Blob): Promise<Entry[]> {
  const zip = new ZipStreamReader(file.stream().getReader());
  const entries: Entry[] = [];
  for (let e = await zip.next(); e !== undefined; e = await zip.next()) {
    entries.push({ name: e.name, bytes: await zip.readWhole(e, 1 << 26) });
  }
  return entries;
}

/** `file` with its manifest and entries changed, signed again if asked. */
async function changed(
  file: Blob,
  change: (manifest: Raw, entries: Entry[]) => void,
  signAgain = true,
): Promise<Blob> {
  const entries = await entriesOf(file);
  const manifest = JSON.parse(
    new TextDecoder().decode(entries[0].bytes),
    reviver,
  ) as Raw;
  change(manifest, entries);
  if (signAgain) {
    manifest.signature = await sign(manifestSigningBytes(manifest));
  }
  entries[0].bytes = text(JSON.stringify(manifest, replacer));
  return writeZip(entries.map((entry) => ({ ...entry, deflate: true })));
}

Deno.test("a signed save keeps every process, wait, shared byte and terminal", async () => {
  const image = running();
  const file = await save(image, TERMINALS);
  const { terminals, ...back } = await load(file);
  assertEquals(terminals, TERMINALS);
  assertEquals(back, image);
  const plan = back.processes[0];
  assert("startupLinkPlan" in plan, "an undefined field stays a field");
  assert(plan.wasmBytes === back.processes[2].wasmBytes, "one program, once");

  const entries = await entriesOf(file);
  const same = (bytes: Uint8Array) =>
    entries.filter((e) =>
      e.bytes.length === bytes.length && e.bytes.every((b, i) => b === bytes[i])
    ).length;
  assertEquals(same(WASM), 1);
  // Wasm, words, 1 JIT module; 3 memories; the shared backing.
  assertEquals(
    entries.map(({ name }) => name).slice(0, 3),
    ["snapshot.json", "kernel-memory", "part-0"],
  );
  assertEquals(entries.length, 2 + 7);
  assertEquals(
    await save(await load(file), TERMINALS).then((b) => b.size),
    file.size,
  );
});

Deno.test("every byte holder comes back as its kind; what cannot be kept is refused by path", async () => {
  const digest = (b: Uint8Array) => Promise.resolve(`${b.length}:${b[1]}`);
  const long = filled(800, 3);
  const value = {
    views: [
      new Uint8ClampedArray(long),
      new Int16Array(long.buffer, 16, 200),
      new Float64Array([1, NaN]),
      new DataView(long.buffer.slice(0, 8)),
      long.buffer,
      long.subarray(10, 400),
    ],
    "1": "integer key",
    nested: new Map([[new Map([[1n, undefined]]), new Set([null])]]),
  };
  const { state, parts } = await encodeLive(value, digest);
  const json = JSON.parse(JSON.stringify(state, replacer), reviver);
  assertEquals(json, state, "the manifest's own JSON leaves it alone");
  assertEquals(
    decodeLive(json, (at) => new Uint8Array(parts[at].data)),
    value,
  );
  for (
    const [bad, expect] of [
      [{ a: [() => 1] }, "a function (seal.a[0])"],
      [{ a: new Date(0) }, "a Date (seal.a)"],
      [{ a: Object.assign([], { length: 2 }) }, "an array with holes (seal.a)"],
    ] as const
  ) await assertRejects(() => encodeLive(bad, digest), Error, expect);
  for (
    const bad of [
      { a: 1 },
      ["what"],
      ["bigint", "0x1"],
      ["object", "a", 1, "a", 2],
      ["object", "__proto__", null],
      ["map", 1],
      ["set", 1, 1],
      ["bytes", "Blob", ""],
    ]
  ) {
    assertThrows(
      () => decodeLive(bad, () => new Uint8Array(0)),
      Error,
      "sandbox snapshot's running programs hold",
    );
  }
});

Deno.test("only a signed save holds processes, and only a signed load takes them", async () => {
  await assertRejects(
    () => encodeSandboxSnapshot(running(), savedBuiltFrom(PINS)),
    Error,
    "holds no process",
  );
  // What a site snapshot's reader, and a page from before this format, do.
  await assertRejects(
    async () =>
      decodeSandboxSnapshot((await save()).stream(), snapshotIdentity(PINS)),
    Error,
    `sandbox snapshot is format ${LIVE_FORMAT}, not ${FORMAT}`,
  );
});

Deno.test("a save with no process keeps the format older pages open", async () => {
  const image = {
    ...running(),
    processes: [],
    hostWaits: [],
    sharedBackings: [],
  };
  const file = await save(image);
  const entries = await entriesOf(file);
  const manifest = JSON.parse(new TextDecoder().decode(entries[0].bytes));
  assertEquals(manifest.format, FORMAT);
  assertEquals("live" in manifest, false);
  assertEquals(await load(file), image);
  await assertRejects(
    async () =>
      load(await changed(file, (m) => m.live = { state: null, parts: [] })),
    LoadRefused,
    "is format 4 and holds running programs",
  );
});

Deno.test("a changed manifest or part of a running machine is refused", async () => {
  const file = await save(running(), TERMINALS);
  const refused = async (
    change: (manifest: Raw, entries: Entry[]) => void,
    expect: string,
    signAgain = true,
  ) => {
    await assertRejects(
      async () => load(await changed(file, change, signAgain)),
      LoadRefused,
      expect,
      `${change}`,
    );
  };
  assertEquals((await load(await changed(file, () => {}))).processes.length, 3);
  // Unsigned changes to what the signature covers.
  await refused((m) => m.live.terminals!.active = 0, "wasn't saved in", false);
  await refused((m) => m.live.parts[0].bytes++, "wasn't saved in", false);
  await refused((m) => delete m.live.terminals, "wasn't saved in", false);
  // Entries that are not what the (signed) manifest names.
  await refused(
    (_, e) => e[2].bytes[9] ^= 1,
    "part-0 is not the one its manifest names",
    false,
  );
  await refused(
    (_, e) => e[2].bytes = e[2].bytes.slice(1),
    "part-0 is 4999 bytes, not the manifest's 5000",
    false,
  );
  await refused((_, e) => e.pop(), "holds no more entries, not part-6", false);
  await refused(
    (_, e) => e.push({ name: "part-7", bytes: WASM }),
    "holds an entry after its last part",
    false,
  );
  await refused(
    (_, e) => e.splice(3, 0, e[2]),
    "holds part-0, not part-1, next",
    false,
  );
  await refused(
    (_, e) => [e[3], e[4]] = [e[4], e[3]],
    "holds part-2, not part-1, next",
    false,
  );
  // Manifests a Save never writes, though signed.
  await refused((m) => {
    m.live.parts.push({ bytes: 999, sha256: "00".repeat(32) });
  }, "names 8 parts, and its state 7");
  await refused((m) => {
    m.live.parts.pop();
  }, "names 6 parts, and its state 7");
  await refused((m) => {
    m.live.parts[1] = m.live.parts[0];
  }, "names part 1's bytes twice");
  await refused((m) => {
    m.live.parts[0].bytes = -1;
  }, "part 0 must be {bytes, sha256}");
  await refused((m) => {
    m.live.state = JSON.parse(
      JSON.stringify(m.live.state).replace(
        '["part","Uint8Array",0]',
        '["part","Uint8Array",1]',
      ),
    );
  }, "state names part 1 where part 0 is next");
  await refused((m) => {
    (m.live as Record<string, unknown>).more = 1;
  }, "holds an unknown more");
  await refused((m) => {
    m.live.state = ["object", "processes", ["array"]];
    m.live.parts = [];
  }, "state must hold the lists");
  await refused((m) => {
    delete (m as Partial<Raw>).live;
  }, "is no record of running programs");
});

Deno.test("the programs' size is refused before anything is allocated", async () => {
  // Real entries follow, so a reader past the check would fail on them.
  const file = await changed(await save(), (m) => {
    m.live.parts[1].bytes = LOAD_PROCESSES_MAX_SMALL_BYTES;
  });
  await assertRejects(
    () => load(file, true),
    LoadRefused,
    "over the 256 MiB a phone or tablet loads",
  );
  await assertRejects(() => load(file), LoadRefused, "not the manifest's");
  assertEquals(LOAD_PROCESSES_MAX_BYTES, 4 * GUEST_MEMORY_RESERVATION_BYTES);
  assertEquals(
    LOAD_PROCESSES_MAX_SMALL_BYTES,
    2 * MIN_GUEST_MEMORY_RESERVATION_BYTES,
  );
  assertEquals(processesRefusal(LOAD_PROCESSES_MAX_BYTES, false), undefined);
  assert(processesRefusal(LOAD_PROCESSES_MAX_BYTES + 1, false));
});

Deno.test("processes, host waits and terminals that do not fit are refused, at the save too", async () => {
  type Loose = {
    processes: Record<string, unknown>[];
    hostWaits: Record<string, unknown>[];
    terminals: { open: Record<string, unknown>[]; active: unknown };
  };
  const cases: [(image: Loose) => void, string][] = [
    [(i) => i.processes[1].pid = 2, "pid 2 twice"],
    [(i) => i.processes[1].pid = 0, "a process of pid 0"],
    [
      (i) => i.processes[0].memory = new Uint8Array(5),
      "2 has no usable memory",
    ],
    [(i) => delete i.processes[0].wasmBytes, "2 has no usable program"],
    [(i) => i.processes[0].threads = [{}], "2 has no usable threads"],
    [(i) => delete i.processes[0].loaderPolicy, "no usable loader policy"],
    [(i) => i.hostWaits[0].pid = 77, "a host wait of pid 77"],
    [(i) => i.hostWaits[0].ticket = 2, "a malformed host wait"],
    [(i) => i.processes = [], "holds 0 processes and 1 host waits"],
    [(i) => i.terminals.open[0].pid = 77, "terminal 0 is of pid 77"],
    [(i) => i.terminals.open[0].pid = 3, "have one pid"],
    [(i) => i.terminals.open[0].pty = 1, "have one pty"],
    [(i) => i.terminals.open[0].id = 5, "have one id"],
    [(i) => i.terminals.open[0].pty = "1", "terminals are malformed"],
    [(i) => i.terminals.open[0].screen = "$ ls", "terminals are malformed"],
    [
      (i) => i.terminals.open[0].screen = btoa("x".repeat(SCREEN_MAX + 3)),
      "terminals are malformed",
    ],
  ];
  for (const [change, expect] of cases) {
    const image = {
      ...running(),
      terminals: structuredClone(TERMINALS),
    };
    assertEquals(sealRefusal(image), undefined);
    change(image as unknown as Loose);
    const why = sealRefusal(image) ?? "taken";
    assert(why.includes(expect), `${why} !~ ${expect}`);
    await assertRejects(() => save(image, image.terminals), Error, expect);
  }
});
