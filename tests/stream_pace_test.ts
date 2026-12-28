import { assertEquals } from "@std/assert";
import type { JupyterMessage } from "../src/jupyter_protocol.ts";
import { paceStreams } from "../src/stream_pace.ts";

function message(
  type: string,
  content: Record<string, unknown>,
  parent = "cell-1",
): JupyterMessage {
  return {
    header: { msg_type: type } as JupyterMessage["header"],
    parent_header: { msg_id: parent },
    metadata: {},
    content,
  };
}
const stream = (text: string, name = "stdout", parent?: string) =>
  message("stream", { name, text }, parent);

/** A page that draws until the test says it is done. */
function page() {
  const got: string[] = [];
  let done = () => {};
  let from = 0;
  const pace = paceStreams(
    ({ header, content }, channel) =>
      got.push(
        header.msg_type === "stream"
          ? `${content.name}: ${content.text}`
          : `${channel} ${header.msg_type}`,
      ),
    () => {
      from = performance.now();
      return new Promise((resolve) => done = resolve);
    },
  );
  /** The page is done, and past the rest that follows. */
  const drawn = async () => {
    done();
    // At most what it rests, and a little.
    const rest = Math.min(50 + 4 * (performance.now() - from), 3_100);
    await new Promise((resolve) => setTimeout(resolve, rest));
  };
  return { got, pace, drawn };
}

Deno.test("text printed while the page draws is delivered as one message", async () => {
  const { got, pace, drawn } = page();
  pace.add(stream("a"), "iopub");
  assertEquals(got, ["stdout: a"]);
  pace.add(stream("b"), "iopub");
  pace.add(stream("c"), "iopub");
  assertEquals(got, ["stdout: a"]);
  await drawn();
  assertEquals(got, ["stdout: a", "stdout: bc"]);
  // Drawn, and nothing waits: the next text is not held back.
  await drawn();
  pace.add(stream("d"), "iopub");
  assertEquals(got.at(-1), "stdout: d");
  await drawn();
});

Deno.test("waiting text keeps its place among the other messages", async () => {
  const { got, pace, drawn } = page();
  pace.add(stream("a"), "iopub");
  pace.add(stream("b"), "iopub");
  pace.add(stream("oops", "stderr"), "iopub");
  pace.add(stream("next", "stderr", "cell-2"), "iopub");
  pace.add(message("error", {}), "iopub");
  pace.add(stream("c"), "iopub");
  pace.add(message("execute_reply", {}), "shell");
  pace.add(stream("d"), "iopub");
  pace.flush();
  pace.flush();
  assertEquals(got, [
    "stdout: a",
    "stdout: b",
    "stderr: oops",
    "stderr: next",
    "iopub error",
    "stdout: c",
    "shell execute_reply",
    "stdout: d",
  ]);
  await drawn();
});

Deno.test("a tab that slept while it drew does not hold text back for as long", async () => {
  const { got, pace, drawn } = page();
  const now = performance.now;
  pace.add(stream("a"), "iopub");
  pace.add(stream("b"), "iopub");
  performance.now = () => now.call(performance) + 60 * 60_000;
  try {
    await drawn();
    assertEquals(got, ["stdout: a", "stdout: b"]);
  } finally {
    performance.now = now;
  }
  await drawn();
});
