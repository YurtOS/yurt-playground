import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { archiveMembers, sdkRebuildList } from "../scripts/sdk-rebuild-list.ts";

const text = (value: string) => new TextEncoder().encode(value.padEnd(100));

/** A GNU static library; a name over 15 bytes goes in the name table. */
function archive(members: Record<string, Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  const out: number[] = [...encoder.encode("!<arch>\n")];
  const add = (name: string, data: Uint8Array) => {
    out.push(...encoder.encode(
      name.padEnd(48) + String(data.length).padEnd(10) + "`\n",
    ));
    out.push(...data, ...(data.length % 2 ? [10] : []));
  };
  add("/", new Uint8Array(4));
  let table = "";
  const names = Object.keys(members).map((name) => {
    if (name.length < 16) return `${name}/`;
    const at = table.length;
    table += `${name}/\n`;
    return `/${at}`;
  });
  if (table) add("//", encoder.encode(table));
  Object.values(members).forEach((data, index) => add(names[index], data));
  return new Uint8Array(out);
}

async function tree(files: Record<string, Uint8Array>): Promise<string> {
  const root = await Deno.makeTempDir();
  for (const [path, bytes] of Object.entries(files)) {
    const at = `${root}/${path}`;
    await Deno.mkdir(at.slice(0, at.lastIndexOf("/")), { recursive: true });
    await Deno.writeFile(at, bytes);
  }
  return root;
}

Deno.test("only packages with a copy of a changed SDK file are named", async () => {
  const kept = text("kept.o");
  const before = text("changed.o, before");
  const after = text("changed.o, after");
  const roots = await Promise.all([
    tree({
      "lib/crt1.o": text("crt before"),
      "lib/libc.a": archive({ "kept.o": kept, "changed.o": before }),
      "VERSION": new TextEncoder().encode("65"),
    }),
    tree({
      "lib/crt1.o": text("crt after"),
      "lib/libc.a": archive({ "kept.o": kept, "changed.o": after }),
      "lib/libown.a": archive({ "new.o": text("new") }),
      "VERSION": new TextEncoder().encode("66"),
    }),
    tree({
      // A whole file.
      "clang/usr/lib/crt1.o": text("crt before"),
      // One member, in a library of the package's own.
      "flang/usr/lib/all.a": archive({
        "own.o": text("own"),
        "a-name-over-fifteen-bytes.o": before,
      }),
      // Unchanged and own pieces, and a short file that matches by chance.
      "rust/usr/lib/libstd.rlib": archive({ "kept.o": kept }),
      "rust/usr/version": new TextEncoder().encode("65"),
      "jq/usr/bin/jq": text("jq"),
      // Its own, older build of a changed library.
      "lapack/usr/lib/libc.a": archive({ "changed.o": text("older") }),
      // A changed library without the member that changed.
      "part/usr/lib/libc.a": archive({ "kept.o": kept }),
      "empty/usr/lib/libc.a": archive({}),
      // Its own build of a library that only the new SDK has.
      "own/usr/lib/libown.a": archive({ "changed.o": text("older") }),
      // Rebuilt already.
      "done/usr/lib/crt1.o": text("crt after"),
      "done/usr/lib/libc.a": archive({ "kept.o": kept, "changed.o": after }),
    }),
  ]);
  try {
    const [oldSdk, newSdk, packages] = roots;
    assertEquals(await sdkRebuildList(oldSdk, newSdk, packages), [
      { package: "clang", stale: ["usr/lib/crt1.o"] },
      { package: "empty", stale: ["usr/lib/libc.a (own build)"] },
      {
        package: "flang",
        stale: ["usr/lib/all.a(a-name-over-fifteen-bytes.o)"],
      },
      { package: "lapack", stale: ["usr/lib/libc.a (own build)"] },
      { package: "part", stale: ["usr/lib/libc.a (own build)"] },
    ]);
    assertEquals(await sdkRebuildList(newSdk, newSdk, packages), []);
  } finally {
    for (const root of roots) await Deno.remove(root, { recursive: true });
  }
});

Deno.test("an empty SDK or packages directory is an error, not an empty list", async () => {
  const empty = await Deno.makeTempDir();
  const sdk = await tree({ "lib/crt1.o": text("crt") });
  try {
    await assertRejects(
      () => sdkRebuildList(empty, sdk, sdk),
      Error,
      "no files",
    );
    await assertRejects(
      () => sdkRebuildList(sdk, sdk, empty),
      Error,
      "no packages",
    );
  } finally {
    await Deno.remove(empty, { recursive: true });
    await Deno.remove(sdk, { recursive: true });
  }
});

Deno.test("a broken archive is refused", () => {
  const broken = archive({ "a.o": text("a") });
  broken[8 + 58] = 0;
  assertThrows(() => archiveMembers(broken), Error, "malformed archive");
});
