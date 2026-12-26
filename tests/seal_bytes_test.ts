import { assertEquals } from "@std/assert";
import { sealBytes } from "../src/seal_bytes.ts";

Deno.test("a seal's size counts the kernel's, the processes' and the shared memory", () => {
  assertEquals(
    sealBytes({
      kernelMemory: new Uint8Array(1000),
      processes: [{ memory: new Uint8Array(200) }],
      sharedBackings: [
        { id: 1n, bytes: new Uint8Array(30) },
        { id: 2n, bytes: new Uint8Array(4) },
      ],
    }),
    1234,
  );
});
