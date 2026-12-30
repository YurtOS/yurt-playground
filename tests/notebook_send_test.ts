import { assertEquals, assertRejects } from "@std/assert";
import { FrameSender } from "../src/notebook_send.ts";

/** A terminal that takes `room` bytes until it is given more. */
function terminal(room: number) {
  const pty = {
    room,
    got: "",
    ptyMasterWriteResult(_pty: number, bytes: Uint8Array) {
      const taken = bytes.subarray(0, pty.room);
      if (taken.length === 0) return { rc: -11n, hungUp: false };
      pty.room -= taken.length;
      pty.got += new TextDecoder().decode(taken);
      return { rc: BigInt(taken.length), hungUp: false };
    },
  };
  return pty;
}
const here = () => false;

Deno.test("a seal waits for a cell that starts to be sent while it waits", async () => {
  const pty = terminal(20);
  const sender = new FrameSender();
  let second: Promise<void> | undefined;
  sender.send(pty as never, 0, { code: "a".repeat(100) }, here)!.then(() => {
    pty.room = 10;
    second = sender.send(pty as never, 0, { code: "b".repeat(100) }, here);
  });
  assertEquals(sender.busy, true);
  setTimeout(() => pty.room = 1000, 5);
  setTimeout(() => pty.room = 1000, 40);
  while (sender.busy) await sender.idle(5000);
  assertEquals(pty.got.split("\n").map((line) => line.length), [111, 111, 0]);
  assertEquals(sender.longSends, 2);
  await second;
});

Deno.test("a seal does not wait for ever for a Python that does not read", async () => {
  const pty = terminal(20);
  const sender = new FrameSender();
  let gone = false;
  const rest = sender.send(
    pty as never,
    0,
    { code: "a".repeat(100) },
    () => gone,
  );
  await assertRejects(() => sender.idle(20), Error, "timed out");
  assertEquals(sender.busy, true);
  gone = true;
  await rest;
  assertEquals(sender.busy, false);
  assertEquals(sender.send(pty as never, 0, {}, here) === undefined, false);
  pty.room = 100;
  await sender.idle(1000);
  assertEquals(sender.send(pty as never, 0, {}, here), undefined);
});
