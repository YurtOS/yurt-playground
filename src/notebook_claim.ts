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
 * request names none, and neither does a cell stored by an older page.
 * `yurt_claim`: the plugin asked `holds`, and the notebook has a new name. */
export function maybeFrom(
  message: JupyterMessage,
  path: string | undefined,
): boolean {
  const from = notebookOf(message);
  return from === undefined || path === undefined || from === path ||
    message.metadata.yurt_claim === true;
}

/** Whether `message` asks for that very cell. */
export function claims(
  message: JupyterMessage,
  cell: { code: string; notebook?: string },
): boolean {
  return String(message.content.code ?? "") === cell.code &&
    maybeFrom(message, cell.notebook);
}

/** A cell of a notebook file. Before nbformat 4.5 it has no id, and the
 * frontend makes up a new one at every open. */
export type SavedCell = { id?: string; source: string | string[] };

/**
 * Whether the notebook at `path`, which has a cell with the text of `cell`, is
 * the one `cell` runs in. It is unless a file says otherwise, so that a renamed
 * notebook keeps its cell: the notebook `cell` was sent from still has it (this
 * one is a copy, or only has the same text), or this one saved that text under
 * another cell id.
 */
export async function holds(
  cell: { code: string; notebook?: string; cellId?: string },
  path: string,
  savedCells: (path: string) => Promise<SavedCell[]>,
): Promise<boolean> {
  if (cell.notebook === undefined || cell.notebook === path) return true;
  const sameText = async (at: string) =>
    (await savedCells(at)).filter(({ source }) =>
      (typeof source === "string" ? source : source.join("")) === cell.code
    );
  const maybeIt = ({ id }: SavedCell) =>
    id === undefined || cell.cellId === undefined || id === cell.cellId;
  if ((await sameText(cell.notebook)).some(maybeIt)) return false;
  const here = await sameText(path);
  return here.length === 0 || here.some(maybeIt);
}
