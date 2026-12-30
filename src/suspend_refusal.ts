/** The sandbox was sealed, but the browser did not keep it: `cause` says why. */
export class NotStored extends Error {
  override name = "NotStored";
}

/** For a store's `catch`. */
export function notStored(cause: unknown): never {
  throw new NotStored("the browser did not store the sandbox", { cause });
}

/**
 * What the suspend/resume notebook says when the sandbox cannot be stored:
 * what happened and what the visitor can do. The kernel host names each
 * refusal for its own developers ("pid 2 is not sealable: the host grew its
 * table ..."); that text goes to the console.
 *
 * Read from the text, since most refusals are plain `Error`s. One this does
 * not know gets the last answer, which promises nothing.
 */
export function suspendRefusal(refusal: unknown, pythonPid: number): string {
  const storing = refusal instanceof NotStored;
  const error = storing ? refusal.cause : refusal;
  const name = error instanceof Error ? error.name : "";
  const detail = error instanceof Error ? error.message : String(error);
  if (storing) {
    if (name === "QuotaExceededError" || /IndexedDB aborted/.test(detail)) {
      return "the browser has no room to store this notebook. Free some disk " +
        "space, or clear other sites' data, and press Suspend again.";
    }
    // No advice to restart the kernel: that opens the same storage, so it does
    // not help, and it could lose the files too.
    return "the browser's own storage failed. Press Suspend again. If it " +
      "keeps failing, copy what you need out of the notebook before you " +
      "restart the browser.";
  }
  if (/^Python has exited/.test(detail)) {
    return "Python has exited. Restart the kernel to go on.";
  }
  if (/timed out/.test(detail)) {
    return "a cell, or a thread or program it started, was busy the whole " +
      "time. The notebook can be suspended when that prints, sleeps or " +
      "ends; try again then.";
  }
  if (
    name === "SealNotReady" ||
    /; retry$|still starting$|has not started$|being staged$|result is unread$/
      .test(detail)
  ) {
    return "the notebook was in the middle of something. Press Suspend again " +
      "in a moment.";
  }
  if (
    /\(socket\)|the sandbox (holds|is opening) a host|pending accept|socket readiness/
      .test(detail)
  ) {
    return "a network connection is open, which cannot be stored. Close it " +
      "and press Suspend again. Restarting the kernel closes it too, but " +
      "clears the variables.";
  }
  const pid = /\bpid (\d+)/.exec(detail)?.[1];
  if (pid !== undefined && Number(pid) !== pythonPid) {
    return "a program this notebook started is still running and cannot be " +
      "stored. Stop it, or wait for it to end, and press Suspend again.";
  }
  if (/grew its table|runtime-linked module|dlopen'ed module/.test(detail)) {
    // The kernel host gives no table slot back, so a load that failed counts
    // too, until the process is a new one.
    return "this Python, or a program it started, has used a compiled module " +
      "(a .so file, or ctypes), and then it cannot be stored, even if the import failed. Restart the " +
      "kernel, which clears all variables; Suspend works again until the " +
      "next such import.";
  }
  return "something in this notebook cannot be stored. Press Suspend again; " +
    "if that does not help, restart the kernel, which clears all variables.";
}
