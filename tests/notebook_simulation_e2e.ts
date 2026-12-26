/**
 * Browser acceptance for the simulation notebook, `outbreak-simulation.ipynb`
 * on the `yurt-snapshot` kernel (#171): the tab is closed in the middle of a
 * long computation and the notebook opened again. What was saved is not
 * computed again, what was not is, and the result is that of a run without a
 * break. Then a suspended notebook this page cannot resume is said to be
 * discarded, and a kernel restart drops what is stored.
 *
 * Run: deno run --allow-all tests/notebook_simulation_e2e.ts (needs what
 * tests/notebook_snapshot_e2e.ts needs).
 */
import type { Page } from "playwright";
import { launchBrowser } from "../scripts/browser.ts";
import { join } from "node:path";
import { ensureBundle } from "../scripts/serve.ts";
import { startPlaygroundServer } from "../src/serve.ts";
import { notebookKey } from "../src/snapshot_store.ts";
import { repoRoot } from "./ash_harness.ts";

const LEVELS = 40;

function fail(message: string): never {
  throw new Error(message);
}

/** The simulation's lines: `HH:MM:SS  level  n/40: ...`. */
async function lines(page: Page): Promise<string[]> {
  const text = await page.locator(".jp-CodeCell").nth(1).locator(
    ".jp-OutputArea",
  ).first().innerText();
  return text.split("\n").filter((line) => line.includes(" level "));
}

const panelText = (page: Page) =>
  page.locator(".yurt-snapshot-panel").innerText();

async function linesAtLeast(page: Page, count: number, timeout: number) {
  await page.waitForFunction(
    (want) =>
      (document.querySelectorAll(".jp-CodeCell")[1]?.querySelector(
        ".jp-OutputArea",
      )?.textContent?.match(/ level /g)?.length ?? 0) >= want,
    count,
    { timeout },
  ).catch(async () =>
    fail(
      `fewer than ${count} levels: ${
        (await lines(page)).join("\n")
      }\n${await panelText(
        page,
      )}`,
    )
  );
}

async function runCell(page: Page, index: number) {
  await page.locator(".jp-CodeCell").nth(index).click();
  await page.keyboard.press("Shift+Enter");
}

if (import.meta.main) {
  await ensureBundle(
    Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel"),
  );
  await Deno.stat(join(repoRoot, "public/jupyter/index.html")).catch(() =>
    fail("public/jupyter is missing; run jupyterlite/build.sh first")
  );
  const server = startPlaygroundServer(0);
  const browser = await launchBrowser();
  // Half an hour off UTC: the notebook's clock must be the reader's, the one
  // the panel's times are in.
  const context = await browser.newContext({ timezoneId: "Asia/Kolkata" });
  const open = async (
    path = "outbreak-simulation.ipynb",
    state: "running" | "failed" = "running",
  ): Promise<Page> => {
    const page = await context.newPage();
    await page.goto(
      `${server.url}/jupyter/notebooks/index.html?path=${path}`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForFunction(
      () => {
        const state = document.querySelector<HTMLElement>(
          ".yurt-snapshot-panel",
        )?.dataset.state;
        return state === "running" || state === "failed";
      },
      undefined,
      { timeout: 420_000 },
    );
    if (state === "failed") return page;
    await page.waitForFunction(
      () =>
        ["idle", "busy"].includes(
          document.querySelector(".jp-Notebook-ExecutionIndicator")
            ?.getAttribute("data-status") ?? "",
        ),
      undefined,
      { timeout: 60_000 },
    ).catch(async () =>
      fail(`the kernel did not start: ${await panelText(page)}`)
    );
    return page;
  };
  const suspend = async (page: Page) => {
    await page.locator(".yurt-snapshot-suspend").click();
    await page.locator('.yurt-snapshot-panel[data-state="suspended"]')
      .waitFor({ timeout: 60_000 });
  };
  try {
    // The other notebook of this kernel, closed in its endless loop: this one
    // is not to wait for that.
    const primes = await open("suspend-resume.ipynb");
    await runCell(primes, 0);
    await primes.locator(".jp-OutputArea").first().filter({
      hasText: "prime #2",
    }).waitFor({ timeout: 60_000 });
    await suspend(primes);
    await primes.close();

    let page = await open();
    await runCell(page, 0);
    await runCell(page, 1);
    await linesAtLeast(page, 1, 60_000);

    // Closed once a seal has landed after two levels, and another level has
    // finished since: one that is not saved.
    const { sealedAt, saved } = await page.evaluate(async () => {
      const panel = document.querySelector<HTMLElement>(
        ".yurt-snapshot-panel",
      )!;
      const levels = () =>
        document.querySelectorAll(".jp-CodeCell")[1].querySelector(
          ".jp-OutputArea",
        )!.textContent!.match(/ level /g)?.length ?? 0;
      const until = async (done: () => boolean) => {
        while (!done()) await new Promise((r) => setTimeout(r, 20));
      };
      const last = () => Number(panel.dataset.sealedAt ?? 0);
      await until(() => levels() >= 2);
      const earlier = last();
      await until(() => last() > earlier);
      const saved = levels();
      const sealedAt = Number(panel.dataset.sealedAt);
      await until(() => levels() > saved);
      return { sealedAt, saved };
    });
    const before = await lines(page);
    if (before.length >= LEVELS) fail("the simulation ended before the close");
    await page.close();
    console.log(
      `notebook simulation e2e: closed after ${before.length} levels, ${saved} when last sealed`,
    );
    // The panel's time, as the notebook's lines give it.
    const clock = (at: number) =>
      new Date(at).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata" });
    const kept = before.filter((line) => line.slice(0, 8) < clock(sealedAt));
    if (kept.length === 0 || kept.length === before.length) {
      fail(
        `the lines do not tell what was saved at ${clock(sealedAt)}:\n${
          before.join("\n")
        }`,
      );
    }

    page = await open();
    if (!/resumed from the image sealed at/.test(await panelText(page))) {
      fail(`the simulation was not resumed: ${await panelText(page)}`);
    }
    await linesAtLeast(page, LEVELS, 240_000);
    const after = await lines(page);
    const numbers = after.map((line) =>
      Number(/level +(\d+)\//.exec(line)![1])
    );
    if (numbers.join() !== numbers.map((_, i) => i + 1).join()) {
      fail(`not every level once: ${numbers}`);
    }
    if (after.slice(0, kept.length).join("\n") !== kept.join("\n")) {
      fail(
        `saved levels were computed again:\n${kept.join("\n")}\nnow:\n${
          after.join("\n")
        }`,
      );
    }
    // The last line before the close was not saved: computed again, later,
    // with the same answer.
    const again = after[before.length - 1];
    const lost = before.at(-1)!;
    if (again === lost || again.slice(8) !== lost.slice(8)) {
      fail(`the unsaved level: "${lost}", then "${again}"`);
    }
    console.log(
      `notebook simulation e2e: ${kept.length} saved levels kept, the rest computed after the reopen`,
    );

    await runCell(page, 2);
    const compared = page.locator(".jp-CodeCell").nth(2).locator(
      ".jp-OutputArea",
    ).first();
    await compared.filter({ hasText: /identical|DIFFERENT|Error/ }).waitFor({
      timeout: 240_000,
    });
    if (!/^\.{40} identical/.test(await compared.innerText())) {
      fail(`not the uninterrupted run's result: ${await compared.innerText()}`);
    }
    console.log("notebook simulation e2e: the uninterrupted run is identical");

    // Suspended by another build of the kernel: the panel says it is gone, and
    // still does once the new kernel runs.
    /** The stored notebook, sealed by another kernel if `foreign`. */
    const stored = (foreign: boolean) =>
      page.evaluate(
        ([key, foreign]) =>
          new Promise<boolean>((resolve, reject) => {
            const open = indexedDB.open("yurt-snapshot-demo");
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const tx = open.result.transaction("images", "readwrite");
              const images = tx.objectStore("images");
              const get = images.get(key);
              get.onsuccess = () => {
                if (foreign) {
                  images.put(
                    { ...get.result, kernelSha256: "0".repeat(64) },
                    key,
                  );
                }
              };
              tx.oncomplete = () => {
                open.result.close();
                resolve(get.result !== undefined);
              };
              tx.onerror = () => reject(tx.error);
            };
          }),
        [notebookKey("outbreak-simulation.ipynb"), foreign] as const,
      );
    await suspend(page);
    if (!await stored(true)) fail("a Suspend stored nothing");
    await page.close();
    // Said also when the start that dropped it fails, once one works.
    await context.route("**/demo/cell_server.py", (route) => route.abort());
    page = await open(undefined, "failed");
    if (
      !/restart the kernel.*was discarded: .*; then: /s.test(
        await panelText(page),
      )
    ) {
      fail(`a failed start: ${await panelText(page)}`);
    }
    await context.unroute("**/demo/cell_server.py");
    await page.locator('[data-jp-item-name="restart"] button').click();
    await page.locator(".jp-Dialog .jp-mod-accept").click();
    await page.locator('.yurt-snapshot-panel[data-state="running"]').waitFor({
      timeout: 420_000,
    });
    await page.waitForTimeout(1_000);
    const said = await panelText(page);
    if (!/the suspended notebook was discarded: .*update/.test(said)) {
      fail(`the panel does not say the notebook was discarded: ${said}`);
    }
    if (await stored(false)) fail("the discarded notebook is still stored");
    console.log("notebook simulation e2e: a discarded notebook is said to be");

    // Starting over.
    await runCell(page, 0);
    await suspend(page);
    await page.locator('[data-jp-item-name="restart"] button').click();
    await page.locator(".jp-Dialog .jp-mod-accept").click();
    await page.locator('.yurt-snapshot-panel[data-state="running"]').waitFor({
      timeout: 420_000,
    });
    if (await stored(false)) fail("a kernel restart left the stored notebook");
    console.log("notebook simulation e2e: a restart starts over");
  } finally {
    await browser.close();
    await server.shutdown();
  }
}
