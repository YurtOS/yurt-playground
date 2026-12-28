/**
 * The machine the page's Save keeps in this browser, for the start screen's
 * Continue: one IndexedDB record, replaced only once the next one is stored
 * whole. The file inside is the one "Save to a file" downloads: signed with
 * this browser's key and checked like any other when it is opened
 * (src/sandbox_file.ts loadSandbox).
 */
import type { SnapshotIdentity } from "./snapshot_pin.ts";

export const SAVED_MACHINE_DB = "yurt-playground-machine";
const STORE = "machine";
const KEY = "saved";

export type SavedMachine = {
  file: Blob;
  /** When it was saved, in ms since the epoch: which save this is, too. */
  savedAt: number;
  /** The build that saved it ({@link sameBuild}). */
  build: SnapshotIdentity;
};

/** Whether this page's build opens what `saved` was saved by. The file says
 * the same, signed; this is only what the start screen offers. */
export function sameBuild(
  saved: SnapshotIdentity,
  page: SnapshotIdentity,
): boolean {
  return (Object.keys(page) as (keyof SnapshotIdentity)[]).every((part) =>
    saved?.[part] === page[part]
  );
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB failed"));
  });
}

async function withDb<T>(
  factory: IDBFactory,
  run: (db: IDBDatabase) => Promise<T>,
): Promise<T> {
  const opening = factory.open(SAVED_MACHINE_DB, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(STORE);
  const db = await request(opening);
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

/** Keep `machine` in place of the one before, which stays if this fails: also
 * when storage does not answer in `ms`, and would only do it later. */
export function keepMachine(
  machine: SavedMachine,
  factory: IDBFactory = indexedDB,
  ms = 60_000,
): Promise<void> {
  const late = new AbortController();
  return answered(store(machine, factory, late.signal), ms)
    .finally(() => late.abort());
}

async function store(
  machine: SavedMachine,
  factory: IDBFactory,
  late: AbortSignal,
): Promise<void> {
  try {
    await put(machine, factory, late);
  } catch (error) {
    // Safari stores no Blob in a private window; it does store the bytes.
    if ((error as { name?: string })?.name === "QuotaExceededError") {
      throw error;
    }
    const file = await machine.file.arrayBuffer();
    await put({ ...machine, file }, factory, late).catch(() => {
      throw error;
    });
  }
}

/** `storing`, or a rejection after `ms`: storage that never answers must not
 * hold the page's Save for good. */
export function answered<T>(storing: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    storing,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("the browser's storage did not answer")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function put(
  record: unknown,
  factory: IDBFactory,
  late: AbortSignal,
): Promise<void> {
  return withDb(factory, (db) => {
    late.throwIfAborted();
    const tx = db.transaction(STORE, "readwrite");
    late.addEventListener("abort", () => {
      try {
        tx.abort();
      } catch {
        // Already over.
      }
    });
    tx.objectStore(STORE).put(record, KEY);
    // The transaction, not the put: Chrome aborts it, with no event on the
    // request, for a record larger than it stores.
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(tx.error ?? new Error("the browser did not store it"));
    });
  });
}

/** The machine kept here, if any. A Blob's file is not read yet. */
export async function keptMachine(
  factory: IDBFactory = indexedDB,
): Promise<SavedMachine | undefined> {
  const found = await withDb(
    factory,
    (db) =>
      request<
        (Omit<SavedMachine, "file"> & { file: Blob | ArrayBuffer }) | undefined
      >(
        db.transaction(STORE, "readonly").objectStore(STORE).get(KEY),
      ),
  );
  if (found === undefined) return undefined;
  const { file } = found;
  return { ...found, file: file instanceof Blob ? file : new Blob([file]) };
}

/** {@link keptMachine} for the start screen: storage that is refused, or does
 * not answer in `ms`, keeps nothing, and never holds Start back. */
export async function machineToOffer(
  ms = 2_000,
  read: () => Promise<SavedMachine | undefined> = keptMachine,
): Promise<SavedMachine | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** "Dec 28, 2:59 PM", in the reader's own locale. */
export function savedWhen(savedAt: number, locale?: string): string {
  return new Date(savedAt).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
