/**
 * What the Packages panel says about each package, and how it groups them.
 * The repository's metadata has no descriptions, so they are here; a
 * package that is not in the table is still listed, without one.
 */
import { NOT_LISTED } from "./packages.ts";

export type PackageInfo = {
  about: string;
  /** What to type, when it is not the package's name. */
  command?: string;
  /** Listed under "Libraries and build tools". */
  library?: true;
};

/** Not in the repository: pip installs it, over the sandbox's network. */
export const PANDAS = "pandas";

const program = (about: string, command?: string): PackageInfo => ({
  about,
  command,
});
const library = (about: string, command?: string): PackageInfo => ({
  about,
  command,
  library: true,
});

/** In the order the panel lists them: the best known first. */
export const PACKAGE_INFO: ReadonlyMap<string, PackageInfo> = new Map(
  Object.entries({
    git: program("Version control"),
    node: program("Run JavaScript, with npm"),
    python: program("The Python language"),
    [PANDAS]: program("Tables and data analysis in Python", "python3"),
    go: program("The Go language and its tools"),
    gh: program("GitHub from the terminal"),
    perl: program("The Perl language"),
    "gemini-cli": program("Google's AI agent for the terminal", "gemini"),
    clang: program("C and C++ compiler"),
    sqlite: program("A database in a single file", "sqlite3"),
    jq: program("Read and change JSON"),
    lazygit: program("Git with menus and panels"),
    btop: program("Watch processes and memory"),
    glow: program("Read Markdown in the terminal"),
    datasette: program("Browse and publish SQLite data"),
    mkpdf: program("Make a PDF from text"),
    pip: program("Install Python packages"),
    bash: program("The Bash shell"),
    zsh: program("The Z shell"),
    busybox: program("Small versions of common Unix tools"),
    file: program("Tell what kind of file something is"),
    openssl: program("Encryption, keys and certificates"),
    xz: program("Compress .xz files"),
    zstd: program("Compress .zst files"),
    rtk: program("Shorten command output for AI agents"),
    "yurtos-x86": program("Run x86-64 Linux programs"),
    pkg: program("Install packages from the terminal"),
    make: library("Run build steps from a Makefile"),
    flang: library("Fortran compiler"),
    pkgconf: library("Find libraries when compiling"),
    gettext: library("Translate programs"),
    binaryen: library("Optimize WebAssembly files"),
    "yurt-wasm-postlink": library("Finish programs built in this sandbox"),
    numpy: library("Arrays and math for Python"),
    "jupyter-kernel": library("Runs Python for notebooks"),
    pyzmq: library("ZeroMQ messaging for Python"),
    setuptools: library("Build Python packages"),
    "python-build-tools": library("cmake, ninja and patchelf for pip"),
    "python-dev": library("Python's C headers", "python3-config"),
    "curl-dev": library("Use curl from C programs", "curl-config"),
    "openssl-dev": library("Use OpenSSL from C programs"),
    libpq: library("PostgreSQL client library", "pg_config"),
    "mariadb-connector-c": library(
      "MariaDB and MySQL client library",
      "mariadb_config",
    ),
    "reference-lapack": library("Linear algebra: BLAS and LAPACK"),
    ncurses: library("Text screens in the terminal"),
    libffi: library("Call C functions from other languages"),
    libcxx: library("The C++ standard library"),
    zlib: library("Compression for C programs"),
    "ca-certificates": library("Certificates for secure connections"),
    tzdata: library("Time zones"),
    eudev: library("Device management", "udevadm"),
    tini: library("A tiny first process for containers"),
  }),
);

/** The names to show, by group. A package pkg installed is only under
 * `installed`; what the image has outside pkg (`inImage`) and what is
 * {@link NOT_LISTED} is nowhere. Every word of `query` must be in the
 * name, the description or the command. One in `stay` keeps its place when
 * it gets installed: its row does not jump away from the finger. */
export function groupPackages(
  names: Iterable<string>,
  installed: ReadonlySet<string>,
  inImage: ReadonlySet<string>,
  query = "",
  stay: ReadonlySet<string> = new Set(),
): { programs: string[]; libraries: string[]; installed: string[] } {
  const words = query.toLowerCase().split(/\s+/);
  const order = [...PACKAGE_INFO.keys()];
  // Unknown ones after the known, by name.
  const place = (name: string) =>
    PACKAGE_INFO.has(name) ? order.indexOf(name) : order.length;
  const groups = {
    programs: [] as string[],
    libraries: [] as string[],
    installed: [] as string[],
  };
  const sorted = [...names].sort((a, b) =>
    place(a) - place(b) || a.localeCompare(b)
  );
  for (const name of sorted) {
    const has = installed.has(name);
    // pkg's list first: a command pkg put there is pkg's, not the image's.
    if (NOT_LISTED.has(name) || (!has && inImage.has(name))) continue;
    const info = PACKAGE_INFO.get(name);
    const text = `${name} ${info?.about ?? ""} ${info?.command ?? ""}`
      .toLowerCase();
    if (!words.every((word) => text.includes(word))) continue;
    groups[
      has && !stay.has(name)
        ? "installed"
        : info?.library
        ? "libraries"
        : "programs"
    ]
      .push(name);
  }
  return groups;
}

/** What the panel says once `name` is installed. */
export function installedMessage(name: string): string {
  if (name === PANDAS) {
    return "Installed pandas. Type python3, then import pandas.";
  }
  const info = PACKAGE_INFO.get(name);
  return info === undefined || info.library
    ? `Installed ${name}.`
    : `Installed ${name}. Type ${info.command ?? name} in the terminal.`;
}
