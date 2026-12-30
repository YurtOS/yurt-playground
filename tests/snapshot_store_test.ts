import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import {
  leaderOf,
  loadSnapshot,
  sealedUnderNewerIndex,
  type StoredSnapshot,
  storeSnapshot,
  verificationHolds,
  VERIFIED_FOR_MS,
  verifiedSetKey,
} from "../src/snapshot_store.ts";

Deno.test("a store the browser aborts is refused with the transaction's error", async () => {
  // As Chrome does for a record too large: the put request fires no event.
  const tx = {
    error: new DOMException("too large", "DataError") as DOMException | null,
    onabort: () => {},
    objectStore: () => ({ put: () => (setTimeout(() => tx.onabort()), {}) }),
  };
  const open = {
    result: { transaction: () => tx, close: () => {} },
    onsuccess: () => {},
  };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: { open: () => (setTimeout(() => open.onsuccess()), open) },
  });
  const store = () => storeSnapshot({} as StoredSnapshot);
  try {
    await assertRejects(store, DOMException, "too large");
    tx.error = null;
    await assertRejects(store, Error, "aborted");
  } finally {
    Reflect.deleteProperty(globalThis, "indexedDB");
  }
});

Deno.test("an image's large memories are stored as Blobs, and read back as they were", async () => {
  const records = new Map<string, Record<string, unknown>>();
  let refuses: string | undefined;
  const answer = (result?: unknown) => {
    const request = { result, onsuccess: () => {} };
    setTimeout(() => request.onsuccess());
    return request;
  };
  const db = {
    close: () => {},
    transaction: () => {
      const tx = {
        error: new DOMException("no Blobs here", refuses),
        oncomplete: () => {},
        onabort: () => {},
        objectStore: () => ({
          put: (value: Record<string, unknown>, key: string) => {
            // deno-lint-ignore no-explicit-any
            const { kernelMemory } = value.image as any;
            if (refuses !== undefined && kernelMemory instanceof Blob) {
              return setTimeout(() => tx.onabort());
            }
            records.set(key, value);
            setTimeout(() => tx.oncomplete());
          },
          get: (key: string) => answer(records.get(key)),
        }),
      };
      return tx;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: { open: () => answer(db) },
  });
  try {
    const large = () => new Uint8Array(20 << 20).fill(7);
    const program = large();
    const image = () => ({
      version: 10,
      kernelToken: 5n,
      kernelBuildDigest: new Uint8Array([1, 2]),
      kernelMemory: large(),
      processes: [
        { pid: 2, memory: large(), stack: new Uint32Array([3]), program },
        { pid: 3, program },
      ],
      hostWaits: [],
    });
    const snapshot = {
      image: image(),
      pty: 1,
      sealedAt: 2,
      kernelSha256: "k",
      attachments: { cells: [undefined, null, "x"] },
    } as unknown as StoredSnapshot;
    await storeSnapshot(snapshot, "blobs");
    // deno-lint-ignore no-explicit-any
    const stored = records.get("blobs")!.image as any;
    assert(stored.kernelMemory instanceof Blob);
    assert(stored.processes[0].memory instanceof Blob);
    assertEquals(stored.kernelBuildDigest, new Uint8Array([1, 2]));
    // The caller's image is not touched.
    assertEquals(snapshot.image as unknown, image());
    const loaded = await loadSnapshot("blobs");
    assertEquals(loaded, snapshot);
    // What two processes share is stored and read once.
    assertStrictEquals(
      stored.processes[0].program,
      stored.processes[1].program,
    );
    // deno-lint-ignore no-explicit-any
    const [one, two] = loaded!.image.processes as any[];
    assertStrictEquals(one.program, two.program);
    // Safari in a private window stores no Blob: as arrays, then.
    refuses = "UnknownError";
    await storeSnapshot(snapshot, "private");
    assertEquals(records.get("private"), snapshot as unknown);
    // But where there is no room, there is none for those either.
    refuses = "QuotaExceededError";
    await assertRejects(() => storeSnapshot(snapshot, "full"), DOMException);
    assertEquals(records.has("full"), false);
    // A record from before this, with its memories in it.
    records.set("old", { ...snapshot });
    assertEquals(await loadSnapshot("old"), snapshot);
    assertEquals(await loadSnapshot("none"), undefined);
  } finally {
    Reflect.deleteProperty(globalThis, "indexedDB");
  }
});

Deno.test("a suspend is kept only while the page's index is behind the one it was sealed under", () => {
  // The page reads index 22; the suspend's set came from index 23 (a set
  // whose python-seal was published after python, say): the page is behind.
  assertEquals(sealedUnderNewerIndex({ indexVersion: 23 }, 22), true);
  // The same index, or a newer one (a set withdrawn by a yank or a
  // deletion is a newer index): the mismatch stands, and it is discarded.
  assertEquals(sealedUnderNewerIndex({ indexVersion: 23 }, 23), false);
  assertEquals(sealedUnderNewerIndex({ indexVersion: 23 }, 24), false);
  // Sealed before sets, or with no index read now: never kept.
  assertEquals(sealedUnderNewerIndex({}, 22), false);
  assertEquals(sealedUnderNewerIndex({ indexVersion: 23 }, undefined), false);
});

Deno.test("the watched process of a restored image is the recorded one, not the first", () => {
  const image = [{ pid: 3 }, { pid: 2 }, { pid: 5 }];
  assertEquals(leaderOf(image, 2), { pid: 2 });
  // Sealed before the pid was recorded: the image's one process.
  assertEquals(leaderOf([{ pid: 2 }], undefined), { pid: 2 });
  assertThrows(() => leaderOf(image, 9), Error, "does not hold process 9");
  assertThrows(() => leaderOf([], undefined), Error, "holds no process");
});

Deno.test("a verification counts for a week, for the same releases, image and repository", () => {
  const verified = {
    seal: "python-seal@1-yurt_1:bb",
    slimImage: "i",
    repoUrl: "https://repo.example/",
    repoId: undefined,
  };
  const key = verifiedSetKey(verified);
  const at = 1_000_000_000_000;
  assertEquals(
    verificationHolds({ key, at, indexVersion: 160 }, key, at + 1),
    160,
  );
  assertEquals(
    verificationHolds(
      { key, at, indexVersion: 160 },
      key,
      at + VERIFIED_FOR_MS,
    ),
    undefined,
  );
  // A clock set back, or a record this page did not write.
  assertEquals(
    verificationHolds({ key, at, indexVersion: 160 }, key, at - 1),
    undefined,
  );
  for (
    const record of [undefined, null, key, { key }, { key, at }, {
      at,
      indexVersion: 160,
    }]
  ) {
    assertEquals(verificationHolds(record, key, at), undefined);
  }
  for (
    const other of [
      { seal: "python-seal@1-yurt_1:cc" },
      { slimImage: "j" },
      { repoUrl: "https://other.example/" },
      { repoId: "other" },
    ]
  ) {
    const now = verifiedSetKey({ ...verified, ...other });
    assertEquals(
      verificationHolds({ key, at, indexVersion: 160 }, now, at),
      undefined,
    );
  }
});
