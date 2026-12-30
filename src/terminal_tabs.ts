/**
 * The page's terminals, one tab each: every tab is another shell in the same
 * machine (src/terminals.ts is the worker's side). With one terminal there
 * is only a "+" in the terminal's bar; the tabs show from two on. The first
 * terminal is the boot's and stays; the others close with Close, the Delete
 * key or `exit`, and all of them when the machine is replaced.
 */
import type { PlaygroundTerm } from "./boot.ts";
import { FIRST_TERMINAL } from "./terminals.ts";
import type { TerminalFromWorker, TerminalToWorker } from "./terminals.ts";

export type PageTerm = PlaygroundTerm & { focus(): void; dispose(): void };

/** How many terminals a page opens. An idle shell and its tab add about 10 MB
 * (measured: 9 in Chrome, 12 in WebKit with an iPhone's profile), but on iOS
 * every process also reserves 128 MiB of the 19 or so that fit
 * (src/guest_memory_reservation.ts), and each shell's programs need theirs. */
export const MAX_TERMINALS = { desktop: 8, small: 3 } as const;

/** The number a new tab shows: the lowest free one, so closing 2 and
 * opening another gives 2 again. The ids never repeat. */
export function freeNumber(used: Iterable<number>): number {
  const taken = new Set(used);
  let number = 1;
  while (taken.has(number)) number++;
  return number;
}

/** The tab to show when the one at `at` of `count` closes: the one before
 * it, as an index into the tabs that are left. */
export function afterClosing(at: number): number {
  return Math.max(0, at - 1);
}

/** Why "+" is off, or undefined when it opens a terminal. */
export function newTerminalRefusal(
  { ready, open, max }: { ready: boolean; open: number; max: number },
): string | undefined {
  if (!ready) return "Wait until the machine runs.";
  if (open < max) return undefined;
  return `${max} terminals is the most here, to save memory. ` +
    "Close one to open another.";
}

/** The tab a key goes to, or undefined for a key that moves nowhere. */
export function tabForKey(
  key: string,
  at: number,
  count: number,
): number | undefined {
  if (key === "ArrowRight") return (at + 1) % count;
  if (key === "ArrowLeft") return (at - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return undefined;
}

type Tab = {
  id: number;
  number: number;
  term: PageTerm;
  panel: HTMLElement;
  button: HTMLButtonElement;
};

export function mountTerminalTabs(options: {
  /** The first terminal's element: the others go beside it. */
  host: HTMLElement;
  /** The terminal pane's bar, where "+" is while there is one terminal. */
  bar: HTMLElement;
  create: (host: HTMLElement) => PageTerm;
  post: (message: TerminalToWorker) => void;
  max: number;
}) {
  const { host, bar, create, post, max } = options;
  const wrap = host.parentElement!;
  const tabs: Tab[] = [];
  let shown: Tab;
  let nextId = FIRST_TERMINAL + 1;
  let ready = false;

  const button = (id: string, text: string, className: string) => {
    const made = document.createElement("button");
    made.type = "button";
    made.id = made.dataset.testid = id;
    made.className = className;
    made.textContent = text;
    return made;
  };
  const strip = document.createElement("div");
  strip.id = "term-tabs";
  strip.hidden = true;
  const list = document.createElement("div");
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", "Terminals");
  const plus = button("term-new", "+", "bar-action");
  plus.setAttribute("aria-label", "New terminal");
  plus.hidden = true;
  const close = button("term-close", "Close", "bar-action");
  const note = document.createElement("p");
  note.id = note.dataset.testid = "term-tabs-note";
  note.setAttribute("role", "status");
  strip.append(list, close);
  wrap.before(strip, note);
  const name = bar.querySelector(".name");
  if (name === null) bar.prepend(plus);
  else name.after(plus);

  const add = (id: number, panel: HTMLElement): Tab => {
    const number = freeNumber(tabs.map((tab) => tab.number));
    const tabButton = button(`term-tab-${id}`, "", "");
    const word = document.createElement("span");
    word.textContent = "Terminal ";
    tabButton.append(word, String(number));
    tabButton.setAttribute("role", "tab");
    tabButton.setAttribute("aria-label", `Terminal ${number}`);
    tabButton.setAttribute("aria-controls", panel.id);
    if (id !== FIRST_TERMINAL) {
      tabButton.setAttribute("aria-keyshortcuts", "Delete");
    }
    const term = create(panel);
    const tab: Tab = { id, number, term, panel, button: tabButton };
    tabButton.addEventListener("click", () => {
      show(tab);
      term.focus();
    });
    tabButton.addEventListener("keydown", (event) => {
      if (event.key === "Delete" && id !== FIRST_TERMINAL) {
        event.preventDefault();
        closeTab(tab);
        return;
      }
      const to = tabForKey(event.key, tabs.indexOf(tab), tabs.length);
      if (to === undefined) return;
      event.preventDefault();
      show(tabs[to]);
      tabs[to].button.focus();
    });
    term.onData((text) => post({ type: "in", term: id, text }));
    term.onResize(({ rows, cols }) =>
      post({ type: "resize", term: id, rows, cols })
    );
    tabs.push(tab);
    tabs.sort((a, b) => a.number - b.number);
    list.replaceChildren(...tabs.map((each) => each.button));
    return tab;
  };

  const render = () => {
    note.textContent = "";
    const several = tabs.length > 1;
    strip.hidden = !several;
    // One "+", beside the tabs when there are any.
    if (several && plus.parentElement !== strip) list.after(plus);
    if (!several && plus.parentElement === strip) {
      if (name === null) bar.prepend(plus);
      else name.after(plus);
    }
    const refusal = newTerminalRefusal({ ready, open: tabs.length, max });
    // Not `disabled`: a tap on it must still say why.
    plus.setAttribute("aria-disabled", String(refusal !== undefined));
    plus.title = refusal ?? "Open another terminal in this machine";
    close.hidden = shown.id === FIRST_TERMINAL;
    close.setAttribute("aria-label", `Close terminal ${shown.number}`);
    for (const tab of tabs) {
      const current = tab === shown;
      tab.button.setAttribute("aria-selected", String(current));
      tab.button.tabIndex = current ? 0 : -1;
      tab.panel.hidden = !current;
      if (several) {
        tab.panel.setAttribute("role", "tabpanel");
        tab.panel.setAttribute("aria-labelledby", tab.button.id);
      } else {
        tab.panel.removeAttribute("role");
        tab.panel.removeAttribute("aria-labelledby");
      }
    }
  };

  const show = (tab: Tab) => {
    if (shown !== tab) post({ type: "terminal-show", term: tab.id });
    shown = tab;
    render();
    tab.button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  /** Takes the tab off the page; its shell is gone, or told to go. */
  const drop = (tab: Tab) => {
    const at = tabs.indexOf(tab);
    if (at < 0) return;
    const inPanel = tab.panel.contains(document.activeElement);
    const onButton = tab.button === document.activeElement;
    tabs.splice(at, 1);
    tab.button.remove();
    if (shown === tab) show(tabs[afterClosing(at)]);
    else render();
    tab.term.dispose();
    tab.panel.remove();
    if (onButton && !strip.hidden) shown.button.focus();
    else if (onButton || inPanel) shown.term.focus();
  };

  const closeTab = (tab: Tab) => {
    if (tab.id === FIRST_TERMINAL) return;
    post({ type: "terminal-close", term: tab.id });
    drop(tab);
  };

  /** A tab for the shell `id`, shown so that it is measured as it will be. */
  const openTab = (id: number): Tab => {
    nextId = Math.max(nextId, id + 1);
    const panel = document.createElement("div");
    panel.id = `term-${id}`;
    panel.className = "term-panel";
    shown.panel.hidden = true;
    wrap.append(panel);
    return add(id, panel);
  };

  plus.addEventListener("click", () => {
    const refusal = newTerminalRefusal({ ready, open: tabs.length, max });
    if (refusal !== undefined) {
      note.textContent = refusal;
      return;
    }
    const tab = openTab(nextId);
    const { rows, cols } = tab.term;
    post({ type: "terminal-open", term: tab.id, rows, cols });
    show(tab);
    tab.term.focus();
  });
  close.addEventListener("click", () => {
    closeTab(shown);
    shown.term.focus();
  });
  // The shell takes the Tab key and the arrows, so this is the way from one
  // terminal to the next without leaving the keyboard.
  wrap.addEventListener("keydown", (event) => {
    if (tabs.length < 2 || !event.ctrlKey || !event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    show(tabs[tabForKey(event.key, tabs.indexOf(shown), tabs.length)!]);
    shown.term.focus();
  }, true);

  shown = add(FIRST_TERMINAL, host);
  const first = shown.term;
  render();

  return {
    first,
    /** The worker's word on its terminals; true when it was one. */
    handle(msg: TerminalFromWorker): void {
      if (msg.type === "terminal-restored") {
        const tab = openTab(msg.term);
        const { rows, cols } = tab.term;
        post({ type: "resize", term: tab.id, rows, cols });
        show(msg.active ? tab : shown);
        return;
      }
      const tab = tabs.find(({ id }) => id === (msg.term ?? FIRST_TERMINAL));
      if (tab === undefined) return;
      if (msg.type === "out") {
        tab.term.write(new Uint8Array(msg.bytes));
        return;
      }
      if (tab.id === FIRST_TERMINAL) return;
      drop(tab);
      if (msg.why !== undefined) {
        note.textContent = `Terminal ${tab.number} did not open: ${msg.why}`;
      }
    },
    /** Whether the machine can open another shell now. */
    ready(on: boolean): void {
      ready = on;
      if (on) plus.hidden = false;
      render();
    },
    /** Types into the terminal the user looks at. */
    type(text: string): void {
      post({ type: "in", term: shown.id, text });
      shown.term.focus();
    },
  };
}
