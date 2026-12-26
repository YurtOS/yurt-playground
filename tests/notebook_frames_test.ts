import { assertEquals } from "@std/assert";
import { splitGuestLine, takeLines } from "../src/notebook_frames.ts";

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

Deno.test("a mark in a command's output does not hide the frame after it", () => {
  assertEquals(splitGuestLine(`a\x1eb\x1e${json}`, true), {
    text: "a\x1eb",
    frame,
    marked: true,
  });
});

Deno.test("lines come out whole however the bytes are split", () => {
  const text = "h\u00e9llo \u{1f600}\n\nx\u20ac\nrest \u20ac";
  const bytes = new TextEncoder().encode(text);
  for (let size = 1; size <= bytes.length; size++) {
    const partial: Uint8Array[] = [];
    const lines: string[] = [];
    for (let at = 0; at < bytes.length; at += size) {
      lines.push(...takeLines(partial, bytes.subarray(at, at + size)));
    }
    assertEquals(lines, ["h\u00e9llo \u{1f600}", "", "x\u20ac"]);
    assertEquals(takeLines(partial, new Uint8Array([10])), ["rest \u20ac"]);
    assertEquals(partial, []);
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
