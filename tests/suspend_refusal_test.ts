import { assertEquals, assertStringIncludes } from "@std/assert";
import { NotStored, suspendRefusal } from "../src/suspend_refusal.ts";

const PYTHON = 2;
const named = (name: string, message: string) =>
  Object.assign(new Error(message), { name });
const unstored = (name: string, message: string) =>
  new NotStored("not stored", { cause: named(name, message) });

/** The kernel host's own words (worker_seal.ts, worker_host.ts, mod.ts and
 * accept_import.ts at the pinned kernel), and what a visitor needs to hear. */
const cases: [string, unknown, string[]][] = [
  [
    "a failed or finished import of a compiled module",
    named(
      "UnsupportedCheckpointSeal",
      "pid 2 is not sealable: the host grew its table (a dlsym slot, or a module load), which the image cannot carry",
    ),
    ["compiled module", "even if the import failed", "Restart the kernel"],
  ],
  [
    "a module that is loaded",
    new Error("pid 2 is not sealable: it has 1 runtime-linked module(s)"),
    ["compiled module", "Restart the kernel"],
  ],
  [
    "the same, in the kernel's words",
    new Error(
      "cannot seal: address space 2 holds a dlopen'ed module; a checkpoint cannot carry it until the rest of slice 21 (#4248)",
    ),
    ["compiled module", "even if the import failed", "Restart the kernel"],
  ],
  [
    "another program that did the same",
    new Error("pid 12 is not sealable: the host grew its table (a dlsym slot)"),
    ["a program this notebook started", "Stop it"],
  ],
  [
    "a program built without support for it",
    new Error(
      "pid 7 is not sealable: its module lacks validated checkpoint support",
    ),
    ["a program this notebook started", "Stop it"],
  ],
  [
    "a cell that computes in silence",
    new Error(
      "sandbox seal timed out after 5000 ms; still running: 33 (pid 33 tid 48)",
    ),
    ["a thread or program it started", "when that prints, sleeps or ends"],
  ],
  [
    "an open connection",
    new Error(
      "cannot seal: the sandbox holds a host established TCP connection (handle 3), which no image carries yet (#6286)",
    ),
    ["network connection", "Close it", "clears the variables"],
  ],
  [
    "an open connection, in the kernel's words",
    new Error(
      "cannot capture pid 2 fd 7 (socket): its peer lives outside the sandbox",
    ),
    ["network connection", "Close it"],
  ],
  [
    "a wait on a connection",
    new Error(
      "cannot seal: a thread waits on socket readiness (ticket 9), which no image can carry",
    ),
    ["network connection"],
  ],
  [
    "a moment's work",
    named("SealNotReady", "pid 9 is exiting"),
    ["Press Suspend again"],
  ],
  [
    "a moment's work, by its text",
    new Error("cannot seal: a kernel operation must finish first; retry"),
    ["Press Suspend again"],
  ],
  [
    "no room to store it",
    unstored(
      "QuotaExceededError",
      "The current transaction exceeded its quota",
    ),
    ["no room", "Free some disk space"],
  ],
  [
    "a browser whose storage fails",
    unstored(
      "UnknownError",
      "Connection to Indexed Database server lost. Refresh the page to try again",
    ),
    ["browser's own storage failed", "copy what you need"],
  ],
  [
    "a browser that cannot open its storage",
    unstored(
      "UnknownError",
      "Internal error opening backing store for indexedDB.open.",
    ),
    ["browser's own storage failed"],
  ],
  [
    "a browser whose storage fails in other words",
    unstored("InvalidStateError", "The database connection is closing."),
    ["browser's own storage failed", "copy what you need"],
  ],
  [
    "Python gone",
    new Error("Python has exited; restart the kernel"),
    ["Python has exited", "Restart the kernel"],
  ],
  [
    "anything else",
    new Error("cannot capture pid 2 fd 5 (inotify): no image carries it"),
    ["Press Suspend again", "restart the kernel"],
  ],
];

Deno.test("a refused Suspend says what happened and what to do", async (t) => {
  for (const [name, error, wanted] of cases) {
    await t.step(name, () => {
      const said = suspendRefusal(error, PYTHON);
      for (const text of wanted) assertStringIncludes(said, text);
      // Nothing of the kernel's own vocabulary reaches the page.
      assertEquals(
        /\bpid\b|\btid\b|\bfd\b|seal|image|dlsym|host|ticket|#\d/i.exec(said),
        null,
        said,
      );
    });
  }
});
