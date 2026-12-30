/**
 * The worker's side of the page's terminals, one per tab
 * (src/terminal_tabs.ts is the page's): which message goes to which one.
 * A message without `term` is the first terminal's, which every sandbox
 * has; the page opens and closes the others.
 */
import type { PlaygroundSession, PlaygroundTerm } from "./boot.ts";

/** The login shell's terminal: opened by the boot, never closed. */
export const FIRST_TERMINAL = 1;

export type TerminalToWorker =
  | { type: "in"; text: string; term?: number }
  | { type: "resize"; rows: number; cols: number; term?: number }
  /** A new shell in the running sandbox. The page picks the id, and never
   * uses one twice. */
  | { type: "terminal-open"; term: number; rows: number; cols: number }
  | { type: "terminal-close"; term: number }
  /** The one the user looks at now. */
  | { type: "terminal-show"; term: number };

export type TerminalFromWorker =
  | { type: "out"; bytes: number[]; term?: number }
  /** One a restored machine had open beside the first; `active` when it was
   * the one shown. */
  | { type: "terminal-restored"; term: number; active: boolean }
  /** It is gone: its shell exited, the sandbox was replaced or, with
   * `why`, it did not open. */
  | { type: "terminal-closed"; term: number; why?: string };

type WorkerTerm = PlaygroundTerm & {
  data: ((data: string) => void)[];
  resize: ((size: { rows: number; cols: number }) => void)[];
};

export function createWorkerTerminals(
  size: { cols: number; rows: number },
  post: (message: TerminalFromWorker) => void,
  /** The running sandbox's, looked up when used: nothing here holds it. */
  shells: () => PlaygroundSession["terminals"],
) {
  const terms = new Map<number, WorkerTerm>();
  const add = (id: number, { cols, rows }: { cols: number; rows: number }) => {
    const term: WorkerTerm = {
      cols,
      rows,
      data: [],
      resize: [],
      write(data) {
        const bytes = typeof data === "string"
          ? [...new TextEncoder().encode(data)]
          : [...data];
        post({ type: "out", term: id, bytes });
      },
      onData: (handler) => void term.data.push(handler),
      onResize: (handler) => void term.resize.push(handler),
    };
    terms.set(id, term);
    return term;
  };
  const closed = (id: number, why?: string) => {
    if (!terms.delete(id)) return;
    post({
      type: "terminal-closed",
      term: id,
      ...(why === undefined ? {} : { why }),
    });
  };
  const open = async (id: number, term: WorkerTerm) => {
    try {
      const running = shells();
      if (running === undefined) throw new Error("the machine is not running");
      await running.open(id, term, () => closed(id));
      // Closed while its shell was starting.
      if (!terms.has(id)) running.close(id);
    } catch (error) {
      closed(id, error instanceof Error ? error.message : String(error));
    }
  };
  const first = add(FIRST_TERMINAL, size);
  return {
    first: first as PlaygroundTerm,
    handle(msg: { type: string }): void {
      const m = msg as TerminalToWorker;
      if (m.type === "in") {
        const term = terms.get(m.term ?? FIRST_TERMINAL);
        for (const handler of term?.data ?? []) handler(m.text);
      } else if (m.type === "resize") {
        const { rows, cols } = m;
        const term = terms.get(m.term ?? FIRST_TERMINAL);
        if (term === undefined) return;
        Object.assign(term, { rows, cols });
        for (const handler of term.resize) handler({ rows, cols });
      } else if (m.type === "terminal-open") {
        void open(m.term, add(m.term, m));
      } else if (m.type === "terminal-close") {
        if (m.term === FIRST_TERMINAL || !terms.delete(m.term)) return;
        shells()?.close(m.term);
      } else if (m.type === "terminal-show") {
        shells()?.show(m.term);
      }
    },
    /** The page's terminal for one a restored machine had open, sized as the
     * first until the page has made its tab. */
    restored(id: number, active: boolean) {
      const { cols, rows } = first;
      const term: PlaygroundTerm = add(id, { cols, rows });
      post({ type: "terminal-restored", term: id, active });
      return { term, closed: () => closed(id) };
    },
    /** The sandbox is gone: one terminal is left, without the handlers that
     * hold its kernel. */
    reset(): void {
      for (const id of [...terms.keys()]) {
        if (id !== FIRST_TERMINAL) closed(id);
      }
      first.data.length = 0;
      first.resize.length = 0;
    },
  };
}
