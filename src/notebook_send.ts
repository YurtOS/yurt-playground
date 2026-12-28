import type { KernelHostInterface } from "@yurt/kernel-host-interface-js";

const EAGAIN = 11;
const CHUNK = 16 * 1024;

/** Write one request line to the cell server's terminal. The kernel holds
 * 64 KiB of terminal input, so the rest of a larger cell waits until Python
 * has read some of it. A small one is written before this returns. Ends early
 * when the guest is `gone`: nothing reads the rest. */
export async function sendFrame(
  host: Pick<KernelHostInterface, "ptyMasterWriteResult">,
  pty: number,
  frame: Record<string, unknown>,
  gone: () => boolean,
): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(frame) + "\n");
  let at = 0;
  while (at < bytes.length) {
    const { rc, hungUp } = host.ptyMasterWriteResult(
      pty,
      bytes.subarray(at, at + CHUNK),
    );
    if (rc > 0n) {
      at += Number(rc);
      continue;
    }
    if (rc !== -BigInt(EAGAIN) || hungUp) {
      throw new Error(`writing to Python's terminal failed: rc=${rc}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (gone()) return;
  }
}
