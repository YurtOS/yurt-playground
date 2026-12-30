import { assertEquals } from "@std/assert";
import { linuxRemark, terminalGreeting } from "../src/linux_remark.ts";

const release = (name: string, version: string) => ({
  name,
  version,
  build: "yurt_0",
});

Deno.test("the remark names the shell, git and Python, and says what is missing", () => {
  const base = [
    release("ca-certificates", "2026.9.25"),
    release("git", "2.55.0"),
  ];
  // The phone's: the slim image as it boots.
  assertEquals(
    linuxRemark(base),
    "BusyBox shell, git 2.55.0, ca-certificates; no Python, no Jupyter",
  );
  // The tablet's: python alone.
  assertEquals(
    linuxRemark([...base, release("python", "3.14.7")]),
    "BusyBox shell, git 2.55.0, Python 3.14.7, ca-certificates; no Jupyter",
  );
  // The desktop's: the whole set.
  assertEquals(
    linuxRemark([
      ...base,
      release("python", "3.14.7"),
      release("numpy", "2.5.0"),
      release("pyzmq", "26.4.0"),
      release("jupyter-kernel", "0.0.1"),
    ]),
    "BusyBox shell, git 2.55.0, Python 3.14.7, numpy 2.5.0, pyzmq 26.4.0, Jupyter kernel 0.0.1, ca-certificates",
  );
  // Go's: the go package, no Python.
  assertEquals(
    linuxRemark([...base, release("go", "1.28.0-devel")]),
    "BusyBox shell, git 2.55.0, Go 1.28.0-devel, ca-certificates; no Python, no Jupyter",
  );
  // Nothing installed, or a list that could not be read.
  assertEquals(linuxRemark([]), "BusyBox shell; no Python, no Jupyter");
  // More than one other package is counted, not listed.
  assertEquals(
    linuxRemark([...base, release("jq", "1.7"), release("xz", "5.6")]),
    "BusyBox shell, git 2.55.0, 3 more packages (pkg list); no Python, no Jupyter",
  );
});

Deno.test("the remark names the tools the image has outside pkg, after the packages", () => {
  const base = [
    release("ca-certificates", "2026.9.25"),
    release("git", "2.55.0"),
  ];
  const tools = ["zsh", "make", "curl", "jq", "sqlite3", "zstd", "xz"];
  // The phone's snapshot, and the plain boot of the slim image.
  assertEquals(
    linuxRemark(base, tools),
    "BusyBox shell, git 2.55.0, ca-certificates; also zsh, make, curl, jq, sqlite3, zstd, xz; no Python, no Jupyter",
  );
  // The desktop's: nothing missing to say.
  assertEquals(
    linuxRemark([
      ...base,
      release("python", "3.14.7"),
      release("numpy", "2.5.0"),
      release("pyzmq", "26.4.0"),
      release("jupyter-kernel", "0.0.1"),
    ], ["zsh", "make"]),
    "BusyBox shell, git 2.55.0, Python 3.14.7, numpy 2.5.0, pyzmq 26.4.0, Jupyter kernel 0.0.1, ca-certificates; also zsh, make",
  );
  // A tool pkg lists is pkg's: named among the packages, not again.
  assertEquals(
    linuxRemark([...base, release("jq", "1.7")], ["zsh", "jq"]),
    "BusyBox shell, git 2.55.0, 2 more packages (pkg list); also zsh; no Python, no Jupyter",
  );
});

Deno.test("the terminal's first line offers only what works in this sandbox", () => {
  assertEquals(
    terminalGreeting([release("python", "3.14.7")], true),
    "Linux shell with Python. Try: ls, python3, sudo apt install git",
  );
  // No Python, git already there.
  assertEquals(
    terminalGreeting([release("git", "2.55.0")], true),
    "Linux shell. Try: ls",
  );
  // No packages can be installed.
  assertEquals(
    terminalGreeting([release("python", "3.14.7")], false),
    "Linux shell with Python. Try: ls, python3",
  );
});

Deno.test("the terminal's first line names Rust and the program to build", () => {
  assertEquals(
    terminalGreeting([release("rust", "1.96.0")], true, { mainRs: true }),
    "Linux shell with Rust. Try: rustc main.rs && ./main, ls, sudo apt install git",
  );
  // rust installed by hand: there is no ~/main.rs to compile.
  assertEquals(
    terminalGreeting(
      [release("python", "3.14.7"), release("rust", "1.96.0")],
      false,
    ),
    "Linux shell with Python and Rust. Try: cargo new hello, ls, python3",
  );
});
