/**
 * The running programs of a saved machine (src/sandbox_file.ts): what a
 * seal holds of its processes, as the manifest and zip entries of
 * src/sandbox_snapshot.ts. Only a file this browser signs holds them; a
 * snapshot the site publishes never does.
 *
 * Such a file's `format` is {@link LIVE_FORMAT}, and its manifest holds
 * `live` ({@link LiveManifest}):
 * - `state`: the seal's {@link LIVE_FIELDS}, as {@link encodeLive} writes
 *   any structured-cloneable value of plain objects, arrays, Map, Set,
 *   bigint and bytes: a scalar as itself, all else as an array led by its
 *   tag;
 * - `parts`: the size and sha256 of each byte array too long to write in
 *   the manifest, in the order `state` first names them. Equal bytes (one
 *   program's wasm in several processes) are one part. Each is a deflated
 *   zip entry, `part-<n>`, after the kernel memory;
 * - `terminals`, when the caller gave them.
 * The manifest's signature covers all three, and so every byte.
 */
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";

const MIB = 1024 * 1024;
const WASM_PAGE_BYTES = 64 * 1024;

/** The `format` of a saved machine with running programs. Not
 * src/snapshot_pin.ts FORMAT plus one, which the site's own snapshots will
 * take next: a page that knows only FORMAT refuses this from the manifest,
 * before any memory, as "is format 201, not 4". */
export const LIVE_FORMAT = 201;

/** The most that the processes' parts of a file may take together where the
 * page is a desktop's: four guests that fill a desktop's reservation
 * (GUEST_MEMORY_RESERVATION_BYTES, 256 MiB). It is held beside the kernel's
 * memory, and once more while the restore copies each into its Worker. */
export const LOAD_PROCESSES_MAX_BYTES = 1024 * MIB;

/** The same on a phone or tablet: two guests that fill the least
 * reservation offered (MIN_GUEST_MEMORY_RESERVATION_BYTES, 128 MiB). With
 * the 512 MiB of kernel memory a small device loads, 768 MiB in all. */
export const LOAD_PROCESSES_MAX_SMALL_BYTES = 256 * MIB;

/** Bytes up to this many are written in the manifest. */
export const INLINE_BYTES_MAX = 256;

/** The seal's fields that `live.state` holds, not the manifest itself. */
export const LIVE_FIELDS = [
  "processes",
  "hostWaits",
  "sharedBackings",
  "tcpReceive",
] as const;
export type LiveState = Pick<SandboxSealImage, typeof LIVE_FIELDS[number]>;

/** How much of a terminal's last output a file keeps, in bytes. */
export const SCREEN_MAX = 16 * 1024;

/** The page's terminals at the save: each with its shell's pid and pty
 * number, and the `id` of the one shown. `screen` is the end of what it had
 * printed (base64), at most {@link SCREEN_MAX}. */
export type SavedTerminals = {
  open: { id: number; pid: number; pty: number; screen?: string }[];
  active: number;
};

export type LivePart = { bytes: number; sha256: string };
export type LiveManifest = {
  state: unknown;
  parts: LivePart[];
  terminals?: SavedTerminals;
};

export const partName = (index: number) => `part-${index}`;

type Bytes = Uint8Array<ArrayBuffer>;

/** Each kind of byte holder, by its `Symbol.toStringTag`. */
const VIEWS: Record<string, (buffer: ArrayBuffer) => unknown> = {
  ArrayBuffer: (b) => b,
  DataView: (b) => new DataView(b),
  Uint8Array: (b) => new Uint8Array(b),
  Uint8ClampedArray: (b) => new Uint8ClampedArray(b),
  Int8Array: (b) => new Int8Array(b),
  Uint16Array: (b) => new Uint16Array(b),
  Int16Array: (b) => new Int16Array(b),
  Uint32Array: (b) => new Uint32Array(b),
  Int32Array: (b) => new Int32Array(b),
  Float32Array: (b) => new Float32Array(b),
  Float64Array: (b) => new Float64Array(b),
  BigUint64Array: (b) => new BigUint64Array(b),
  BigInt64Array: (b) => new BigInt64Array(b),
};

/** `value` as JSON that {@link decodeLive} reads back the same, and the
 * byte arrays it names as parts. `digest` gives a byte array's sha256.
 * Throws on what it cannot keep (a function, a class's instance). */
export async function encodeLive(
  value: unknown,
  digest: (bytes: Uint8Array) => Promise<string>,
): Promise<{ state: unknown; parts: (LivePart & { data: Uint8Array })[] }> {
  const parts: (LivePart & { data: Uint8Array })[] = [];
  const byDigest = new Map<string, number>();
  /** Parts by the object itself: a shared wasm is hashed once. */
  const seen = new Map<object, number>();

  const part = async (source: object, data: Uint8Array): Promise<number> => {
    const known = seen.get(source);
    if (known !== undefined) return known;
    const sha256 = await digest(data);
    let index = byDigest.get(sha256);
    if (index === undefined) {
      index = parts.length;
      parts.push({ bytes: data.byteLength, sha256, data });
      byDigest.set(sha256, index);
    }
    seen.set(source, index);
    return index;
  };

  const walk = async (value: unknown, path: string): Promise<unknown> => {
    const refuse = (what: string): never => {
      throw new Error(`a saved machine cannot hold ${what} (${path})`);
    };
    switch (typeof value) {
      case "string":
      case "boolean":
        return value;
      case "undefined":
        return ["undefined"];
      case "bigint":
        return ["bigint", value.toString()];
      case "number":
        return Number.isFinite(value) && !Object.is(value, -0)
          ? value
          : ["number", Object.is(value, -0) ? "-0" : String(value)];
      case "object":
        break;
      default:
        return refuse(`a ${typeof value}`);
    }
    if (value === null) return null;
    if (Array.isArray(value)) {
      const out: unknown[] = ["array"];
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) refuse("an array with holes");
        out.push(await walk(value[i], `${path}[${i}]`));
      }
      return out;
    }
    if (value instanceof Map) {
      const out: unknown[] = ["map"];
      for (const [key, item] of value) {
        out.push(await walk(key, `${path} key`));
        out.push(await walk(item, `${path} value`));
      }
      return out;
    }
    if (value instanceof Set) {
      const out: unknown[] = ["set"];
      for (const item of value) out.push(await walk(item, `${path} item`));
      return out;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      const kind = (value as { [Symbol.toStringTag]: string })[
        Symbol.toStringTag
      ];
      if (!Object.hasOwn(VIEWS, kind)) refuse(`a ${kind}`);
      const data = ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : new Uint8Array(value);
      return data.byteLength <= INLINE_BYTES_MAX
        ? ["bytes", kind, btoa(String.fromCharCode(...data))]
        : ["part", kind, await part(value, data)];
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      refuse(`a ${proto.constructor?.name ?? "class instance"}`);
    }
    const out: unknown[] = ["object"];
    for (const [key, item] of Object.entries(value)) {
      out.push(key, await walk(item, `${path}.${key}`));
    }
    return out;
  };
  return { state: await walk(value, "seal"), parts };
}

/** The value {@link encodeLive} wrote as `state`, with `part(n)` for part
 * n's bytes. References to one part share its memory: the restore copies a
 * process's memory and only reads the rest. */
export function decodeLive(
  state: unknown,
  part: (index: number) => Bytes,
): unknown {
  const fail = (what: string): never => {
    throw new Error(`sandbox snapshot's running programs hold ${what}`);
  };
  const view = (kind: unknown, bytes: Bytes): unknown => {
    if (typeof kind !== "string" || !Object.hasOwn(VIEWS, kind)) {
      return fail(`bytes of unknown kind ${JSON.stringify(kind)}`);
    }
    // One view for one part, as the seal shares a program's wasm.
    return kind === "Uint8Array" ? bytes : VIEWS[kind](bytes.buffer);
  };
  const walk = (node: unknown): unknown => {
    if (!Array.isArray(node)) {
      return node !== null && typeof node === "object"
        ? fail("an untagged object")
        : node;
    }
    const [tag, ...items] = node;
    const count = (n: number) => {
      if (items.length !== n) fail(`a malformed ${tag}`);
    };
    switch (tag) {
      case "undefined":
        count(0);
        return undefined;
      case "bigint":
        count(1);
        if (!/^-?(0|[1-9][0-9]*)$/.test(String(items[0]))) {
          fail("a bigint that is not a decimal integer");
        }
        return BigInt(items[0]);
      case "number":
        count(1);
        if (!["NaN", "Infinity", "-Infinity", "-0"].includes(items[0])) {
          fail("a malformed number");
        }
        return Number(items[0]);
      case "array":
        return items.map(walk);
      case "set": {
        const set = new Set(items.map(walk));
        if (set.size !== items.length) fail("a set with an item twice");
        return set;
      }
      case "map":
      case "object": {
        if (items.length % 2 !== 0) fail(`a malformed ${tag}`);
        const map = new Map<unknown, unknown>();
        for (let i = 0; i < items.length; i += 2) {
          const key = tag === "map" ? walk(items[i]) : items[i];
          if (map.has(key)) fail(`a ${tag} with a key twice`);
          if (
            tag === "object" && (typeof key !== "string" || key === "__proto__")
          ) fail("an object with a malformed key");
          map.set(key, walk(items[i + 1]));
        }
        return tag === "map"
          ? map
          : Object.fromEntries(map as Map<string, unknown>);
      }
      case "bytes":
        count(2);
        if (typeof items[1] !== "string") fail("malformed bytes");
        return view(
          items[0],
          Uint8Array.from(atob(items[1]), (c) => c.charCodeAt(0)),
        );
      case "part":
        count(2);
        return view(items[0], part(items[1]));
      default:
        return fail(`an unknown tag ${JSON.stringify(tag)}`);
    }
  };
  return walk(state);
}

/** `raw`, a manifest's `live`, checked before anything it names is read
 * or allocated: each part has a size and a sha256 of its own, `state`
 * names every part and names them in order, and nothing else is there. */
export function liveManifest(raw: unknown): LiveManifest {
  const fail = (what: string): never => {
    throw new Error(`sandbox snapshot manifest's live ${what}`);
  };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return fail("is no record of running programs");
  }
  const live = raw as LiveManifest;
  const unknown = Object.keys(live).find((key) =>
    !["state", "parts", "terminals"].includes(key)
  );
  if (unknown !== undefined) fail(`holds an unknown ${unknown}`);
  if (!Array.isArray(live.parts)) fail("names no parts");
  const digests = new Set<string>();
  live.parts.forEach((part, at) => {
    if (
      !Number.isSafeInteger(part?.bytes) || part.bytes <= INLINE_BYTES_MAX ||
      typeof part.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(part.sha256)
    ) fail(`part ${at} must be {bytes, sha256}`);
    if (digests.has(part.sha256)) fail(`names part ${at}'s bytes twice`);
    digests.add(part.sha256);
  });
  let named = 0;
  const empty: Bytes = new Uint8Array(0);
  const state = decodeLive(live.state, (index) => {
    if (!Number.isSafeInteger(index) || index < 0 || index > named) {
      fail(`state names part ${index} where part ${named} is next`);
    }
    if (index === named) named++;
    return empty;
  });
  if (named !== live.parts.length) {
    fail(`names ${live.parts.length} parts, and its state ${named}`);
  }
  const keys = state !== null && typeof state === "object"
    ? Object.keys(state)
    : [];
  if (
    keys.length !== LIVE_FIELDS.length ||
    !LIVE_FIELDS.every((key) =>
      Array.isArray((state as Record<string, unknown>)[key])
    )
  ) fail(`state must hold the lists ${LIVE_FIELDS.join(", ")}`);
  return live;
}

/** The bytes a load allocates for `parts`. */
export const partsBytes = (parts: readonly { bytes: number }[]): number =>
  parts.reduce((sum, { bytes }) => sum + bytes, 0);

/** Why a load refuses processes of `bytes` together, or undefined. */
export function processesRefusal(
  bytes: number,
  smallDevice: boolean,
): string | undefined {
  const max = smallDevice
    ? LOAD_PROCESSES_MAX_SMALL_BYTES
    : LOAD_PROCESSES_MAX_BYTES;
  if (bytes <= max) return undefined;
  return `its running programs take ${Math.ceil(bytes / MIB)} MiB, over the ${
    max / MIB
  } MiB ${smallDevice ? "a phone or tablet" : "this page"} loads`;
}

const isId = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";
const isBytesList = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => item instanceof Uint8Array);

/** Why `image`'s processes, their host waits and `terminals` do not fit
 * together, or undefined: what the page can see of them. Asked at the save
 * too, so that no file is made that a load would refuse for it. */
export function runningRefusal(
  image: Pick<SandboxSealImage, "processes" | "hostWaits">,
  terminals?: SavedTerminals,
): string | undefined {
  const pids = new Set<number>();
  for (const process of image.processes) {
    const pid = process?.pid;
    if (!isId(pid) || pid === 0) return `it holds a process of pid ${pid}`;
    if (pids.has(pid)) return `it holds pid ${pid} twice`;
    pids.add(pid);
    const tids = new Set<unknown>([pid]);
    const malformed = !(process.wasmBytes instanceof Uint8Array)
      ? "program"
      : !(process.memory instanceof Uint8Array) ||
          process.memory.byteLength === 0 ||
          process.memory.byteLength % WASM_PAGE_BYTES !== 0
      ? "memory"
      : !isRecord(process.continuation)
      ? "continuation"
      : !isBytesList(process.argv) || !isBytesList(process.env) ||
          !Array.isArray(process.auxv)
      ? "arguments"
      : typeof process.loaderPolicy?.secure !== "boolean"
      ? "loader policy"
      : !Array.isArray(process.threads) ||
          !process.threads.every((thread) =>
            isId(thread?.tid) && !tids.has(thread.tid) &&
            tids.add(thread.tid) && isRecord(thread.point) &&
            isRecord(thread.continuation)
          )
      ? "threads"
      : !Array.isArray(process.jitModules) ||
          !process.jitModules.every((module) =>
            isId(module?.hostId) && module.bytes instanceof Uint8Array
          )
      ? "compiled modules"
      : undefined;
    if (malformed !== undefined) {
      return `its process ${pid} has no usable ${malformed}`;
    }
  }
  if (pids.size === 0 && image.hostWaits.length !== 0) {
    return `it holds 0 processes and ${image.hostWaits.length} host waits`;
  }
  for (const wait of image.hostWaits) {
    if (
      typeof wait?.parkKey !== "bigint" || typeof wait.ticket !== "bigint" ||
      typeof wait.param !== "bigint" || !isId(wait.sourceKind) ||
      !isId(wait.tid) ||
      (wait.remainingNs !== undefined && typeof wait.remainingNs !== "bigint")
    ) return "it holds a malformed host wait";
    if (!pids.has(wait.pid)) {
      return `it holds a host wait of pid ${wait.pid}, which is not in it`;
    }
  }
  return terminals === undefined ? undefined : terminalsRefusal(
    terminals,
    pids,
  );
}

function terminalsRefusal(
  terminals: SavedTerminals,
  pids: ReadonlySet<number>,
): string | undefined {
  if (
    !isRecord(terminals) || !Array.isArray(terminals.open) ||
    !isId(terminals.active) ||
    !terminals.open.every((open) =>
      isId(open?.id) && isId(open.pid) && isId(open.pty) &&
      (open.screen === undefined ||
        typeof open.screen === "string" &&
          open.screen.length <= Math.ceil(SCREEN_MAX / 3) * 4 &&
          /^[A-Za-z0-9+/]*={0,2}$/.test(open.screen))
    )
  ) return "its terminals are malformed";
  for (const key of ["id", "pid", "pty"] as const) {
    if (
      new Set(terminals.open.map((open) => open[key])).size !==
        terminals.open.length
    ) return `two of its terminals have one ${key}`;
  }
  const orphan = terminals.open.find(({ pid }) => !pids.has(pid));
  if (orphan !== undefined) {
    return `its terminal ${orphan.id} is of pid ${orphan.pid}, which is not in it`;
  }
  return undefined;
}
