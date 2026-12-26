/**
 * What the suspend/resume notebook kernel stages from the playground image:
 * the Python stdlib, /etc and BusyBox's shell commands, nothing else. The
 * ramfs lives in the kernel's memory and every staged byte is copied on every
 * seal, so the image's other 200 MB (clang, site-packages, the interpreter
 * itself) stay out; the interpreter arrives as `python3-seal.wasm` instead.
 */
const PYTHON_STDLIB = "/usr/local/lib/python3.14/";
/** Stdlib trees a notebook cell never needs; together most of the stdlib's
 *  bytes, and every one of them would be copied on every seal. */
const PYTHON_STDLIB_SKIPPED = [
  "site-packages/",
  "config-3.14/",
  "idlelib/",
  "tkinter/",
  "turtledemo/",
  "lib2to3/",
  "ensurepip/",
  "pydoc_data/",
  "test/",
  "tests/",
  "__pycache__/",
];
/** What an image has in /bin that is not BusyBox: programs of their own, whose
 *  bytes every seal would copy (`pkg` alone: a package it installed too). */
const BIN_SKIPPED = ["/bin/pkg", "/bin/make", "/bin/zsh"];
/** Whether an image entry is staged whatever Python's stdlib comes from:
 *  /etc, and BusyBox with its links, for `subprocess` (about 8 MiB of kernel
 *  memory). */
export function stagedSystemPath(path: string): boolean {
  return path.startsWith("/etc/") ||
    (path.startsWith("/bin/") && !BIN_SKIPPED.includes(path));
}
/** Whether an image entry is staged for the guest. */
export function stagedPath(path: string): boolean {
  if (stagedSystemPath(path)) return true;
  if (!path.startsWith(PYTHON_STDLIB)) return false;
  const rel = path.slice(PYTHON_STDLIB.length);
  return !PYTHON_STDLIB_SKIPPED.some((skipped) =>
    rel.startsWith(skipped) || rel.includes(`/${skipped}`)
  );
}

/** The guest's `TZ` for `Date.getTimezoneOffset()`'s minutes. A POSIX zone: the
 * guest has no zone files, so a change to or from summer time is not followed. */
export function posixTimeZone(minutesBehindUtc: number): string {
  const [h, m] = [
    Math.floor(Math.abs(minutesBehindUtc) / 60),
    Math.abs(minutesBehindUtc) % 60,
  ].map((n) => String(n).padStart(2, "0"));
  const [name, offset] = minutesBehindUtc > 0 ? ["-", ""] : ["+", "-"];
  return `<${name}${h}${m}>${offset}${h}:${m}`;
}
