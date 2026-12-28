/**
 * Whose cell the guest is running. Every suspend/resume notebook on a page
 * shares one sandbox, and a cell's text does not say which of them it is in.
 */
import type { JupyterMessage } from "./jupyter_protocol.ts";

/** The path of the notebook that sent `message`, which the kernel plugin
 * (jupyterlite/yurt-kernel) puts in its metadata. */
export function notebookOf(message: JupyterMessage): string | undefined {
  const path = message.metadata.yurt_notebook;
  return typeof path === "string" ? path : undefined;
}

/** The nbformat id of the cell that sent `message`: the frontend's own
 * metadata. */
export function cellIdOf(message: JupyterMessage): string | undefined {
  const id = message.metadata.cellId;
  return typeof id === "string" ? id : undefined;
}

/** Whether `message` is from the notebook at `path`, or may be: a console's
 * request names none, and neither does a cell stored by an older page. */
export function maybeFrom(
  message: JupyterMessage,
  path: string | undefined,
): boolean {
  const from = notebookOf(message);
  return from === undefined || path === undefined || from === path;
}

/** Whether `message` asks for that very cell. */
export function claims(
  message: JupyterMessage,
  cell: { code: string; notebook?: string },
): boolean {
  return String(message.content.code ?? "") === cell.code &&
    maybeFrom(message, cell.notebook);
}

/** Keep `cell` with its notebook when the page renames `from` to `to`. */
export function renameIn(
  cell: { notebook?: string } | undefined,
  from: string,
  to: string,
): void {
  if (cell?.notebook === from) cell.notebook = to;
}
