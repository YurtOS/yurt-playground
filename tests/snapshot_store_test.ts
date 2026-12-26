import { assertEquals, assertRejects } from "@std/assert";
import {
  sealedUnderNewerIndex,
  type StoredSnapshot,
  storeSnapshot,
} from "../src/snapshot_store.ts";

Deno.test("a store the browser aborts is refused with the transaction's error", async () => {
  // As Chrome does for a record too large: the put request fires no event.
  const tx = {
    error: new DOMException("too large", "DataError"),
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
  try {
    await assertRejects(
      () => storeSnapshot({} as StoredSnapshot),
      DOMException,
      "too large",
    );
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
