/** The size of a kernel host's seal image, for the pages that show it. */
import type { SandboxSealImage } from "@yurt/kernel-host-interface-js";

/** The bytes of memory `image` holds: the kernel's, each process's and
 * each shared-memory backing's. */
export function sealBytes(
  image: Pick<SandboxSealImage, "kernelMemory" | "sharedBackings"> & {
    processes: readonly { memory: Uint8Array }[];
  },
): number {
  return [
    image.kernelMemory,
    ...image.processes.map((process) => process.memory),
    ...image.sharedBackings.map((backing) => backing.bytes),
  ].reduce((sum, bytes) => sum + bytes.byteLength, 0);
}
