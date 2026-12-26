/** What begins a frame of public/demo/cell_server.py on the pty it shares with
 * the commands a cell starts (its FRAME). */
const FRAME = "\x1e";

/** One line from the suspend/resume notebook's pty (without its newline): the
 * text a command wrote there, and the cell server's frame after it. A command
 * may leave its last line unended, so a frame can follow text. A line without
 * the mark is a frame too when it parses as one: a notebook suspended before
 * the mark runs the older cell server. */
export function splitGuestLine(
  line: string,
): { text: string; frame?: { t: string } } {
  const at = line.lastIndexOf(FRAME);
  const frame = parseFrame(at === -1 ? line : line.slice(at + 1));
  if (frame === undefined) return { text: line + "\n" };
  return { text: at === -1 ? "" : line.slice(0, at), frame };
}

function parseFrame(json: string): { t: string } | undefined {
  try {
    const frame = JSON.parse(json);
    return typeof frame?.t === "string" ? frame : undefined;
  } catch {
    return undefined;
  }
}
