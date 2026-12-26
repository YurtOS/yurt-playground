import { assertEquals } from "@std/assert";
import { splitGuestLine } from "../src/notebook_frames.ts";

const frame = { t: "done", count: 1 };
const json = JSON.stringify(frame);

Deno.test("a command's output beside a frame is split from it", () => {
  for (const marks of [true, false]) {
    assertEquals(splitGuestLine(`\x1e${json}`, marks), {
      text: "",
      frame,
      marked: true,
    });
    // `printf x`: its last line is not ended.
    assertEquals(splitGuestLine(`x\x1e${json}`, marks), {
      text: "x",
      frame,
      marked: true,
    });
    for (const text of ["Linux", "", '{"a": 1}', "null"]) {
      assertEquals(splitGuestLine(text, marks), {
        text: `${text}\n`,
        marked: false,
      });
    }
  }
});

Deno.test("a frame without the mark is one only from a cell server that sends none", () => {
  assertEquals(splitGuestLine(json, false), {
    text: "",
    frame,
    marked: false,
  });
  // Printed by a command: it does not end the cell.
  assertEquals(splitGuestLine(json, true), {
    text: `${json}\n`,
    marked: false,
  });
});
