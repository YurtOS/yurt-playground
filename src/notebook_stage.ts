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
/** Whether an entry of the slim image is staged, which has no Python: /etc,
 *  and BusyBox with its links, for `subprocess` (about 8 MiB of kernel
 *  memory). */
export function stagedSystemPath(path: string): boolean {
  return path.startsWith("/etc/") ||
    (path.startsWith("/bin/") && !BIN_SKIPPED.includes(path));
}
const SITE_PACKAGES = `${PYTHON_STDLIB}site-packages/`;
/** What the cell server's ipykernel imports of the jupyter-kernel package. Not
 *  debugpy, jedi and parso, which it does without: half of the package. */
const JUPYTER_MODULES = [
  "IPython",
  "asttokens",
  "comm",
  "dateutil",
  "decorator",
  "executing",
  "ipykernel",
  "ipython_pygments_lexers.py",
  "jupyter_client",
  "jupyter_core",
  "matplotlib_inline",
  "nest_asyncio.py",
  "packaging",
  "pexpect",
  "platformdirs",
  "prompt_toolkit",
  "ptyprocess",
  "pure_eval",
  "pygments",
  "six.py",
  "stack_data",
  "tornado",
  "traitlets",
  "typing_extensions.py",
  "wcwidth",
  "yurt_shell_cells.py",
];
/** Whether an entry of the jupyter-kernel package is staged: those modules, the
 *  psutil stub, and the config that has `!cmd` spawn. */
export function stagedJupyterPath(path: string): boolean {
  if (path === "/usr/share/yurt-jupyter/psutil.py") return true;
  if (path.startsWith("/usr/local/etc/ipython/")) return true;
  if (!path.startsWith(SITE_PACKAGES)) return false;
  const rel = path.slice(SITE_PACKAGES.length);
  // It reads its own version there, and does not import without one.
  if (/^prompt_toolkit-[^/]+\/METADATA$/.test(rel)) return true;
  return JUPYTER_MODULES.includes(rel.split("/")[0]) &&
    !/\/(tests?|__pycache__)\/|\.pyi$/.test(rel) &&
    // The lexers a traceback and a Python cell use; the rest are 4 MB.
    (!rel.startsWith("pygments/lexers/") ||
      /\/(__init__|_mapping|python)\.py$/.test(rel));
}
/** Whether an entry of the full image is staged for the guest. */
export function stagedPath(path: string): boolean {
  if (stagedSystemPath(path) || stagedJupyterPath(path)) return true;
  // python-seal has its own.
  if (path.startsWith(`${SITE_PACKAGES}zmq/`)) return true;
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
