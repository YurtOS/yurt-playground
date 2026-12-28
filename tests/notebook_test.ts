import { assert, assertEquals } from "@std/assert";
import {
  mountNotebook,
  PYTHON_INSTALL,
  PYTHON_MISSING_TEXT,
} from "../src/notebook.ts";

/** Just enough of the DOM for `mountNotebook`: elements with the
 * properties it sets, found by `data-testid`. */
type FakeElement = {
  tag: string;
  id: string;
  className: string;
  type: string;
  value: string;
  textContent: string;
  hidden: boolean;
  disabled: boolean;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeElement[];
  onclick: (() => void) | null;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  append(...children: FakeElement[]): void;
  replaceChildren(...children: FakeElement[]): void;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  listeners: Record<string, (event: unknown) => void>;
};

function fakeElement(tag: string): FakeElement {
  const element: FakeElement = {
    tag,
    id: "",
    className: "",
    type: "",
    value: "",
    textContent: "",
    hidden: false,
    disabled: false,
    dataset: {},
    style: {},
    children: [],
    onclick: null,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    append(...children) {
      element.children.push(...children);
    },
    replaceChildren(...children) {
      element.children = children;
    },
    setAttribute() {},
    listeners: {},
    addEventListener(type, listener) {
      element.listeners[type] = listener;
    },
  };
  return element;
}

function byTestId(root: FakeElement, testid: string): FakeElement {
  const walk = (node: FakeElement): FakeElement | undefined =>
    node.dataset.testid === testid
      ? node
      : node.children.map(walk).find((n) => n !== undefined);
  const found = walk(root);
  if (found === undefined) throw new Error(`no [data-testid=${testid}]`);
  return found;
}

function mount(execute: (id: string, code: string) => void = () => {}) {
  const saved = globalThis.document;
  (globalThis as { document?: unknown }).document = {
    createElement: fakeElement,
  };
  try {
    const root = fakeElement("section");
    const view = mountNotebook(
      root as unknown as HTMLElement,
      execute,
      () => {},
    );
    return { root, view };
  } finally {
    (globalThis as { document?: unknown }).document = saved;
  }
}

Deno.test("an image without python3: the cell says so, and Install waits for the packages", () => {
  const { root, view } = mount();
  const missing = byTestId(root, "python-missing");
  assertEquals(missing.hidden, true, "hidden until an image without python3");
  view.pythonMissing(PYTHON_INSTALL);
  assertEquals(
    byTestId(root, "notebook-status").textContent,
    PYTHON_MISSING_TEXT,
  );
  assertEquals(missing.hidden, false);
  const install = byTestId(root, "python-install");
  assertEquals(install.textContent, "Install");
  // The one switch the install change flips; until then a disabled button
  // with its reason.
  assertEquals(PYTHON_INSTALL.available, false);
  assertEquals(install.disabled, true);
  assertEquals(
    byTestId(root, "python-install-reason").textContent,
    "Python packages are not published yet",
  );
  assertEquals(byTestId(root, "notebook-execute").disabled, true);
  assertEquals(byTestId(root, "notebook-input").disabled, true);
});

Deno.test("once Python is installable, Install is enabled and runs the install", () => {
  const { root, view } = mount();
  let installs = 0;
  view.pythonMissing({ available: true, reason: "" }, () => installs++);
  const install = byTestId(root, "python-install");
  assertEquals(install.disabled, false);
  install.onclick?.();
  assertEquals(installs, 1);
  assertEquals(byTestId(root, "python-install-reason").textContent, "");
  // Available but nothing to run it with stays disabled.
  view.pythonMissing({ available: true, reason: "" });
  assertEquals(install.disabled, true);
});

const pageSource = () =>
  Deno.readTextFileSync(new URL("../src/page.ts", import.meta.url));

Deno.test("the page ends the boot on python-missing: no 'tab reloaded' memory, the cell's own state", () => {
  const page = pageSource();
  const handler = page.match(
    /if \(msg\.type === "python-missing"\) \{([^]*?)\n {4}\}/,
  );
  assert(handler !== null, "page.ts handles python-missing");
  // Left set, the next load reads a cut-off boot ("the browser reloaded
  // this tab ... memory") for a boot that finished.
  assert(/endBoot\(\)/.test(handler[1]), handler[1]);
  // The cell says Python is missing (with the install's error, if one was
  // tried) and offers Install as the pins allow.
  assert(/showPythonMissing\(msg\.error\)/.test(handler[1]));
  assert(
    /notebook\.pythonMissing\(\s*pythonInstallState\(pins\)/.test(page),
  );
  assert(/status\.progress\("running", \{ settled: true \}\)/.test(handler[1]));
});

Deno.test("once the boot is over, a status (a Jupyter restart, its relaunch) leaves no boot memory", () => {
  const page = pageSource();
  // Remembered only while booting; a restart's "restarting Jupyter" was
  // left behind and read as a cut-off boot on the next load.
  assert(
    /if \(booting\) rememberBooting\(msg\.text \|\| "running"\);/.test(page),
  );
  const endBoot = page.match(
    /const endBoot = \((?:why\?: string)?\) => \{([^}]*)\};/,
  );
  assert(endBoot !== null, "page.ts has endBoot");
  assert(/booting = false;/.test(endBoot[1]));
  assert(/rememberBooting\(undefined\);/.test(endBoot[1]));
  // Every end of the boot goes through it.
  assertEquals(page.match(/rememberBooting\(undefined\)/g)?.length, 1);
  for (const ended of ["notebook-ready", "shell-ready", "python-missing"]) {
    assert(
      new RegExp(
        `msg\\.type === "${ended}"\\) \\{(?:(?!\\n {4}\\})[^])*endBoot\\(\\);`,
      )
        .test(page),
      ended,
    );
  }
  // Only a boot outcome ends it: an early cell's "Jupyter is not ready"
  // mid-boot left a reloaded tab nothing to explain.
  assert(
    /if \(msg\.type === "error"\) \{\s*if \(msg\.endsBoot === true\) endBoot\(msg\.message\);\s*fail\(msg\.message\);/
      .test(page),
  );
  assertEquals(
    /const fail = [^]*?\n {2}\};/.exec(page)?.[0].includes("endBoot"),
    false,
  );
  // The worker itself dying is the end of everything.
  assert(
    /worker\.onerror = \(event\) => \{[^}]*endBoot\(message\);/.test(page),
  );
});

Deno.test("an Install after python-missing is a boot again: its statuses are kept for a reloaded tab", () => {
  const page = pageSource();
  // The Install (and the fresh sandbox a stalled one gets) runs from here.
  assert(
    /pythonMissing = false;\s*booting = true;\s*notebook\.installing\("installing Python"\);\s*worker\.postMessage\(\{ type: "python-install" \}\);/
      .test(page),
  );
});

Deno.test("a later error does not turn the python-missing cell into 'Jupyter did not start'", () => {
  const page = pageSource();
  assert(
    /if \(msg\.type === "python-missing"\) \{[^}]*pythonMissing = true;/.test(
      page,
    ),
  );
  assert(
    /if \(!notebookReady && !noPython && !pythonMissing\) \{\s*notebook\.unavailable\("Jupyter did not start"\);/
      .test(page),
  );
  // The boot's settled states release an action's error from #status.
  for (const settled of ["notebook-ready", "shell-ready", "python-missing"]) {
    assert(
      new RegExp(
        `msg\\.type === "${settled}"\\) \\{[^}]*status\\.progress\\("running", \\{ settled: true \\}\\)`,
      ).test(page),
      settled,
    );
  }
  assertEquals(/dataset\.python/.test(page), false, "no unused page state");
});

Deno.test("a Jupyter failure after the shell is up leaves the shell and says the cell has no kernel", () => {
  const page = pageSource();
  assert(
    /if \(!terminalEmpty\) \{[^}]*status\.failure\(`failed: \$\{message\}`\);[^]*?notebook\.unavailable\("Jupyter did not start"\)/
      .test(page),
  );
  // Download home's failure holds the status line against the ticker.
  assert(
    /status\.notice\(\s*`download home failed: [^]*?\{ error: true \}/.test(
      page,
    ),
  );
});

Deno.test("the home page's copy does not promise Python 3.14 and NumPy", () => {
  const html = Deno.readTextFileSync(
    new URL("../public/index.html", import.meta.url),
  );
  const lead = html.match(/<p class="lead" id="lead">([^]*?)<\/p>/);
  assert(lead !== null);
  assertEquals(/3\.14|NumPy/.test(lead[1]), false, lead[1]);
  // The start pane: the slim image is ~14 MB, the full one ~90.
  assertEquals(/Loads about 90 MB/.test(html), false);
  assertEquals(/Python 3\.14, NumPy/.test(pageSource()), false);
});

Deno.test("Shift, Ctrl and Cmd+Enter run the cell; Enter and Tab stay the textarea's", async () => {
  const ran: string[] = [];
  const { root, view } = mount((id, code) => {
    ran.push(code);
    ids.push(id);
  });
  const ids: string[] = [];
  const input = byTestId(root, "notebook-input");
  const run = byTestId(root, "notebook-execute");
  // A disabled button's click does nothing, as in a browser.
  (run as unknown as { click(): void }).click = () => {
    if (!run.disabled) run.onclick?.();
  };
  /** Whether the page took the key from the textarea. */
  const press = (event: Record<string, unknown>) => {
    let taken = false;
    input.listeners.keydown?.({
      isComposing: false,
      preventDefault: () => taken = true,
      ...event,
    });
    return taken;
  };
  const done = () =>
    view.result(
      ids.at(-1)!,
      {
        status: "ok",
        stdout: "",
        stderr: "",
        display: "",
        traceback: [],
      } as unknown as Parameters<typeof view.result>[1],
    );
  view.ready();
  input.value = "6*7";
  for (const modifier of ["shiftKey", "ctrlKey", "metaKey"]) {
    assertEquals(press({ key: "Enter", [modifier]: true }), true, modifier);
    done();
  }
  assertEquals(ran, ["6*7", "6*7", "6*7"]);
  assertEquals(press({ key: "Enter" }), false, "a new line");
  assertEquals(press({ key: "Tab" }), false, "Tab moves on");
  assertEquals(press({ key: "Tab", shiftKey: true }), false, "and back");
  assertEquals(
    press({ key: "Enter", shiftKey: true, isComposing: true }),
    false,
    "an input method's Enter",
  );
  assertEquals(ran.length, 3);
  // While a cell runs, the keys start no second one and add no line.
  press({ key: "Enter", shiftKey: true });
  assertEquals(press({ key: "Enter", shiftKey: true }), true);
  assertEquals(ran.length, 4);
  // A key held down runs the cell once, and still adds no line.
  done();
  assertEquals(press({ key: "Enter", shiftKey: true, repeat: true }), true);
  assertEquals(ran.length, 4);
  // The pane is drawn a timer later.
  await new Promise((r) => setTimeout(r, 5));
});

Deno.test("the hint beside Run names the key", () => {
  const { root, view } = mount();
  const hints = () => {
    const all: string[] = [];
    const walk = (node: FakeElement) => {
      all.push(node.textContent);
      node.children.forEach(walk);
    };
    walk(root);
    return all.filter((text) => text === "Shift+Enter to run").length;
  };
  assertEquals(hints(), 1);
  view.installing("installing Python");
  assertEquals(hints(), 0);
  view.ready();
  assertEquals(hints(), 1);
});
