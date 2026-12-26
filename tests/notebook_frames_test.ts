import { assertEquals } from "@std/assert";
import { splitGuestLine } from "../src/notebook_frames.ts";

Deno.test("a command's output beside a frame is split from it", () => {
  const frame = { t: "done", count: 1 };
  const json = JSON.stringify(frame);
  assertEquals(splitGuestLine(`\x1e${json}`), { text: "", frame });
  // `printf x`: its last line is not ended.
  assertEquals(splitGuestLine(`x\x1e${json}`), { text: "x", frame });
  assertEquals(splitGuestLine("Linux"), { text: "Linux\n" });
  assertEquals(splitGuestLine(""), { text: "\n" });
  // JSON a command prints is its output.
  assertEquals(splitGuestLine('{"a": 1}'), { text: '{"a": 1}\n' });
  assertEquals(splitGuestLine("null"), { text: "null\n" });
  // The cell server of a notebook suspended before the mark.
  assertEquals(splitGuestLine(json), { text: "", frame });
});
