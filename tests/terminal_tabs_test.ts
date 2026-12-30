import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  afterClosing,
  freeNumber,
  newTerminalRefusal,
  tabForKey,
} from "../src/terminal_tabs.ts";

Deno.test("a new tab takes the lowest free number", () => {
  assertEquals(freeNumber([1]), 2);
  assertEquals(freeNumber([1, 3]), 2);
  assertEquals(freeNumber([1, 2, 3]), 4);
});

Deno.test("closing the shown tab shows the one before it", () => {
  assertEquals(afterClosing(2), 1);
  assertEquals(afterClosing(1), 0);
});

Deno.test("the arrows go around, Home and End to the ends", () => {
  assertEquals(tabForKey("ArrowRight", 2, 3), 0);
  assertEquals(tabForKey("ArrowLeft", 0, 3), 2);
  assertEquals(tabForKey("Home", 2, 3), 0);
  assertEquals(tabForKey("End", 0, 3), 2);
  assertEquals(tabForKey("a", 0, 3), undefined);
});

Deno.test("+ says why it is off", () => {
  assertEquals(newTerminalRefusal({ ready: true, open: 2, max: 3 }), undefined);
  assertStringIncludes(
    newTerminalRefusal({ ready: true, open: 3, max: 3 })!,
    "3 terminals is the most here",
  );
  assertStringIncludes(
    newTerminalRefusal({ ready: false, open: 1, max: 3 })!,
    "Wait",
  );
});
