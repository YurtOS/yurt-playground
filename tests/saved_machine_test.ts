import { assertEquals, assertRejects } from "@std/assert";
import {
  answered,
  keepMachine,
  machineToOffer,
  sameBuild,
  type SavedMachine,
} from "../src/saved_machine.ts";

const build = {
  kernelSha256: "k",
  kernelRev: "r",
  sealVersion: 10,
  bootSetup: 2,
  imageSha256: "i",
  pythonSealSha256: null,
};

Deno.test("a saved machine is offered only to the build that saved it", () => {
  assertEquals(sameBuild({ ...build }, build), true);
  for (const part of Object.keys(build)) {
    assertEquals(sameBuild({ ...build, [part]: "other" }, build), false, part);
  }
  // A record without one, whatever wrote it.
  assertEquals(sameBuild(undefined as unknown as typeof build, build), false);
});

Deno.test("storage that fails or hangs offers nothing, and Start goes on", async () => {
  const machine: SavedMachine = { file: new Blob(["x"]), savedAt: 1, build };
  assertEquals(
    await machineToOffer(5, () => Promise.resolve(machine)),
    machine,
  );
  assertEquals(
    await machineToOffer(5, () => Promise.reject(new Error("refused"))),
    undefined,
  );
  assertEquals(await machineToOffer(5, () => new Promise(() => {})), undefined);
});

Deno.test("storage that never answers does not hold Save for good", async () => {
  await assertRejects(
    () => answered(new Promise(() => {}), 5),
    Error,
    "answer",
  );
  assertEquals(await answered(Promise.resolve(1), 5), 1);
});

Deno.test("a store that comes too late does not replace the machine kept", async () => {
  let open: (() => void) | undefined;
  let stored = false;
  // IndexedDB that opens only when told to.
  const factory = {
    open: () => {
      const req = {
        result: {
          transaction: () => {
            stored = true;
            throw new Error("not reached");
          },
          close: () => {},
        },
        onsuccess: undefined as (() => void) | undefined,
      };
      open = () => req.onsuccess?.();
      return req;
    },
  } as unknown as IDBFactory;
  await assertRejects(
    () =>
      keepMachine(
        { file: new Blob(["x"]), savedAt: 1, build: {} as never },
        factory,
        5,
      ),
    Error,
    "did not answer",
  );
  open!();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assertEquals(stored, false);
});
