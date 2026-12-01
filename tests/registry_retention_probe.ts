/**
 * Run by executions_test.ts as a child, with `--v8-flags=--expose-gc`: how
 * many finished executions' processes and results the registry still
 * reaches once the results are read (yurtos-kernel#5417). A process holds
 * its guest memory, and a browser fits only about 110 of those; a result
 * holds the exec's output. Prints the count.
 */
import { ExecutionRegistry, type SpawnedProcess } from "../src/executions.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --v8-flags=--expose-gc");

const count = Number(Deno.args[0] ?? 50);
let collected = 0;
const watch = new FinalizationRegistry(() => collected++);
const registry = new ExecutionRegistry(
  () => {
    const process: SpawnedProcess = {
      pid: 1,
      exited: Promise.resolve(0),
      takeStdout: () => new Uint8Array(),
      takeStderr: () => new Uint8Array(),
    };
    watch.register(process, undefined);
    return Promise.resolve(process);
  },
  () => Promise.resolve(),
  { pollMs: 1 },
);
for (let i = 0; i < count; i++) {
  // The result too: each one carries the exec's output.
  watch.register(
    await registry.wait(await registry.spawn("true", {})),
    undefined,
  );
}
for (let i = 0; i < 3; i++) {
  gc();
  await new Promise((resolve) => setTimeout(resolve, 0));
}
// A process and a result per exec.
console.log(2 * count - collected);
