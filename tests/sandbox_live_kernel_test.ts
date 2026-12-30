import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "node:path";
import { loadPins } from "../src/pins.ts";
import { decodeLoadedSnapshot, savedBuiltFrom } from "../src/sandbox_file.ts";
import {
  encodeSandboxSnapshot,
  snapshotIdentity,
} from "../src/sandbox_snapshot.ts";
import { signBytes } from "../src/save_key.ts";
import {
  type AshSession,
  bootAshSession,
  memoryTerm,
  repoRoot,
  typeCommand,
  waitFor,
} from "./ash_harness.ts";

/** As the page has it: a socket the page listens on in the machine. */
const PKG_RELAY = {};

const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);

/** Save `session` as the page does, and continue the file elsewhere. */
async function continued(session: AshSession): Promise<AshSession> {
  const began = performance.now();
  const sealed = await session.save();
  const encoding = performance.now();
  const pins = await loadPins(join(repoRoot, "artifacts/pins.json"));
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  ) as CryptoKey;
  // The kernel under test may not be the pinned one (YURT_KERNEL_ROOT).
  const kernelSha256 = Array.from(
    sealed.kernelBuildDigest,
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const file = await encodeSandboxSnapshot(
    sealed,
    { ...savedBuiltFrom(pins), kernelSha256 },
    undefined,
    (bytes) => signBytes(key, bytes),
  );
  const decoding = performance.now();
  const loaded = await decodeLoadedSnapshot(
    file.stream(),
    { ...snapshotIdentity(pins), kernelSha256 },
    false,
    [key],
  );
  console.log(
    `${sealed.processes.length} processes, kernel ${
      mib(sealed.kernelMemory.byteLength)
    } MiB, file ${mib(file.size)} MiB: sealed in ${
      Math.round(encoding - began)
    } ms, encoded in ${Math.round(decoding - encoding)} ms, decoded in ${
      Math.round(performance.now() - decoding)
    } ms`,
  );
  return (await bootAshSession({ loaded, pkgRelay: PKG_RELAY }))!;
}

const saves = (name: string, fn: (session: AshSession) => Promise<void>) =>
  Deno.test({
    name,
    // As the other tests that boot a host.
    sanitizeOps: false,
    sanitizeResources: false,
    async fn() {
      const session = await bootAshSession({ pkgRelay: PKG_RELAY });
      if (session === undefined) return;
      try {
        await fn(session);
      } finally {
        session.dispose();
      }
    },
  });

saves(
  "a save stops nothing, and Continue goes on with every terminal",
  async (session) => {
    const { term } = session;
    await typeCommand(term, "KEPT=still-$((40 + 2))");
    await typeCommand(term, "sleep 1000 & true");
    const second = memoryTerm();
    await session.terminals.open(7, second, () => {});
    await waitFor(() => second.output().includes("$ "), "the second prompt");
    second.type("OTHER=second; vi /tmp/x\n");
    await waitFor(() => second.output().includes("/tmp/x"), "vi");
    session.terminals.show(7);

    const again = await continued(session);
    try {
      // The saved machine runs on.
      assert(/still-42/.test(await typeCommand(term, "echo $KEPT")));
      // The continued one shows what it showed, before anything is typed.
      assert(again.term.output().includes("KEPT=still-$((40 + 2))"));
      assertEquals(again.terminals.list().active, 7);
      const answer = await typeCommand(again.term, "echo [$KEPT]; jobs");
      assert(/\[still-42\]/.test(answer), answer);
      assert(/Running +sleep 1000/.test(answer), answer);
      // vi is still in front in the other terminal; its shell is behind it.
      const other = again.restoredTerms.get(7)!;
      // Apart: vi takes an escape with a key right behind it for one key.
      other.type("\x1b");
      await new Promise((resolve) => setTimeout(resolve, 500));
      other.type(":q!\n");
      await waitFor(() => /\$ $/.test(other.output()), "the shell behind vi");
      assert(/<second>/.test(await typeCommand(other, 'echo "<$OTHER>"')));
      // A new command, and a second save of the continued machine.
      const exec = await again.process("echo ran", { maxOutputBytes: 99 });
      await exec.exited;
      assertEquals(new TextDecoder().decode(exec.takeStdout()), "ran\n");
      assertEquals((await again.save()).terminals?.open.length, 2);
      // It ends as any other terminal.
      other.type("exit\n");
      await waitFor(() => again.terminals.list().open.length === 1, "its end");
    } finally {
      again.dispose();
    }
  },
);

saves(
  "a saved python3 prompt comes back with its variable",
  async (session) => {
    const { term } = session;
    term.type("python3\n");
    await waitFor(
      () => term.output().includes(">>> "),
      "python's prompt",
      60_000,
    );
    term.type("kept = 6 * 7; print('set', kept)\n");
    await waitFor(() => /set 42/.test(term.output()), "the variable", 20_000);
    const again = await continued(session);
    try {
      again.term.type("print('back', kept + 1)\n");
      await waitFor(
        () => /back 43/.test(again.term.output()),
        "python's answer",
        20_000,
      );
    } finally {
      again.dispose();
    }
  },
);

saves(
  "what a program prints around a save comes once, in order",
  async (session) => {
    const { term } = session;
    term.type("i=0; while :; do i=$((i+1)); echo N$i; sleep 0.01; done\n");
    await waitFor(() => /N50\r/.test(term.output()), "the loop");
    const again = await continued(session);
    try {
      const shown = again.term.output;
      await waitFor(
        () => (shown().match(/N\d+\r/g) ?? []).length > 150,
        "more",
      );
      const numbers = [...shown().matchAll(/N(\d+)\r/g)].map((m) => +m[1]);
      // The first may be cut at the start of the saved screen.
      numbers.slice(2).forEach((n, i) => assertEquals(n, numbers[i + 1] + 1));
    } finally {
      again.dispose();
    }
  },
);

saves("a machine whose first shell has ended is saved", async (session) => {
  const second = memoryTerm();
  await session.terminals.open(2, second, () => {});
  await waitFor(() => /\$ $/.test(second.output()), "the second prompt");
  session.term.type("exit\n");
  await waitFor(() => session.terminals.list().open.length === 1, "its end");
  const both = await continued(session);
  try {
    assertEquals(both.terminals.list().open.map(({ id }) => id).sort(), [1, 2]);
    second.type("exit\n");
    await waitFor(() => session.terminals.list().open.length === 0, "no shell");
    // Nothing runs in it: its page sockets are still the saved machine's.
    const none = await continued(session);
    assert(/again-7/.test(await typeCommand(none.term, "echo again-$((3+4))")));
    none.dispose();
  } finally {
    both.dispose();
  }
});

saves(
  "a program that only computes is refused, and goes on",
  async (session) => {
    const { term } = session;
    const second = memoryTerm();
    await session.terminals.open(2, second, () => {});
    term.type("python3 -c 'while True: pass'\n");
    while (!/python3 -c/.test(await typeCommand(second, "ps")));
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await assertRejects(() => session.save(), Error, "busy computing");
    assert(/on-7/.test(await typeCommand(second, "echo on-$((3+4))")));
  },
);

saves("a machine being sealed for good is not saved", async (session) => {
  const sealed = session.seal();
  await assertRejects(() => session.save(), Error, "being sealed");
  await sealed;
});
