/**
 * Where the continuous-snapshot demo keeps its newest sandbox image: one
 * IndexedDB record, overwritten on every seal. IndexedDB structured-clones
 * the image as is (`Uint8Array`s and the `bigint` kernel token), holds far
 * more than the ~10 MB an image weighs, and outlives the tab — which is the
 * whole demo.
 */
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";

/** Written into the terminal (and the page driver's output) at a restore. */
export const RESTORE_MARKER = "--- restored from snapshot ---";

const DB_NAME = "yurt-snapshot-demo";
const STORE = "images";
/** The continuous-snapshot demo's record. */
const KEY = "newest";
/** The notebook kernel's record (src/notebook_kernel_worker.ts). */
export const NOTEBOOK_KEY = "notebook";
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
  sealedAt: number;
  /** SHA-256 of the kernel.wasm the image was sealed under. A kernel memory
   *  image only means something to the binary that produced it; after a
   *  kernel pin bump the image is dropped rather than installed over a
   *  different build. */
  kernelSha256: string;
  /** The Python set the image was sealed with, on the slim image (its
   * python and python-seal releases: `name@version-build:sha256`, joined).
   * A snapshot resumes only on that very set: a page that now installs
   * another one refuses it. Absent: sealed with the full image's pinned
   * seal. */
  pythonSet?: string;
  /** The package index's `index_version` the set was resolved from (it only
   * ever increases: `pkg` refuses a lower one). A page that reads a lower
   * one is behind, not on a newer set. */
  indexVersion?: number;
  /** Host-side state the image cannot carry, for the owner of the record
   *  to restore alongside it (the notebook kernel's cell in progress). */
  attachments?: Record<string, unknown>;
};

/** Whether `stored` was sealed under a newer package index than the one
 * the page read now (`indexVersion`): the page's index is behind (a CDN can
 * serve the previous one for a few minutes), so a set mismatch says nothing
 * about the stored set. A set withdrawn since (yanked, deleted, or a
 * release the page cannot fetch) comes with a higher index_version. */
export function sealedUnderNewerIndex(
  stored: Pick<StoredSnapshot, "indexVersion">,
  indexVersion: number | undefined,
): boolean {
  return stored.indexVersion !== undefined && indexVersion !== undefined &&
    indexVersion < stored.indexVersion;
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

/** The Suspend/Resume kernel's record of the last set `pkg` verified here. */
const VERIFIED_SET_KEY = "notebook-verified-set";

/** What a verification covers: the set's releases with their sha256s
 * (`pythonSet`), and the slim image, whose `pkg` and trusted signers judged
 * them. Another of either is verified anew. */
export function verifiedSetKey(pythonSet: string, slimImage: string): string {
  return `${slimImage} ${pythonSet}`;
}

/** Whether `pkg` verified exactly `key` ({@link verifiedSetKey}) in this
 * browser before. The record is as trustworthy as a suspended sandbox, which
 * is kept in the same store and resumed without `pkg`; the archives are
 * checked against the set's sha256s on every start either way. Storage that
 * cannot be read is a no. */
export async function wasVerified(key: string): Promise<boolean> {
  try {
    const db = await open();
    try {
      const tx = db.transaction(STORE, "readonly");
      return await request(tx.objectStore(STORE).get(VERIFIED_SET_KEY)) === key;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** Record that `pkg` verified `key`, in place of the last one. Storage that
 * refuses it costs the next start a verification, not this one. */
export async function recordVerified(key: string): Promise<void> {
  try {
    const db = await open();
    try {
      const tx = db.transaction(STORE, "readwrite");
      await request(tx.objectStore(STORE).put(key, VERIFIED_SET_KEY));
    } finally {
      db.close();
    }
  } catch { /* verified again next time */ }
}

export async function storeSnapshot(
  snapshot: StoredSnapshot,
  key = KEY,
): Promise<void> {
  const db = await open();
  try {
    const tx = db.transaction(STORE, "readwrite");
    await request(tx.objectStore(STORE).put(snapshot, key));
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
    return (found ?? undefined) as StoredSnapshot | undefined;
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
