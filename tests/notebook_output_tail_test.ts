import { assert, assertEquals, assertMatch } from "@std/assert";
import {
  emptyTail,
  OUTPUT_TAIL_LIMIT,
  type OutputChunk,
  type OutputTail,
  rememberOutput,
  savedTail,
  tailToShow,
} from "../src/notebook_output_tail.ts";

const print = (tail: OutputTail, text: string) =>
  rememberOutput(tail, { kind: "stream", name: "stdout", text });

const rich = (
  type: string,
  content: Record<string, unknown>,
): OutputChunk => ({
  kind: "rich",
  type,
  content,
  size: JSON.stringify(content).length,
});

/** What a reopened notebook shows, from the record a seal stored. */
const shown = (tail: OutputTail) =>
  tailToShow(savedTail(structuredClone(tail)));

const text = (chunks: OutputChunk[]) =>
  chunks.map((chunk) => chunk.kind === "stream" ? chunk.text : "").join("");

/** Its first line, and how many characters that says are missing. */
function note(all: string): { missing: number; rest: string } {
  const end = all.indexOf("\n") + 1;
  const said = all.slice(0, end).match(/oldest ([\d,]+) characters/);
  assert(said !== null, `no line says what is missing: ${all.slice(0, 200)}`);
  return {
    missing: Number(said[1].replaceAll(",", "")),
    rest: all.slice(end),
  };
}

Deno.test("a reopened notebook shows all of 2 MB of output", () => {
  const tail = emptyTail();
  let all = "";
  for (let i = 0; all.length < 2e6; i++) {
    const line = `line ${i} ${"x".repeat(90)}\n`;
    print(tail, line);
    all += line;
  }
  assertEquals(text(shown(tail)) === all, true);
});

Deno.test("past the bound the newest output is shown, after what is missing", () => {
  for (const step of [100, 30_000, 50e6]) {
    const tail = emptyTail();
    let all = "";
    while (all.length < 20e6) {
      const more = `${all.length} `.padEnd(step - 1, "x") + "\n";
      print(tail, more);
      all += more;
    }
    const { missing, rest } = note(text(shown(tail)));
    assertEquals(missing + rest.length, all.length);
    assertEquals(all.endsWith(rest), true);
    assert(rest.length > OUTPUT_TAIL_LIMIT * 0.9, `${rest.length} kept`);
    assert(rest.length <= OUTPUT_TAIL_LIMIT, `${rest.length} kept`);
  }
});

Deno.test("many tiny outputs do not get past the bound", () => {
  const tail = emptyTail();
  for (let i = 0; i < 200_000; i++) {
    rememberOutput(tail, {
      kind: "stream",
      name: i % 2 === 0 ? "stdout" : "stderr",
      text: "x",
    });
  }
  assert(tail.chunks.length < 50_000, `${tail.chunks.length} kept`);
  const { missing, rest } = note(text(shown(tail)));
  assertEquals(missing + rest.length, 200_000);
});

Deno.test("an output too big to keep costs no other output", () => {
  const tail = emptyTail();
  print(tail, "before\n");
  rememberOutput(
    tail,
    rich("display_data", {
      data: { "image/png": "x".repeat(OUTPUT_TAIL_LIMIT) },
    }),
  );
  print(tail, "after\n");
  assertMatch(
    text(shown(tail)),
    /^before\n\[An output of [\d,]+ characters is not shown.*\]\nafter\n$/,
  );
});

Deno.test("dropped pictures are counted", () => {
  const tail = emptyTail();
  const picture = "x".repeat(OUTPUT_TAIL_LIMIT / 4);
  for (let i = 0; i < 10; i++) {
    rememberOutput(
      tail,
      rich("display_data", { data: { "image/png": picture } }),
    );
  }
  const [first, ...rest] = shown(tail);
  assertEquals(rest.length, 3);
  assertMatch(text([first]), /oldest 7 results or pictures/);
});

Deno.test("output the cell itself cleared is not called missing", () => {
  const tail = emptyTail();
  print(tail, "x".repeat(OUTPUT_TAIL_LIMIT * 2));
  rememberOutput(tail, rich("clear_output", { wait: true }));
  const after = "y".repeat(OUTPUT_TAIL_LIMIT * 2);
  print(tail, after);
  const { missing, rest } = note(text(shown(tail)));
  assertEquals(missing + rest.length, after.length);
});

Deno.test("an updated display is shown as it is now, however often it changed", () => {
  const tail = emptyTail();
  const bar = (type: string, at: number) =>
    rich(type, {
      data: { "text/plain": `${at}`.padEnd(1000) },
      metadata: {},
      transient: { display_id: "bar" },
    });
  rememberOutput(tail, bar("display_data", 0));
  print(tail, "text\n");
  for (let at = 1; at <= 10_000; at++) {
    rememberOutput(tail, bar("update_display_data", at));
  }
  assertEquals(shown(tail), [
    bar("display_data", 10_000),
    { kind: "stream", name: "stdout", text: "text\n" },
  ]);
});

Deno.test("a record from an earlier build keeps its output", () => {
  const chunks: OutputChunk[] = [
    { kind: "stream", name: "stdout", text: "one\n" },
    { kind: "result", text: "2" },
  ];
  assertEquals(tailToShow(savedTail(chunks)), chunks);
  // Text once, and nothing at all.
  assertEquals(tailToShow(savedTail("one\n")), []);
  assertEquals(tailToShow(savedTail(undefined)), []);
});
