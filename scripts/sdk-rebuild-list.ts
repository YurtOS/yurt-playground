// Names the published packages to rebuild for a new guest SDK: those that hold
// a copy of an SDK file the new SDK changed. A copy is a whole file, or a
// member of a static library, since a package may repack one.
//
//   scripts/sdk-rebuild-list.ts <old-sdk> <new-sdk> <packages>
//
// Three unpacked directories; <packages> has one directory per package, as
// yurtos-kernel's scripts/fetch-published-packages.ts writes them.
//
// A program that is only linked with an SDK library is not named: any libc
// change would name every program. Rebuild those a fix is for.
import { join, relative } from "node:path";

const AR_MAGIC = "!<arch>\n";
const AR_HEADER = 60;
// Shorter pieces (a version, a one-line header) match by chance.
const MIN_BYTES = 64;

const latin1 = new TextDecoder("latin1");

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return latin1.decode(new Uint8Array(hash));
}

/** The members of a static library, without its symbol and name tables. */
export function archiveMembers(
  bytes: Uint8Array,
): { name: string; data: Uint8Array }[] {
  const members = [];
  let longNames = "";
  for (let at = AR_MAGIC.length; at + AR_HEADER <= bytes.length;) {
    const header = latin1.decode(bytes.subarray(at, at + AR_HEADER));
    const size = Number(header.slice(48, 58));
    if (!header.endsWith("`\n") || !Number.isInteger(size)) {
      throw new Error(`malformed archive member at ${at}`);
    }
    let name = header.slice(0, 16).trimEnd();
    const data = bytes.subarray(at + AR_HEADER, at + AR_HEADER + size);
    at += AR_HEADER + size + size % 2;
    if (name === "/" || name === "/SYM64/") continue;
    if (name === "//") {
      longNames = latin1.decode(data);
      continue;
    }
    if (/^\/\d+$/.test(name)) {
      const start = Number(name.slice(1));
      name = longNames.slice(start, longNames.indexOf("\n", start));
    }
    members.push({ name: name.replace(/\/$/, ""), data });
  }
  return members;
}

/** Each piece of the files under `dir`: its digest, and where it is. */
async function pieces(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const add = async (bytes: Uint8Array, where: string) => {
    if (bytes.length < MIN_BYTES) return;
    const key = await digest(bytes);
    if (!found.has(key)) found.set(key, where);
  };
  const walk = async (at: string) => {
    for await (const entry of Deno.readDir(at)) {
      const path = join(at, entry.name);
      if (entry.isDirectory) await walk(path);
      if (!entry.isFile) continue;
      const bytes = await Deno.readFile(path);
      const where = relative(dir, path);
      await add(bytes, where);
      if (latin1.decode(bytes.subarray(0, AR_MAGIC.length)) !== AR_MAGIC) {
        continue;
      }
      for (const { name, data } of archiveMembers(bytes)) {
        await add(data, `${where}(${name})`);
      }
    }
  };
  await walk(dir);
  return found;
}

export interface Rebuild {
  package: string;
  /** The package's pieces that only the old SDK has. */
  stale: string[];
}

export async function sdkRebuildList(
  oldSdk: string,
  newSdk: string,
  packages: string,
): Promise<Rebuild[]> {
  const [before, after] = await Promise.all([pieces(oldSdk), pieces(newSdk)]);
  if (before.size === 0 || after.size === 0) {
    throw new Error("an SDK directory has no files");
  }
  const names = [];
  for await (const entry of Deno.readDir(packages)) {
    if (entry.isDirectory) names.push(entry.name);
  }
  if (names.length === 0) throw new Error(`${packages} has no packages`);
  const rebuilds: Rebuild[] = [];
  for (const name of names.sort()) {
    const stale = [];
    for (const [key, where] of await pieces(join(packages, name))) {
      if (before.has(key) && !after.has(key)) stale.push(where);
    }
    if (stale.length > 0) rebuilds.push({ package: name, stale: stale.sort() });
  }
  return rebuilds;
}

if (import.meta.main) {
  if (Deno.args.length !== 3) {
    console.error("usage: sdk-rebuild-list.ts <old-sdk> <new-sdk> <packages>");
    Deno.exit(2);
  }
  const [oldSdk, newSdk, packages] = Deno.args;
  const rebuilds = await sdkRebuildList(oldSdk, newSdk, packages);
  if (rebuilds.length === 0) {
    console.log("no package holds a copy of a file the new SDK changed");
  }
  for (const { package: name, stale } of rebuilds) {
    const more = stale.length > 3 ? `, and ${stale.length - 3} more` : "";
    console.log(`${name}: ${stale.slice(0, 3).join(", ")}${more}`);
  }
}
