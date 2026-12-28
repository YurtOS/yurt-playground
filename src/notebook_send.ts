import type { KernelHostInterface } from "@yurt/kernel-host-interface-js";

const EAGAIN = 11;
const CHUNK = 16 * 1024;

/** Request lines on their way to the cell server's terminal. The kernel holds
 * 64 KiB of terminal input, so the rest of a larger cell waits until Python has
 * read some of it. An image taken before that has half a cell, and the rest is
 * nowhere: a seal waits until nothing is `busy`, and is no good if `longSends`
 * grew while it was taken. */
export class FrameSender {
  #rest: Promise<void> | undefined;
  longSends = 0;

  get busy(): boolean {
    return this.#rest !== undefined;
  }

  /** Write one line. `undefined` if all of it is written, as a small one is;
   * else the wait for the rest, which ends early when the guest is `gone`:
   * nothing reads it. */
  send(
    host: Pick<KernelHostInterface, "ptyMasterWriteResult">,
    pty: number,
    frame: Record<string, unknown>,
    gone: () => boolean,
  ): Promise<void> | undefined {
    const bytes = new TextEncoder().encode(JSON.stringify(frame) + "\n");
    let at = 0;
    const write = (): boolean => {
      while (at < bytes.length) {
        const { rc, hungUp } = host.ptyMasterWriteResult(
          pty,
          bytes.subarray(at, at + CHUNK),
        );
        if (rc === -BigInt(EAGAIN) && !hungUp) return false;
        if (rc <= 0n) {
          throw new Error(`writing to Python's terminal failed: rc=${rc}`);
        }
        at += Number(rc);
      }
      return true;
    };
    if (write()) return undefined;
    this.longSends++;
    const rest = (async () => {
      do {
        await new Promise((resolve) => setTimeout(resolve, 1));
      } while (!gone() && !write());
    })().finally(() => {
      if (this.#rest === rest) this.#rest = undefined;
    });
    return this.#rest = rest;
  }

  /** Wait until nothing is busy, for `deadlineMs` at the most. Ask `busy` again
   * after it: the next cell may be on its way. */
  async idle(deadlineMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("timed out: Python is not reading its cell")),
        deadlineMs,
      );
    });
    try {
      while (this.#rest !== undefined) {
        // How a send fails is its caller's to say.
        await Promise.race([this.#rest.catch(() => {}), late]);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
