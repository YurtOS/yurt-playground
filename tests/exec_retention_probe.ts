/**
 * Run by boot_test.ts as a child, with `--v8-flags=--expose-gc`: whether a
 * finished `window.yurt.exec` still holds its process's guest memory
 * (yurtos-kernel#5417).
 *
 * Every guest process has a shared `WebAssembly.Memory` that reserves its
 * whole maximum up front, and a browser holds only so many: Chromium and
 * WebKit refused the next one after about 110 execs, and every fork after
 * that (the terminal's included) failed with ENOMEM. A memory is freed once
 * no JavaScript reaches it, so the count of reachable guest memories is
 * what this measures: each one this isolate creates is registered with a
 * FinalizationRegistry, and a forced collection settles which are still
 * held. Prints one JSON line.
 */
import { ExecutionRegistry } from "../src/executions.ts";
import { bootAshSession } from "./ash_harness.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --v8-flags=--expose-gc");

let created = 0;
let collected = 0;
const registry = new FinalizationRegistry(() => collected++);
const EngineMemory = WebAssembly.Memory;
const CountedMemory = function (descriptor: WebAssembly.MemoryDescriptor) {
  const memory = new EngineMemory(descriptor);
  if (descriptor.shared) {
    created++;
    registry.register(memory, undefined);
  }
  return memory;
} as unknown as typeof WebAssembly.Memory;
CountedMemory.prototype = EngineMemory.prototype;
WebAssembly.Memory = CountedMemory;

/** Guest memories something still reaches, after a full collection. */
async function reachable(): Promise<number> {
  // FinalizationRegistry callbacks run in a later task than the collection.
  for (let i = 0; i < 3; i++) {
    gc!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return created - collected;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** {@link reachable} once `settled` accepts it, or the last reading after
 * `ms`. */
async function reachableWithin(
  ms: number,
  settled: (count: number) => boolean,
): Promise<number> {
  const deadline = Date.now() + ms;
  let count = await reachable();
  while (!settled(count) && Date.now() < deadline) {
    await sleep(250);
    count = await reachable();
  }
  return count;
}

const session = await bootAshSession({ requireArtifacts: true });
if (session === undefined) throw new Error("no artifacts");
const execs = new ExecutionRegistry(session.process, session.signal);
const exec = async (cmd: string) =>
  await execs.wait(await execs.spawn(cmd, {}));
const ok = (result: Awaited<ReturnType<typeof exec>>, label: string) => {
  if (!("code" in result) || result.code !== 0) {
    throw new Error(`${label}: ${JSON.stringify(result)}`);
  }
  return result.stdout;
};

try {
  ok(await exec("true"), "warm-up");
  // The warm-up's sweep starts 5 s after it and lives briefly. A passing
  // process can only raise a reading, so the baseline is the least one
  // over a window that ends well after that sweep.
  await sleep(6_000);
  let baseline = Infinity;
  for (const end = Date.now() + 3_000; Date.now() < end;) {
    baseline = Math.min(baseline, await reachable());
    await sleep(250);
  }

  // One exec, read: nothing holds its process now, though its files'
  // sweep has not run yet. The wait stays well under the sweep's 5 s, or a
  // process the sweep's timer held would be let go in it.
  ok(await exec("echo $$"), "exec");
  const afterOne = await reachableWithin(2_000, (count) => count <= baseline);

  // Far past the ~110 a browser fits, then the sweeps' own processes out.
  const count = Number(Deno.args[0] ?? 150);
  for (let i = 0; i < count; i++) ok(await exec("echo $$"), `exec ${i + 1}`);
  const fork = ok(await exec("sh -c 'echo forked'"), "fork");
  // The last sweeps run 5 s after their execs.
  const afterMany = await reachableWithin(
    30_000,
    (count) => count <= baseline,
  );
  console.log(JSON.stringify({ baseline, afterOne, afterMany, count, fork }));
} finally {
  session.dispose();
}
Deno.exit(0);
