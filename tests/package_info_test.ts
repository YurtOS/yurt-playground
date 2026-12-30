/** The Packages panel's groups, search and texts (src/package_info.ts). */
import { assert, assertEquals } from "@std/assert";
import {
  groupPackages,
  installedMessage,
  PACKAGE_INFO,
} from "../src/package_info.ts";
import { NOT_LISTED } from "../src/packages.ts";

const none: ReadonlySet<string> = new Set();

Deno.test("known programs come first, libraries apart, unknown packages last", () => {
  assertEquals(
    groupPackages(["zlib", "brand-new", "go", "git", "xz"], none, none),
    {
      programs: ["git", "go", "xz", "brand-new"],
      libraries: ["zlib"],
      installed: [],
    },
  );
  assertEquals(PACKAGE_INFO.has("brand-new"), false);
  assertEquals(installedMessage("brand-new"), "Installed brand-new.");
});

Deno.test("an installed package is only under Installed", () => {
  // pkg's list wins over the image: a command pkg put there is pkg's.
  // zsh is the image's own, and python-seal is left out even installed.
  assertEquals(
    groupPackages(
      ["git", "zlib", "rtk", "zsh", "python-seal"],
      new Set(["rtk", "zlib", "python-seal"]),
      new Set(["zsh", "rtk"]),
    ),
    { programs: ["git"], libraries: [], installed: ["rtk", "zlib"] },
  );
  assertEquals([...NOT_LISTED.keys()], ["python-seal", "python-browser"]);
  for (const why of NOT_LISTED.values()) assert(why.length > 0);
});

Deno.test("a package installed from its row keeps its place", () => {
  assertEquals(
    groupPackages(
      ["git", "zlib", "rtk"],
      new Set(["git", "rtk"]),
      none,
      "",
      new Set(["git"]),
    ),
    { programs: ["git"], libraries: ["zlib"], installed: ["rtk"] },
  );
});

Deno.test("a search looks in the name, the description and the command", () => {
  const names = ["git", "gh", "sqlite", "libpq", "brand-new"];
  const search = (query: string) => {
    const { programs, libraries } = groupPackages(names, none, none, query);
    return [...programs, ...libraries];
  };
  assertEquals(search("  "), ["git", "gh", "sqlite", "brand-new", "libpq"]);
  assertEquals(search("SQLITE3"), ["sqlite"]);
  assertEquals(search("client postgres"), ["libpq"]);
  assertEquals(search("github"), ["gh"]);
  assertEquals(search("brand"), ["brand-new"]);
  assertEquals(search("git nothing"), []);
});

Deno.test("the panel says what to type after an install", () => {
  assertEquals(
    installedMessage("gemini-cli"),
    "Installed gemini-cli. Type gemini in the terminal.",
  );
  assertEquals(
    installedMessage("jq"),
    "Installed jq. Type jq in the terminal.",
  );
  assertEquals(installedMessage("zlib"), "Installed zlib.");
});
