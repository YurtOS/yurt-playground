/** What the running cell has produced so far, which rides in the seal: a
 * notebook reopened while its cell runs shows it before the cell goes on. */
export type OutputChunk =
  | { kind: "stream"; name: "stdout" | "stderr"; text: string }
  /** From an earlier build's record. */
  | { kind: "result"; text: string }
  /** Any other iopub message; `size` is its content's. */
  | {
    kind: "rich";
    type: string;
    content: Record<string, unknown>;
    size: number;
  }
  | { kind: "error"; ename: string; evalue: string; traceback: string[] };

export type OutputTail = {
  /** In order; the oldest go first. */
  chunks: OutputChunk[];
  /** Of `chunks`, in characters, CHUNK_COST for each one included. */
  size: number;
  /** What went: characters of text, and results or pictures. */
  droppedText: number;
  droppedOutputs: number;
};

/** In characters: at most 8 MiB in memory, and again in each stored seal, which
 *  is over 100 MB without it. */
export const OUTPUT_TAIL_LIMIT = 4 * 1024 * 1024;
/** Text is dropped in pieces of up to this much. */
const PIECE = 64 * 1024;
/** What an entry takes besides its text, so that tiny ones are bounded too. */
const CHUNK_COST = 200;

export function emptyTail(): OutputTail {
  return { chunks: [], size: 0, droppedText: 0, droppedOutputs: 0 };
}

function chunkSize(chunk: OutputChunk): number {
  switch (chunk.kind) {
    case "rich":
      return CHUNK_COST + chunk.size;
    case "error":
      return CHUNK_COST + chunk.ename.length + chunk.evalue.length +
        chunk.traceback.reduce((sum, line) => sum + line.length, 0);
    default:
      return CHUNK_COST + chunk.text.length;
  }
}

const count = (n: number) => n.toLocaleString("en-US");

export function rememberOutput(tail: OutputTail, chunk: OutputChunk): void {
  if (chunk.kind === "stream") {
    rememberText(tail, chunk.name, chunk.text);
  } else if (chunkSize(chunk) > OUTPUT_TAIL_LIMIT) {
    // Kept, it would push out everything else.
    rememberText(
      tail,
      "stdout",
      `[An output of ${
        count(chunkSize(chunk) - CHUNK_COST)
      } characters is not shown: it is too big to keep for a reopened ` +
        "notebook.]\n",
    );
  } else if (!updateDisplay(tail, chunk)) {
    tail.chunks.push(chunk);
    tail.size += chunkSize(chunk);
  }
  while (tail.size > OUTPUT_TAIL_LIMIT) drop(tail);
}

function rememberText(
  tail: OutputTail,
  name: "stdout" | "stderr",
  text: string,
): void {
  const last = tail.chunks.at(-1);
  if (
    last?.kind === "stream" && last.name === name &&
    last.text.length + text.length <= PIECE
  ) {
    last.text += text;
    tail.size += text.length;
    return;
  }
  for (let at = 0; at < text.length; at += PIECE) {
    const piece = text.slice(at, at + PIECE);
    tail.chunks.push({
      kind: "stream",
      name,
      // A copy: a slice keeps the whole text it is from in memory.
      text: text.length > PIECE ? structuredClone(piece) : piece,
    });
    tail.size += CHUNK_COST + piece.length;
  }
}

/** An update of a display that is kept takes its place, so that a progress bar
 *  does not push out the display it updates. */
function updateDisplay(tail: OutputTail, chunk: OutputChunk): boolean {
  const id = displayId(chunk);
  if (
    id === undefined || chunk.kind !== "rich" ||
    chunk.type !== "update_display_data"
  ) {
    return false;
  }
  let found = false;
  for (const [i, shown] of tail.chunks.entries()) {
    if (shown.kind !== "rich" || displayId(shown) !== id) continue;
    tail.chunks[i] = { ...chunk, type: shown.type };
    tail.size += chunk.size - shown.size;
    found = true;
  }
  return found;
}

function displayId(chunk: OutputChunk): unknown {
  if (chunk.kind !== "rich") return undefined;
  return (chunk.content.transient as { display_id?: unknown } | undefined)
    ?.display_id;
}

function drop(tail: OutputTail): void {
  const chunk = tail.chunks.shift()!;
  tail.size -= chunkSize(chunk);
  if (chunk.kind === "stream") {
    tail.droppedText += chunk.text.length;
  } else if (chunk.kind === "rich" && chunk.type === "clear_output") {
    // The cell itself had cleared what went before it.
    tail.droppedText = 0;
    tail.droppedOutputs = 0;
  } else {
    tail.droppedOutputs++;
  }
}

/** The chunks a reopened notebook shows, after a line that says what is
 *  missing before them. */
export function tailToShow(tail: OutputTail): OutputChunk[] {
  const missing = [
    ...(tail.droppedText > 0 ? [`${count(tail.droppedText)} characters`] : []),
    ...(tail.droppedOutputs > 0
      ? [`${count(tail.droppedOutputs)} results or pictures`]
      : []),
  ];
  if (missing.length === 0) return tail.chunks;
  return [{
    kind: "stream",
    name: "stdout",
    text: `[The oldest ${missing.join(" and ")} of this cell's output are ` +
      "not shown: a notebook reopened while its cell runs has only the " +
      "newest output.]\n",
  }, ...tail.chunks];
}

/** The tail from a stored record. An earlier build stored the chunks alone,
 *  and text before that, which is not trusted: a wrong shape here throws inside
 *  the pty pump and silences the cell for good. */
export function savedTail(saved: unknown): OutputTail {
  const from = (Array.isArray(saved) ? { chunks: saved } : saved ?? {}) as
    & Partial<OutputTail>
    & { chunks?: unknown };
  const tail = emptyTail();
  if (!Array.isArray(from.chunks)) return tail;
  tail.droppedText = from.droppedText ?? 0;
  tail.droppedOutputs = from.droppedOutputs ?? 0;
  for (const chunk of from.chunks) {
    if (chunk !== null && typeof chunk === "object" && "kind" in chunk) {
      rememberOutput(tail, chunk as OutputChunk);
    }
  }
  return tail;
}
