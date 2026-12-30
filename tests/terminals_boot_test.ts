/** Several terminals on one real machine (src/boot.ts). */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  bootAshSession,
  memoryTerm,
  typeCommand,
  waitFor,
} from "./ash_harness.ts";

Deno.test({
  name: "a second terminal is another shell in the same machine",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const session = await bootAshSession();
    if (session === undefined) return;
    const { term: first, terminals } = session;
    try {
      const open = async (id: number) => {
        const term = memoryTerm();
        let closed = 0;
        await terminals.open(id, term, () => closed++);
        await waitFor(() => /\$ $/.test(term.output()), `prompt ${id}`);
        return { term, closed: () => closed };
      };
      const ids = () => terminals.list().open.map(({ id }) => id);
      const second = await open(2);
      // Shown before its shell has started, as the page does.
      const opening = open(3);
      terminals.show(3);
      const third = await opening;
      assertEquals(terminals.list().active, 3);
      assertEquals(ids(), [1, 2, 3]);
      const { open: rows } = terminals.list();
      assertEquals(new Set(rows.map(({ pid }) => pid)).size, 3);
      assertEquals(new Set(rows.map(({ pty }) => pty)).size, 3);

      // One's program is seen from another, and typing goes to one only.
      second.term.type("sleep 4321\n");
      let seen = "";
      const look = async () => seen = await typeCommand(first, "ps");
      while (!(await look()).includes("sleep 4321"));
      assert(!third.term.output().includes("4321"));

      // Closing hangs up: the shell and what ran in it end.
      terminals.close(2);
      assertEquals(second.closed(), 1);
      const { pid } = rows[1];
      const deadline = Date.now() + 10_000;
      while ((await look()).includes("sleep 4321")) {
        assert(Date.now() < deadline, `still there: ${seen}`);
      }
      assert(!new RegExp(`^ *${pid} `, "m").test(seen), seen);

      // `exit` closes its own terminal; the shown one is then the first.
      third.term.type("exit\n");
      await waitFor(() => third.closed() === 1, "the third to close");
      assertEquals(terminals.list().active, 1);
      assertEquals(ids(), [1]);
      terminals.close(1);
      assertEquals(ids(), [1]);

      // A seal ends them all.
      const fourth = await open(4);
      await session.seal();
      assertEquals(fourth.closed(), 1);
      assertEquals(ids(), []);
      await assertRejects(() => terminals.open(5, memoryTerm(), () => {}));
    } finally {
      session.dispose();
    }
  },
});
