/** What begins a frame of public/demo/cell_server.py on the pty it shares with
 * the commands a cell starts (its FRAME). */
const FRAME = "\x1e";

/** The lines that `bytes` end, from the pty. What is left of the last one stays
 * in `partial`, as bytes: a read, or a seal, can split a character. */
export function takeLines(partial: Uint8Array[], bytes: Uint8Array): string[] {
  const lines: string[] = [];
  let start = 0;
  let newline = bytes.indexOf(10);
  while (newline !== -1) {
    partial.push(bytes.slice(start, newline));
    const text = new TextDecoder();
    lines.push(
      partial.splice(0).map((part) => text.decode(part, { stream: true }))
        .join("") + text.decode(),
    );
    start = newline + 1;
    newline = bytes.indexOf(10, start);
  }
  if (start < bytes.length) partial.push(bytes.slice(start));
  return lines;
}

/** One line from the suspend/resume notebook's pty (without its newline): the
 * text a command wrote there, and the cell server's frame after it. A command
 * may leave its last line unended, so a frame can follow text.
 *
 * `marks`: this cell server has sent a marked frame, as the first thing it
 * does. One that has not is the older one a notebook suspended before the mark
 * still runs: there, a line that parses as a frame is one. */
export function splitGuestLine(
  line: string,
  marks: boolean,
): { text: string; frame?: { t: string }; marked: boolean } {
  const at = line.lastIndexOf(FRAME);
  const frame = at === -1 && marks ? undefined : parseFrame(line.slice(at + 1));
  if (frame === undefined) return { text: line + "\n", marked: false };
  return at === -1
    ? { text: "", frame, marked: false }
    : { text: line.slice(0, at), frame, marked: true };
}

function parseFrame(json: string): { t: string } | undefined {
  try {
    const frame = JSON.parse(json);
    return typeof frame?.t === "string" ? frame : undefined;
  } catch {
    return undefined;
  }
}
