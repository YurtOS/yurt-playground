import { assertEquals, assertThrows } from "@std/assert";
import { leaderOf, sealedUnderNewerIndex } from "../src/snapshot_store.ts";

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
