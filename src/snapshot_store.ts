/**
 * Where the continuous-snapshot demo keeps its newest sandbox image: one
 * IndexedDB record, overwritten on every seal. IndexedDB structured-clones
 * the image (its large memories as `Blob`s: {@link inBlobs}), and outlives the
 * tab — which is the whole demo.
 */
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";

/** Written into the terminal (and the page driver's output) at a restore. */
export const RESTORE_MARKER = "--- restored from snapshot ---";

const DB_NAME = "yurt-snapshot-demo";
const STORE = "images";
/** The continuous-snapshot demo's record. */
const KEY = "newest";
/** The notebook kernel's record (src/notebook_kernel_worker.ts), one for each
 * notebook: resumed in another, a running cell would have no place to print and
 * that notebook's cells would wait for it. */
export function notebookKey(path: string): string {
  return `notebook:${path}`;
}
/** The home page's sandbox, sealed after each agent run (src/agent_pane.ts). */
export const AGENT_SESSION_KEY = "agent-session";
/** The conversation around it, in the page's localStorage. The sandbox resumes
 * only when this is there, so the two cannot disagree. */
export const AGENT_CHAT_STORAGE = "yurt-agent-session";

export type StoredSnapshot = {
  image: SandboxSealImage;
  /** The host pty the guest's terminal is on; it lives in the kernel image,
   *  the pump on the page does not. */
  pty: number;
  /** The process on that terminal, for an image that can hold others too (a
   *  notebook cell's shell command): {@link leaderOf}. */
  pid?: number;
  sealedAt: number;
  /** SHA-256 of the kernel.wasm the image was sealed under. A kernel memory
   *  image only means something to the binary that produced it; after a
   *  kernel pin bump the image is dropped rather than installed over a
   *  different build. */
  kernelSha256: string;
  /** The python-seal release the image was sealed with, on the slim image
   * (`name@version-build:sha256`). A snapshot resumes only on that very one.
   * Absent: sealed with the full image's pinned seal. */
  pythonSet?: string;
  /** The package index's `index_version` the release was resolved from (it only
   * ever increases: `pkg` refuses a lower one). A page that reads a lower
   * one is behind, not on a newer release. */
  indexVersion?: number;
  /** Host-side state the image cannot carry, for the owner of the record
   *  to restore alongside it (the notebook kernel's cell in progress). */
  attachments?: Record<string, unknown>;
};

/** Whether `stored` was sealed under a newer package index than the one
 * the page read now (`indexVersion`): the page's index is behind (a CDN can
 * serve the previous one for a few minutes), so a release mismatch says nothing
 * about the stored release. A release withdrawn since (yanked, deleted, or a
 * release the page cannot fetch) comes with a higher index_version. */
export function sealedUnderNewerIndex(
  stored: Pick<StoredSnapshot, "indexVersion">,
  indexVersion: number | undefined,
): boolean {
  return stored.indexVersion !== undefined && indexVersion !== undefined &&
    indexVersion < stored.indexVersion;
}

/** The restored process the page watches: the one recorded as `pid`. The host
 * returns an image's processes in no particular order, so the first is not
 * it when a child was sealed too. A record without a pid is from before an
 * image could hold children: its one process. */
export function leaderOf<P extends { pid: number }>(
  processes: readonly P[],
  pid: number | undefined,
): P {
  const found = pid === undefined
    ? processes[0]
    : processes.find((process) => process.pid === pid);
  if (found === undefined) {
    throw new Error(
      pid === undefined
        ? "the image holds no process"
        : `the image does not hold process ${pid}`,
    );
  }
  return found;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  )
    .join("");
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB failed"));
  });
}

async function open(): Promise<IDBDatabase> {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore(STORE);
  };
  return await request(req);
}

/** The Suspend/Resume kernel's record of the last release `pkg` verified here. */
const VERIFIED_SET_KEY = "notebook-verified-set";

/** How long a verification counts. `pkg` also checks the index's signature,
 * which this page cannot: until the next verification, whoever controls the
 * package host could keep a browser on its last release, hiding that it was
 * withdrawn. That comes on top of what `pkg` itself accepts: an index up to 30
 * days past its expiry, which is 7 days after it was made. */
export const VERIFIED_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** What a verification covers: another of any of these is verified anew. */
export function verifiedSetKey(verified: {
  /** The python-seal release with its sha256 (`sealId`). */
  seal: string;
  /** The slim image's sha256: its `pkg` and trusted signers judged them. */
  slimImage: string;
  /** The repository, and the trust entry it was checked against. */
  repoUrl: string;
  repoId: string | undefined;
}): string {
  return JSON.stringify([
    verified.seal,
    verified.slimImage,
    verified.repoUrl,
    verified.repoId ?? null,
  ]);
}

/** The index_version `key` was verified under, when `record`, as stored, says
 * that it was, recently enough. */
export function verificationHolds(
  record: unknown,
  key: string,
  now = Date.now(),
): number | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const { key: verified, at, indexVersion } = record as Record<string, unknown>;
  return verified === key && typeof at === "number" && at <= now &&
      now - at < VERIFIED_FOR_MS && typeof indexVersion === "number"
    ? indexVersion
    : undefined;
}

/** The index_version under which `pkg` verified exactly `key`
 * ({@link verifiedSetKey}) in this browser in the last {@link
 * VERIFIED_FOR_MS}. The record is as trustworthy as a suspended sandbox, which
 * is kept in the same store and resumed without `pkg`; the archive is checked
 * against the metadata's sha256 on every start either way. Storage that cannot be
 * read is a no. */
export async function verifiedUnder(key: string): Promise<number | undefined> {
  try {
    const db = await open();
    try {
      const tx = db.transaction(STORE, "readonly");
      return verificationHolds(
        await request(tx.objectStore(STORE).get(VERIFIED_SET_KEY)),
        key,
      );
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** Record that `pkg` verified `key` now, in place of the last one. Storage
 * that refuses it costs the next start a verification, not this one. */
export async function recordVerified(
  key: string,
  indexVersion: number,
): Promise<void> {
  try {
    const db = await open();
    try {
      const tx = db.transaction(STORE, "readwrite");
      await request(
        tx.objectStore(STORE).put(
          { key, at: Date.now(), indexVersion },
          VERIFIED_SET_KEY,
        ),
      );
    } finally {
      db.close();
    }
  } catch { /* verified again next time */ }
}

/** Bytes from this size on are stored as a `Blob`. */
const BLOB_FROM = 16 << 20;

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null &&
    Object.getPrototypeOf(value) === Object.prototype;
}

/** `value` with every large `Uint8Array` in it as a `Blob`: Chrome refuses a
 * record over 127 MiB, which a notebook with ipykernel is, and keeps a record's
 * Blobs outside that count. An array found twice, as a program two processes
 * run, is one Blob. */
function inBlobs(value: unknown, made = new Map<Uint8Array, Blob>()): unknown {
  if (value instanceof Uint8Array) {
    if (value.byteLength < BLOB_FROM) return value;
    const blob = made.get(value) ??
      new Blob([value as Uint8Array<ArrayBuffer>]);
    made.set(value, blob);
    return blob;
  }
  if (Array.isArray(value)) return value.map((of) => inBlobs(of, made));
  if (!isPlain(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, of]) => [name, inBlobs(of, made)]),
  );
}

/** What {@link inBlobs} was given. A record from before it has no Blobs. */
async function outOfBlobs(
  value: unknown,
  read = new Map<Blob, Promise<Uint8Array>>(),
): Promise<unknown> {
  if (value instanceof Blob) {
    const bytes = read.get(value) ??
      value.arrayBuffer().then((buffer) => new Uint8Array(buffer));
    read.set(value, bytes);
    return await bytes;
  }
  if (Array.isArray(value)) {
    return await Promise.all(value.map((of) => outOfBlobs(of, read)));
  }
  if (!isPlain(value)) return value;
  return Object.fromEntries(
    await Promise.all(
      Object.entries(value).map(async (
        [name, of],
      ) => [name, await outOfBlobs(of, read)]),
    ),
  );
}

export async function storeSnapshot(
  snapshot: StoredSnapshot,
  key = KEY,
): Promise<void> {
  const image = inBlobs(snapshot.image);
  await put({ ...snapshot, image }, key).catch((error) => {
    // Safari stores no Blob in a private window, but has no such limit.
    if (error?.name === "QuotaExceededError") throw error;
    return put(snapshot, key).catch(() => {
      throw error;
    });
  });
}

async function put(record: unknown, key: string): Promise<void> {
  const db = await open();
  try {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(record, key);
    // Not the put request: for a record larger than the browser stores, Chrome
    // aborts the transaction and the request fires no event.
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(tx.error ?? new Error("IndexedDB aborted the store"));
    });
  } finally {
    db.close();
  }
}

export async function loadSnapshot(
  key = KEY,
): Promise<StoredSnapshot | undefined> {
  const db = await open();
  try {
    const tx = db.transaction(STORE, "readonly");
    const found = await request(tx.objectStore(STORE).get(key));
    if (found === undefined) return undefined;
    return {
      ...found,
      image: await outOfBlobs(found.image),
    } as StoredSnapshot;
  } finally {
    db.close();
  }
}

export async function clearSnapshot(key = KEY): Promise<void> {
  const db = await open();
  try {
    const tx = db.transaction(STORE, "readwrite");
    await request(tx.objectStore(STORE).delete(key));
  } finally {
    db.close();
  }
}
