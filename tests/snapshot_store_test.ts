import { assertEquals } from "@std/assert";
import {
  sealedUnderNewerIndex,
  verificationHolds,
  VERIFIED_FOR_MS,
  verifiedSetKey,
} from "../src/snapshot_store.ts";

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

Deno.test("a verification counts for a week, for the same releases, image and repository", () => {
  const verified = {
    pythonSet: "python@1-yurt_1:aa;python-seal@1-yurt_1:bb",
    slimImage: "i",
    stdlibFromImage: false,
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
      { pythonSet: "python@1-yurt_1:aa;python-seal@1-yurt_1:cc" },
      { slimImage: "j" },
      { stdlibFromImage: true },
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
