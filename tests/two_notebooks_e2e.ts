/**
 * Browser acceptance for two notebooks on one JupyterLab page, both on the
 * suspend/resume kernel and so in one sandbox, with the same text in their
 * cells: the cell one of them was running when the page closed must go on in
 * that notebook, also once it is renamed, and must not run again in the other.
 * An example that ships with the site is renamed too: JupyterLite still finds
 * the original at the old path.
 *
 * Run: deno run --allow-all tests/two_notebooks_e2e.ts (needs what
 * tests/notebook_snapshot_e2e.ts needs).
 */
import type { Page } from "playwright";
import { Buffer } from "node:buffer";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../scripts/browser.ts";
import { ensureBundle } from "../scripts/serve.ts";
import { startPlaygroundServer } from "../src/serve.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** `runs` lives in the sandbox: it counts how often the cell really ran. */
const CODE = `import time
runs = globals().get("runs", 0) + 1
for i in range(120): print("run", runs, "tick", i, flush=True); time.sleep(0.25)
print("cell " + "ended")`;
const notebook = (name: string) => ({
  cells: [CODE, 'print("the cell ran", runs, "time(s)")'].map((source, i) => ({
    cell_type: "code",
    id: `${name}-${i}`,
    execution_count: null,
    metadata: {},
    outputs: [],
    source,
  })),
  metadata: {
    kernelspec: {
      display_name: "Python 3 (Yurt, suspend/resume)",
      language: "python",
      name: "yurt-snapshot",
    },
  },
  nbformat: 4,
  nbformat_minor: 5,
});

function fail(message: string): never {
  throw new Error(message);
}

/** The notebook in the front tab. */
const front = (page: Page) =>
  page.locator(".jp-NotebookPanel:not(.lm-mod-hidden)");
const output = (page: Page, cell: number) =>
  front(page).locator(".jp-CodeCell").nth(cell).locator(".jp-OutputArea")
    .first();

async function panelState(page: Page, state: string, timeout: number) {
  await page.locator(`.yurt-snapshot-panel[data-state="${state}"]`).waitFor({
    timeout,
    state: "attached",
  });
}

async function openLab(page: Page, url: string) {
  // `reset`: no tab of the last visit, so the scene says which comes first.
  await page.goto(`${url}/jupyter/lab/index.html?reset`, {
    waitUntil: "load",
  });
  await page.locator(".jp-DirListing").first().waitFor({ timeout: 60_000 });
}

/** Open `name`, or bring its tab to the front, and wait for its kernel. */
async function open(page: Page, name: string) {
  await page.locator(".jp-DirListing-item", { hasText: name }).dblclick();
  await page.locator(".lm-DockPanel-tabBar .lm-mod-current", { hasText: name })
    .waitFor({ timeout: 30_000 });
  await panelState(page, "running", 420_000);
  await front(page).locator(
    '.jp-Notebook-ExecutionIndicator:is([data-status="idle"], [data-status="busy"])',
  ).waitFor({ timeout: 120_000, state: "attached" });
}

async function run(page: Page, cell: number) {
  await front(page).locator(".jp-CodeCell").nth(cell).locator(".cm-content")
    .click();
  await page.keyboard.press("Shift+Enter");
}

if (import.meta.main) {
  await ensureBundle(
    Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel"),
  );
  const server = startPlaygroundServer(0);
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext();
    let page = await context.newPage();
    await openLab(page, server.url);
    const chooser = page.waitForEvent("filechooser", { timeout: 20_000 });
    await page.locator('[title^="Upload Files"]').first().click();
    await (await chooser).setFiles(
      ["one", "two"].map((name) => ({
        name: `${name}.ipynb`,
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(notebook(name))),
      })),
    );
    await open(page, "two.ipynb");
    await open(page, "one.ipynb");
    await run(page, 0);
    await output(page, 0).getByText("tick 3").waitFor({ timeout: 60_000 });

    const rename = async (from: string, to: string) => {
      await page.locator(".jp-DirListing-item", { hasText: from }).click();
      await page.keyboard.press("F2");
      await page.locator(".jp-DirListing-editor").fill(to);
      await page.keyboard.press("Enter");
      await page.locator(".lm-DockPanel-tabBar .lm-mod-current", {
        hasText: to,
      }).waitFor({ timeout: 10_000 });
    };
    /** Close the page mid-cell and open it again, `other` first: it has time
     * to take the cell, and must only say whose it is. Then `owner`, which
     * must get it. */
    const reopen = async (other: string, owner: string, shown: string) => {
      await page.locator(".yurt-snapshot-suspend").click();
      await panelState(page, "suspended", 60_000);
      await page.close();
      page = await context.newPage();
      await openLab(page, server.url);
      await open(page, other);
      await page.waitForTimeout(3000);
      const wrong = await output(page, 0).innerText();
      if (wrong !== "") {
        fail(`${owner}'s running cell went on in ${other}:\n${wrong}`);
      }
      const status = page.locator(".yurt-snapshot-status");
      const said = await status.innerText();
      if (!said.includes(`A cell of ${owner} is still running`)) {
        fail(`the panel says of ${other}: ${said}`);
      }
      await open(page, owner);
      await output(page, 0).getByText(shown).waitFor({ timeout: 30_000 });
      const left = await status.innerText();
      if (left.includes("A cell of")) fail(`the panel still says: ${left}`);
    };
    await reopen("two.ipynb", "one.ipynb", "tick 3");
    await rename("one.ipynb", "renamed.ipynb");
    await reopen("two.ipynb", "renamed.ipynb", "tick 3");
    await output(page, 0).getByText("cell ended").waitFor({ timeout: 90_000 });
    const text = await output(page, 0).innerText();
    const ticks = [...text.matchAll(/run 1 tick (\d+)/g)].map((m) =>
      Number(m[1])
    );
    if (ticks.length !== 120 || ticks.some((tick, i) => tick !== i)) {
      fail(`renamed.ipynb shows ticks ${ticks.join(" ")}`);
    }
    await open(page, "two.ipynb");
    await run(page, 1);
    await output(page, 1).getByText("the cell ran 1 time(s)").waitFor({
      timeout: 60_000,
    });

    const example = "suspend-resume.ipynb";
    await open(page, example);
    await run(page, 0);
    await output(page, 0).getByText("prime #3 =").waitFor({ timeout: 60_000 });
    await rename(example, "mine.ipynb");
    await reopen(example, "mine.ipynb", "prime #3 =");
    // It goes on from there, in the one run it had.
    const before = (await output(page, 0).innerText()).match(/prime #/g)!;
    await output(page, 0).getByText(`prime #${before.length + 2} =`).waitFor({
      timeout: 30_000,
    });
    const starts = (await output(page, 0).innerText()).match(/prime #1 =/g);
    if (starts?.length !== 1) fail("mine.ipynb ran its cell again");

    console.log(
      "two notebooks e2e: the running cell went on in its own notebook, once",
    );
  } finally {
    await browser.close();
    await server.shutdown();
  }
}
