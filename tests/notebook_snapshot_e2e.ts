/**
 * Browser acceptance for the suspend/resume notebook kernel: the
 * `suspend-resume.ipynb` notebook on the `yurt-snapshot` kernel prints
 * primes; the sandbox is sealed into IndexedDB every few seconds while the
 * cell runs, so closing the tab and reopening the notebook brings the same
 * cell back, continuing at the next prime (#109); then Suspend seals and
 * tears down by hand (the output stops) and Resume carries on.
 *
 * Run: deno run --allow-all tests/notebook_snapshot_e2e.ts (needs the pinned
 * blobs in artifacts/, public/demo/python3-seal.wasm from
 * scripts/install-pinned-artifacts.sh, and the site from jupyterlite/build.sh).
 * Skips without the CPython blob unless PLAYGROUND_REQUIRE_ARTIFACTS is set.
 *
 * CI runs its two parts (PARTS) side by side, each named as the argument;
 * without one, or with any other, everything runs.
 *
 * On a site that pins a slim image the kernel runs the newest python-seal
 * instead, from the package repository (the live one, or
 * PLAYGROUND_SLIM_REPO=<dir> in the repository's layout). With
 * PLAYGROUND_SLIM_REPO_NEXT=<dir> (the same plus a newer python-seal), the
 * scene then suspends, switches to it and reopens: the suspend was made on
 * the older one, which the repository still offers, so it resumes there.
 * With PLAYGROUND_SLIM_REPO_TAMPERED=<dir> (whose python-seal archive matches
 * its metadata but not its signature), it first checks that the kernel refuses
 * to start on it.
 */
import { type Page, type Route } from "playwright";
import { launchBrowser } from "../scripts/browser.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBundle } from "../scripts/serve.ts";
import { PYTHON_SEAL_NAME } from "../src/image_parts.ts";
import { startPlaygroundServer } from "../src/serve.ts";
import { notebookKey } from "../src/snapshot_store.ts";
import { PACKAGE_REPO_URL } from "../src/packages.ts";
import { Buffer } from "node:buffer";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A side module with a `dylink.0` section (one table slot) and nothing else:
 * it loads, and has no `PyInit_broken`. */
const BROKEN_SO = "AGFzbQEAAAAADwhkeWxpbmsuMAEEAAABAA==";

/** `start`: starts, restarts and the primes cell. `cells`: cells and output
 * across a Suspend, and a newer release. Each opens the notebook itself.
 * layout_test.ts checks that ci.yml runs every one. */
const PARTS = ["start", "cells"];

function fail(message: string): never {
  throw new Error(message);
}

/** The prime numbers printed so far by the notebook's first code cell. */
function primesPrinted(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const cell = document.querySelectorAll(".jp-CodeCell")[0];
    const text = cell?.querySelector(".jp-OutputArea")?.textContent ?? "";
    return [...text.matchAll(/prime #(\d+) = \d+/g)].map((m) => Number(m[1]));
  });
}

async function waitForPanelState(
  page: Page,
  state: string,
  timeout: number,
): Promise<void> {
  await page.waitForFunction(
    (want) =>
      document.querySelector<HTMLElement>(".yurt-snapshot-panel")?.dataset
        .state === want,
    state,
    { timeout },
  );
}

if (import.meta.main) {
  const part = PARTS.find((name) => name === Deno.args[0]);
  const runs = (name: string) => part === undefined || part === name;
  console.log(`notebook snapshot e2e: part: ${part ?? "all"}`);
  let scenesRun = 0;
  const pins = JSON.parse(
    await Deno.readTextFile(join(repoRoot, "artifacts/pins.json")),
  );
  const slim = pins.browserImage !== undefined;
  try {
    if (!slim) await Deno.stat(join(repoRoot, "public", PYTHON_SEAL_NAME));
  } catch {
    if (Deno.env.get("PLAYGROUND_REQUIRE_ARTIFACTS")) {
      fail(
        `${PYTHON_SEAL_NAME} is missing; run scripts/install-pinned-artifacts.sh`,
      );
    }
    console.log(`notebook snapshot e2e: skipped, no ${PYTHON_SEAL_NAME}`);
    Deno.exit(0);
  }
  await ensureBundle(
    Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel"),
  );
  await Deno.stat(join(repoRoot, "public/jupyter/index.html")).catch(() =>
    fail("public/jupyter is missing; run jupyterlite/build.sh first")
  );
  const server = startPlaygroundServer(0);
  const browser = await launchBrowser();
  // One context: IndexedDB, where the sealed sandbox lives, is per context.
  const context = await browser.newContext();
  // The package repository, for a slim site: answered from a directory
  // when one is given (switched to the next one below).
  let repo = Deno.env.get("PLAYGROUND_SLIM_REPO");
  if (slim && repo !== undefined) {
    await context.route(`${PACKAGE_REPO_URL}**`, async (r) => {
      const url = r.request().url();
      try {
        if (!url.startsWith(PACKAGE_REPO_URL)) throw new Error(url);
        await r.fulfill({
          body: Buffer.from(
            await Deno.readFile(
              join(repo!, url.slice(PACKAGE_REPO_URL.length)),
            ),
          ),
          headers: { "access-control-allow-origin": "*" },
        });
      } catch {
        await r.fulfill({ status: 404 });
      }
    });
  }
  const notebookUrl =
    `${server.url}/jupyter/notebooks/index.html?path=suspend-resume.ipynb`;
  const openNotebook = async (): Promise<Page> => {
    const page = await context.newPage();
    const started = Date.now();
    await page.goto(notebookUrl, { waitUntil: "domcontentloaded" });
    await page.locator(".jp-Notebook").first().waitFor({ timeout: 60_000 });
    // The plugin boots (or restores) the sandbox; the panel says when it
    // is running and the kernel has answered (idle -- or already busy
    // again, when a reopened notebook re-ran its cell in the same turn).
    await Promise.race([
      waitForPanelState(page, "running", 420_000),
      waitForPanelState(page, "failed", 420_000).then(() => fail("it failed")),
    ]).catch(async (error) => {
      const panel = await page.locator(".yurt-snapshot-panel").textContent()
        .catch(() => null);
      throw new Error(`the kernel did not start (panel: ${panel}): ${error}`);
    });
    await page.waitForFunction(
      () =>
        ["idle", "busy"].includes(
          document.querySelector(".jp-Notebook-ExecutionIndicator")
            ?.getAttribute("data-status") ?? "",
        ),
      undefined,
      { timeout: 120_000 },
    );
    console.log(
      `notebook snapshot e2e: kernel running after ${
        Math.round((Date.now() - started) / 1000)
      } s`,
    );
    return page;
  };
  /** Forget which release `pkg` verified in this browser. */
  const forgetVerified = (page: Page) =>
    page.evaluate(() =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("yurt-snapshot-demo");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("images", "readwrite");
          tx.objectStore("images").delete("notebook-verified-set");
          tx.oncomplete = () => resolve(open.result.close());
          tx.onerror = () => reject(tx.error);
        };
      })
    );
  const FORGED = 999_999;
  /** Answer with the repository's index, its number `FORGED` if `forge` says
   * so: after it was signed, so `pkg` refuses it. An error of a busy host is
   * passed on, for the page to ask again. */
  const answerIndex = async (r: Route, forge: () => boolean) => {
    let real: Buffer;
    if (repo === undefined) {
      const response = await r.fetch();
      if (!response.ok()) return await r.fulfill({ response });
      real = await response.body();
    } else {
      real = Buffer.from(await Deno.readFile(join(repo, "index.json")));
    }
    await r.fulfill({
      body: forge()
        ? JSON.stringify({
          ...JSON.parse(real.toString()),
          index_version: FORGED,
        })
        : real,
      headers: { "access-control-allow-origin": "*" },
    });
  };
  /** Restart against an index changed after it was signed, which must fail,
   * and then against the real one. */
  const restartRefusedThenAgain = async (page: Page) => {
    const index = `${PACKAGE_REPO_URL}index.json`;
    const tamper = (r: Route) => answerIndex(r, () => true);
    const restart = async () => {
      await page.locator('[data-jp-item-name="restart"] button').click();
      await page.locator(".jp-Dialog .jp-mod-accept").click();
    };
    await context.route(index, tamper);
    await restart();
    await waitForPanelState(page, "booting", 10_000);
    await page.waitForFunction(
      () => {
        const panel = document.querySelector<HTMLElement>(
          ".yurt-snapshot-panel",
        );
        return panel?.dataset.state === "running" ||
          panel?.dataset.state === "failed" &&
            panel.dataset.error !== undefined;
      },
      undefined,
      { timeout: 420_000 },
    );
    const said = await page.locator(".yurt-snapshot-panel").innerText();
    if (!/did not verify[\s\S]*verification failed/.test(said)) {
      fail(`a Restart ran a release that did not verify: ${said}`);
    }
    await context.unroute(index, tamper);
    await restart();
    await waitForPanelState(page, "running", 420_000);
  };
  const primesAtLeast = (page: Page, count: number, timeout: number) =>
    page.waitForFunction(
      (want) =>
        (document.querySelectorAll(".jp-CodeCell")[0]?.querySelector(
          ".jp-OutputArea",
        )?.textContent?.match(/prime #/g)?.length ?? 0) >= want,
      count,
      { timeout },
    );
  try {
    // A seal the guest's pkg does not verify is never run.
    const tampered = Deno.env.get("PLAYGROUND_SLIM_REPO_TAMPERED");
    if (slim && runs("start") && tampered !== undefined) {
      const other = await browser.newContext();
      await other.route(`${PACKAGE_REPO_URL}**`, async (r) => {
        const url = r.request().url();
        try {
          if (!url.startsWith(PACKAGE_REPO_URL)) throw new Error(url);
          await r.fulfill({
            body: Buffer.from(
              await Deno.readFile(
                join(tampered, url.slice(PACKAGE_REPO_URL.length)),
              ),
            ),
            headers: { "access-control-allow-origin": "*" },
          });
        } catch {
          await r.fulfill({ status: 404 });
        }
      });
      const bad = await other.newPage();
      await bad.goto(notebookUrl, { waitUntil: "domcontentloaded" });
      await bad.waitForFunction(
        () =>
          /did not verify: pkg install Suspend\/Resume failed:[\s\S]*signature verification failed for python-seal/
            .test(document.body.innerText),
        undefined,
        { timeout: 420_000 },
      ).catch(() => fail("a seal with a bad signature was not refused"));
      const state = await bad.locator(".yurt-snapshot-panel").getAttribute(
        "data-state",
      );
      if (state === "running") {
        fail("the kernel runs a seal that did not verify");
      }
      const said = await bad.locator(".yurt-snapshot-panel").innerText();
      console.log(
        `notebook snapshot e2e: tampered seal refused: ${
          said.replace(/\s+/g, " ").slice(0, 240)
        }`,
      );
      await other.close();
    }

    // A release whose signatures this browser verified is not verified again: a
    // second visit, with nothing suspended, starts without pkg (#540). Nor is
    // the index it reads then: its number must not reach the stored image,
    // which every start under a real, lower one would refuse to touch.
    if (slim && runs("start")) {
      await context.addInitScript(() => {
        const said: string[] = [];
        Object.assign(globalThis, { yurtPanelSaid: said });
        setInterval(() => {
          const text = document.querySelector(".yurt-snapshot-status")
            ?.textContent;
          if (text && text !== said.at(-1)) said.push(text);
        }, 20);
      });
      // `reads`: how many of the visit's reads of the index are forged. The
      // first is the page's own; pkg then checks another one.
      const pkgRan = async (reads: number) => {
        const index = `${PACKAGE_REPO_URL}index.json`;
        await context.route(index, (r) => answerIndex(r, () => reads-- > 0));
        const visit = await openNotebook();
        await visit.locator(".yurt-snapshot-suspend").click();
        await waitForPanelState(visit, "suspended", 60_000);
        const under = await visit.evaluate(async (key) => {
          const done = <T>(r: IDBRequest<T>) =>
            new Promise<T>((resolve, reject) => {
              r.onsuccess = () => resolve(r.result);
              r.onerror = () => reject(r.error);
            });
          const db = await done(indexedDB.open("yurt-snapshot-demo"));
          const store = db.transaction("images", "readwrite")
            .objectStore("images");
          const stored = await done(store.get(key));
          await done(store.delete(key));
          db.close();
          return stored.indexVersion;
        }, notebookKey("suspend-resume.ipynb"));
        if (typeof under !== "number" || under === FORGED) {
          fail(`the image is stored under an unverified index: ${under}`);
        }
        await context.unroute(index);
        const said = await visit.evaluate(() =>
          (globalThis as unknown as { yurtPanelSaid: string[] }).yurtPanelSaid
        );
        await visit.close();
        return said.some((text) => text.includes("pkg install"));
      };
      if (!await pkgRan(1)) fail("the first visit did not verify its release");
      if (await pkgRan(Infinity)) {
        fail("a second visit verified the same release again");
      }
      console.log("notebook snapshot e2e: a verified release is verified once");

      // The package host is busy for longer than the page asks again (#556):
      // the panel says so, and a Restart starts the notebook, the suspended
      // one if there is one.
      const busy = `${PACKAGE_REPO_URL}**`;
      const openWhileBusy = async () => {
        const answerBusy = (r: Route) => r.fulfill({ status: 503 });
        await context.route(busy, answerBusy);
        const visit = await context.newPage();
        await visit.goto(notebookUrl, { waitUntil: "domcontentloaded" });
        await waitForPanelState(visit, "failed", 90_000).catch(async () =>
          fail(
            `a busy package host leaves the panel at: ${await visit.locator(
              ".yurt-snapshot-panel",
            ).innerText()}`,
          )
        );
        const said = await visit.locator(".yurt-snapshot-panel").innerText();
        if (!/HTTP 503/.test(said) || !/[Rr]estart the kernel/.test(said)) {
          fail(`the panel does not say why, or what to do: ${said}`);
        }
        await context.unroute(busy, answerBusy);
        await visit.locator('[data-jp-item-name="restart"] button').click();
        await visit.locator(".jp-Dialog .jp-mod-accept").click();
        await waitForPanelState(visit, "running", 420_000).catch(async () =>
          fail(
            `a failed start cannot be tried again: ${await visit.locator(
              ".yurt-snapshot-panel",
            ).innerText()}`,
          )
        );
        return visit;
      };
      const cellSays = async (visit: Page, code: string, want: string) => {
        const cell = visit.locator(".jp-CodeCell").nth(1);
        await cell.locator(".cm-content").fill(code);
        await visit.keyboard.press("Shift+Enter");
        await cell.locator(".jp-OutputArea", { hasText: want }).first()
          .waitFor({ timeout: 40_000 }).catch(async () =>
            fail(`no "${want}" in: ${await cell.innerText()}`)
          );
      };
      let visit = await openWhileBusy();
      await cellSays(visit, "kept = 41; print('kept', kept)", "kept 41");
      await visit.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(visit, "suspended", 60_000);
      await visit.close();
      visit = await openWhileBusy();
      await cellSays(visit, "print('still', kept + 1)", "still 42");

      // The browser refuses the guest its memory, and then the kernel too:
      // only a reload helps, and a Restart must not cost the stored notebook.
      await visit.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(visit, "suspended", 60_000);
      await visit.close();
      const worker = "**/notebook_kernel.bundle.js*";
      const refuse = async (r: Route) => {
        const response = await r.fetch();
        await r.fulfill({
          response,
          body: `{
            const Memory = WebAssembly.Memory;
            let made = 0;
            WebAssembly.Memory = new Proxy(Memory, {
              construct(target, args) {
                if (++made > 1) throw new RangeError("could not allocate memory");
                return Reflect.construct(target, args);
              },
            });
          }\n` + await response.text(),
        });
      };
      await context.route(worker, refuse);
      visit = await context.newPage();
      await visit.goto(notebookUrl, { waitUntil: "domcontentloaded" });
      const failedSaying = async (what: string) => {
        await visit.waitForFunction(
          () => {
            const panel = document.querySelector<HTMLElement>(
              ".yurt-snapshot-panel",
            );
            return panel?.dataset.state === "failed" &&
              panel.dataset.error !== undefined &&
              panel.innerText.includes("reload the page");
          },
          undefined,
          { timeout: 60_000 },
        ).catch(async () =>
          fail(
            `${what}: ${await visit.locator(".yurt-snapshot-panel")
              .innerText()}`,
          )
        );
      };
      await failedSaying("refused memory does not ask for a reload");
      await visit.locator('[data-jp-item-name="restart"] button').click();
      await visit.locator(".jp-Dialog .jp-mod-accept").click();
      await visit.waitForTimeout(3_000);
      await failedSaying("a Restart after refused memory");
      await visit.close();
      await context.unroute(worker, refuse);
      visit = await openNotebook();
      await cellSays(visit, "print('kept on', kept + 2)", "kept on 43");
      console.log("notebook snapshot e2e: refused memory cost no notebook");

      // Two tabs whose kernels start at the same moment (#550): one gets the
      // suspended notebook, and the other can neither replace nor clear it.
      await visit.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(visit, "suspended", 60_000);
      await visit.close();
      const held: (() => void)[] = [];
      const together = async (r: Route) => {
        await new Promise<void>((resolve) => {
          held.push(resolve);
          if (held.length === 2) held.forEach((start) => start());
        });
        await r.continue();
      };
      await context.route(worker, together);
      const tabs = await Promise.all([context.newPage(), context.newPage()]);
      await Promise.all(
        tabs.map((tab) =>
          tab.goto(notebookUrl, { waitUntil: "domcontentloaded" })
        ),
      );
      const states = await Promise.all(tabs.map(async (tab) => {
        const settled = await tab.waitForFunction(
          () => {
            const state = document.querySelector<HTMLElement>(
              ".yurt-snapshot-panel",
            )?.dataset.state;
            return state === "running" || state === "failed" ? state : false;
          },
          undefined,
          { timeout: 120_000 },
        );
        return await settled.jsonValue();
      }));
      await context.unroute(worker, together);
      if (states.toSorted().join() !== "failed,running") {
        fail(`two tabs opened together are: ${states.join(" and ")}`);
      }
      const first = tabs[states.indexOf("running")];
      const refused = tabs[states.indexOf("failed")];
      const restartRefused = async () => {
        await refused.bringToFront();
        await refused.locator('[data-jp-item-name="restart"] button').click();
        await refused.locator(".jp-Dialog .jp-mod-accept").click();
      };
      await first.bringToFront();
      await first.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(first, "suspended", 60_000);
      await restartRefused();
      // Longer than it waits for the first tab to go.
      await refused.waitForTimeout(7_000);
      const said = await refused.locator(".yurt-snapshot-panel").innerText();
      if (!said.includes("another tab")) {
        fail(`the second tab does not say why it is not started: ${said}`);
      }
      await first.bringToFront();
      await first.locator(".yurt-snapshot-resume").click();
      await waitForPanelState(first, "running", 60_000);
      await cellSays(first, "print('mine', kept + 3)", "mine 44");
      await first.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(first, "suspended", 60_000);
      await first.close();
      await restartRefused();
      await waitForPanelState(refused, "running", 120_000);
      await cellSays(
        refused,
        "print('handed over', kept + 4)",
        "handed over 45",
      );
      visit = refused;
      console.log("notebook snapshot e2e: two tabs opened together share none");

      // A resumed notebook runs what its image holds; a Restart starts the
      // release's interpreter, so its signature is checked first (#549).
      await visit.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(visit, "suspended", 60_000);
      await forgetVerified(visit);
      await visit.close();
      visit = await openNotebook();
      await cellSays(visit, "print('resumed', kept + 5)", "resumed 46");
      await restartRefusedThenAgain(visit);
      await cellSays(visit, "print('new', 'kept' in globals())", "new False");
      console.log("notebook snapshot e2e: a Restart verified its release");
      await visit.evaluate(() =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("yurt-snapshot-demo");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction("images", "readwrite");
            tx.objectStore("images").clear();
            tx.oncomplete = () => resolve(open.result.close());
            tx.onerror = () => reject(tx.error);
          };
        })
      );
      await visit.close();
      console.log("notebook snapshot e2e: a failed start was tried again");
      scenesRun++;
    }

    let page = await openNotebook();
    /** A cell's error shows before the cell ends, and JupyterLite drops,
     * without a word, a cell already waiting when one ends in an error. */
    const cellEnds = (cell: number) =>
      page.waitForFunction(
        (cell) =>
          !document.querySelectorAll(".jp-CodeCell")[cell]
            ?.querySelector(".jp-InputPrompt")?.textContent?.includes("*"),
        cell,
      );

    if (runs("start")) {
      // A shell command, suspended while it runs, finishes once resumed.
      const second = () => page.locator(".jp-CodeCell").nth(1);
      await second().locator(".cm-content").fill(
        "import subprocess; subprocess.run('for i in 1 2 3 4 5 6; do echo tick $i; sleep 1; done; uname', shell=True, capture_output=True, text=True).stdout",
      );
      await page.keyboard.press("Shift+Enter");
      await page.waitForTimeout(2_000);
      await page.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(page, "suspended", 60_000);
      await page.locator(".yurt-snapshot-resume").click();
      await waitForPanelState(page, "running", 60_000);
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".jp-CodeCell")[1]?.querySelector(
            ".jp-OutputArea",
          )?.textContent?.includes(
            "tick 1\\ntick 2\\ntick 3\\ntick 4\\ntick 5\\ntick 6\\nLinux",
          ) === true,
        undefined,
        { timeout: 60_000 },
      ).catch(async () =>
        fail(
          `the shell command did not finish after a resume: ${await second()
            .innerText()} (panel: ${await page.locator(".yurt-snapshot-panel")
            .innerText()})`,
        )
      );
      console.log(
        "notebook snapshot e2e: a shell command finished after suspend and resume",
      );

      // Run the primes cell.
      await page.locator(".jp-CodeCell").first().click();
      await page.keyboard.press("Shift+Enter");
      await primesAtLeast(page, 5, 120_000);

      // The first periodic seal adds a line to the panel; Suspend must not move
      // from under the pointer for it.
      const suspendBox = () =>
        page.locator(".yurt-snapshot-suspend").boundingBox();
      const boxBefore = await suspendBox();

      // Close the tab once a periodic seal has landed; reopen the notebook:
      // the sandbox is restored from that seal, the plugin re-runs the cell
      // the guest never stopped running, and it continues -- numbering
      // unbroken, the primes printed before the seal shown again first.
      // One sealed since: the shell cell's own seals do not hold this cell.
      const running = Date.now();
      await page.waitForFunction(
        (since) =>
          Number(
            document.querySelector<HTMLElement>(".yurt-snapshot-panel")?.dataset
              .sealedAt,
          ) > since,
        running,
        { timeout: 60_000 },
      );
      const boxAfter = await suspendBox();
      if (JSON.stringify(boxBefore) !== JSON.stringify(boxAfter)) {
        fail(
          `the Suspend button moved: ${JSON.stringify(boxBefore)} to ${
            JSON.stringify(boxAfter)
          }`,
        );
      }
      const atClose = await primesPrinted(page);
      await page.close();
      console.log(
        `notebook snapshot e2e: tab closed at prime #${atClose.at(-1)}`,
      );
      page = await openNotebook();
      await page.waitForFunction(
        () =>
          document.querySelector(".yurt-snapshot-state")?.textContent?.includes(
            "resumed from",
          ) === true,
        undefined,
        { timeout: 60_000 },
      );
      await primesAtLeast(page, atClose.length + 3, 120_000);
      const afterReopen = await primesPrinted(page);
      if (
        afterReopen.join(",") !== afterReopen.map((_, i) => i + 1).join(",")
      ) {
        fail(`the primes are not consecutive after reopening: ${afterReopen}`);
      }
      console.log(
        `notebook snapshot e2e: reopened and reached prime #${
          afterReopen.at(-1)
        } with no button pressed`,
      );

      // Suspend: sealed and torn down; the cell's output stops growing.
      await page.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(page, "suspended", 60_000);
      const atSuspend = await primesPrinted(page);
      await page.waitForTimeout(3_000);
      const whileSuspended = await primesPrinted(page);
      if (whileSuspended.length !== atSuspend.length) {
        fail("the cell kept printing while the sandbox was suspended");
      }
      console.log(
        `notebook snapshot e2e: suspended at prime #${atSuspend.at(-1)}`,
      );

      // Resume: the same cell continues, numbering unbroken.
      await page.locator(".yurt-snapshot-resume").click();
      await waitForPanelState(page, "running", 120_000);
      await page.waitForFunction(
        (before) =>
          (document.querySelectorAll(".jp-CodeCell")[0]?.querySelector(
            ".jp-OutputArea",
          )?.textContent?.match(/prime #/g)?.length ?? 0) >= before + 3,
        atSuspend.length,
        { timeout: 120_000 },
      );
      const afterResume = await primesPrinted(page);
      const expected = afterResume.map((_, i) => i + 1);
      if (afterResume.join(",") !== expected.join(",")) {
        fail(`the primes are not consecutive after resume: ${afterResume}`);
      }
      console.log(
        `notebook snapshot e2e: resumed and reached prime #${
          afterResume.at(-1)
        }`,
      );

      // Interrupt ends the cell; the variables survived the round trip.
      await page.locator('[data-jp-item-name="interrupt"] button').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".jp-CodeCell")[0]?.querySelector(
            ".jp-OutputArea",
          )?.textContent?.includes("KeyboardInterrupt") === true,
        undefined,
        { timeout: 60_000 },
      ).catch(async () =>
        fail(`no KeyboardInterrupt: ${await page.locator("body").innerText()}`)
      );
      await cellEnds(0);
      const total = (await primesPrinted(page)).length;
      // Each Suspend above saved what that cell held then.
      await second().locator(".cm-content").fill("len(primes), primes[-3:]");
      await page.keyboard.press("Shift+Enter");
      await page.waitForFunction(
        (count) =>
          document.querySelectorAll(".jp-CodeCell")[1]?.querySelector(
            ".jp-OutputArea",
          )?.textContent?.includes(`(${count}, [`) === true,
        total,
        { timeout: 60_000 },
      ).catch(async () =>
        fail(
          `${total} primes were printed; the next cell: ${await second()
            .innerText()}`,
        )
      );
      console.log(
        "notebook snapshot e2e: state survived suspend, resume and interrupt",
      );

      // Suspend pressed while a periodic seal waits on a cell that computes in
      // silence. The seals come 10 s after the cell starts, so the cell sleeps
      // up to that and then computes; its end asks for one more seal, and the
      // Suspend must still land.
      await page.locator(".jp-CodeCell").nth(1).locator(".cm-content").fill(
        "import time; time.sleep(9.5); sum(i * i for i in range(40_000_000))",
      );
      await page.keyboard.press("Shift+Enter");
      await page.waitForTimeout(10_500);
      await page.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(page, "suspended", 60_000).catch(async () =>
        fail(
          `a Suspend during a silent cell was dropped (panel: ${await page
            .locator(".yurt-snapshot-panel").innerText()})`,
        )
      );
      await page.locator(".yurt-snapshot-resume").click();
      await waitForPanelState(page, "running", 60_000);
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".jp-CodeCell")[1]?.querySelector(
            ".jp-OutputArea",
          )?.textContent?.includes("21333332533333340000000") === true,
        undefined,
        { timeout: 120_000 },
      );
      console.log("notebook snapshot e2e: suspended during a silent cell");

      // Restart while a Suspend waits: the Suspend is dropped with the guest it
      // was for, and the restarted kernel runs cells.
      await second().locator(".cm-content").fill(
        "sum(i * i for i in range(2_000_000_000))",
      );
      await page.keyboard.press("Shift+Enter");
      await page.waitForTimeout(1_000);
      await page.locator(".yurt-snapshot-suspend").click();
      await page.waitForTimeout(500);
      await page.locator('[data-jp-item-name="restart"] button').click();
      await page.locator(".jp-Dialog .jp-mod-accept").click();
      await waitForPanelState(page, "running", 60_000);
      await second().locator(".cm-content").fill("print('restarted', 6 * 7)");
      await page.keyboard.press("Shift+Enter");
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".jp-CodeCell")[1]?.querySelector(
            ".jp-OutputArea",
          )?.textContent?.includes("restarted 42") === true,
        undefined,
        { timeout: 40_000 },
      ).catch(async () =>
        fail(
          `no cell runs after a restart during a Suspend (panel: ${await page
            .locator(".yurt-snapshot-panel").innerText()})`,
        )
      );
      await waitForPanelState(page, "running", 1_000);
      console.log("notebook snapshot e2e: restarted while a Suspend waited");
      scenesRun++;
    }

    // The panel while suspended, resumed and restarted (#541).
    const cellTwo = () => page.locator(".jp-CodeCell").nth(1);
    const panelButton = (which: "suspend" | "resume") =>
      page.locator(`.yurt-snapshot-${which}`);
    const suspendNow = async () => {
      await panelButton("suspend").click();
      await waitForPanelState(page, "suspended", 60_000);
    };
    const restartNow = async () => {
      await page.locator('[data-jp-item-name="restart"] button').click();
      await page.locator(".jp-Dialog .jp-mod-accept").click();
    };
    const runSecond = async (code: string) => {
      await cellTwo().locator(".cm-content").fill(code);
      await page.keyboard.press("Shift+Enter");
    };
    const secondPrints = (text: string, what: string) =>
      page.waitForFunction(
        (want) =>
          document.querySelectorAll(".jp-CodeCell")[1]?.querySelector(
            ".jp-OutputArea",
          )?.textContent?.includes(want) === true,
        text,
        { timeout: 40_000 },
      ).catch(async () =>
        fail(
          `${what} (output: ${await cellTwo().locator(".jp-OutputArea")
            .first().innerText()}; panel: ${await page.locator(
              ".yurt-snapshot-panel",
            ).innerText()})`,
        )
      );
    const secondEnds = () =>
      page.waitForFunction(
        () =>
          /\[\d+\]/.test(
            document.querySelectorAll(".jp-CodeCell")[1]?.querySelector(
              ".jp-InputPrompt",
            )?.textContent ?? "",
          ),
        undefined,
        { timeout: 40_000 },
      );
    const panelSays = (text: string) =>
      page.waitForFunction(
        (want) =>
          document.querySelector(".yurt-snapshot-status")?.textContent
            ?.includes(want) === true,
        text,
        { timeout: 60_000 },
      ).catch(async () =>
        fail(
          `the panel does not say "${text}" (panel: ${await page.locator(
            ".yurt-snapshot-panel",
          ).innerText()})`,
        )
      );

    const suspendedCell = async () => {
      await runSecond("kept = 41; print('kept is', kept)");
      await secondPrints("kept is 41", "the cell before the Suspend");
      await suspendNow();
      await runSecond("print('ran after', kept + 1)");
      await page.waitForTimeout(500);
      await panelButton("resume").click();
      await secondPrints(
        "ran after 42",
        "a cell run while suspended did not run after Resume",
      );
      console.log("notebook snapshot e2e: a cell run while suspended ran");
    };

    // Suspend saves the notebook too: the tab closed right after, without a
    // Save, the outputs are there when it is opened again, each once.
    const suspendSaves = async () => {
      const suspendAndReopen = async () => {
        await suspendNow();
        const said = await page.locator(".yurt-snapshot-state")
          .getByText("the notebook was saved").waitFor({ timeout: 10_000 })
          .then(() => true, () => false);
        await page.close();
        page = await openNotebook();
        return said;
      };
      const output = (cell: number) =>
        page.locator(".jp-CodeCell").nth(cell).locator(".jp-OutputArea")
          .first().innerText();
      await runSecond(
        `kept = 41
print("kept is", kept)
display({"image/svg+xml": "<svg><text>a plot</text></svg>", "text/plain": "a plot"}, raw=True)`,
      );
      await secondPrints("kept is 41", "the cell before the Suspend");
      await secondEnds();
      const plot = () =>
        cellTwo().locator(".jp-OutputArea-output").nth(1).count();
      if (await plot() !== 1) fail("the cell shows no plot");
      const said = await suspendAndReopen();
      if (!(await output(1)).includes("kept is 41") || await plot() !== 1) {
        fail(
          `a finished cell's output is gone after a Suspend: ${await output(
            1,
          )}`,
        );
      }
      if (!said) fail("the panel does not say that the notebook was saved");
      await runSecond("print('still', kept)");
      await secondPrints("still 41", "Python did not come back");

      // A cell in progress, and one whose text was changed since it started.
      const running = () => page.locator(".jp-CodeCell").nth(2);
      const code = `import time
for i in range(40): print("step", i, flush=True); time.sleep(0.25)
print("cell " + "ended")`;
      for (const edit of ["", "\n# edited"]) {
        await running().locator(".cm-content").fill(code);
        await page.keyboard.press("Shift+Enter");
        await running().getByText(/step 8\b/).first().waitFor({
          timeout: 40_000,
        });
        if (edit !== "") {
          await running().locator(".cm-content").fill(code + edit);
        }
        await suspendAndReopen();
        await running().getByText("cell ended").first().waitFor({
          timeout: 60_000,
        }).catch(async () =>
          fail(
            `a cell in progress${
              edit && ", edited,"
            } did not go on: ${await output(
              2,
            )} (panel: ${await page.locator(".yurt-snapshot-panel")
              .innerText()})`,
          )
        );
        const steps = [...(await output(2)).matchAll(/step (\d+)/g)]
          .map((m) => Number(m[1]));
        if (steps.join() !== Array.from({ length: 40 }, (_, i) => i).join()) {
          fail(`a cell in progress shows after a Suspend: ${steps}`);
        }
        if (!(await output(1)).includes("still 41")) {
          fail("the cell above the one in progress lost its output");
        }
        const source = await running().locator(".cm-content").innerText();
        if (source.includes("# edited") !== (edit !== "")) {
          fail(`the edit of the cell in progress was lost: ${source}`);
        }
      }
      console.log("notebook snapshot e2e: Suspend saved the notebook");
    };

    // The browser does not store the document: the Suspend holds all the same.
    const notebookNotSaved = async () => {
      await page.evaluate(() => {
        const proto = IDBObjectStore.prototype;
        const put = proto.put;
        proto.put = function (...args) {
          if (this.name === "files") {
            throw new DOMException("no room", "QuotaExceededError");
          }
          return put.apply(this, args);
        };
        Object.assign(globalThis, { storeAgain: () => proto.put = put });
      });
      await runSecond("print('unsaved', 6 * 7)");
      await secondPrints("unsaved 42", "the cell before the failed save");
      await suspendNow();
      const state = page.locator(".yurt-snapshot-state");
      await state.getByText("was not saved").waitFor({ timeout: 10_000 })
        .catch(async () =>
          fail(`the panel after a failed save: ${await state.innerText()}`)
        );
      // JupyterLab's own word of it: once, not for each save.
      await page.locator(".jp-Dialog-footer button").click();
      await page.waitForTimeout(500);
      if (await page.locator(".jp-Dialog").count() !== 0) {
        fail("a failed save is reported twice");
      }
      await page.evaluate(() =>
        (globalThis as unknown as { storeAgain(): void }).storeAgain()
      );
      await panelButton("resume").click();
      await waitForPanelState(page, "running", 60_000);
      console.log("notebook snapshot e2e: suspended though the save failed");
    };

    // Interrupted while it waits for the Resume: it does not run then.
    const interruptedCell = async () => {
      // The cell before it has to end first, which is a little after its output:
      // until then JupyterLite keeps this one, and the interrupt is the other's.
      await secondEnds();
      await suspendNow();
      await runSecond("ran = 1; print('ran anyway')");
      await page.waitForTimeout(500);
      await interruptNow();
      await secondPrints(
        "KeyboardInterrupt",
        "a cell interrupted while suspended shows nothing",
      );
      await panelButton("resume").click();
      await waitForPanelState(page, "running", 60_000);
      await runSecond("print('it ran:', 'ran' in globals())");
      await secondPrints("it ran: False", "an interrupted cell ran on Resume");
      console.log("notebook snapshot e2e: an interrupted cell did not run");
    };

    // Run right behind the Suspend, so it reaches the worker while the image is
    // taken or stored (100 ms or so).
    const cellDuringSuspend = async () => {
      await cellTwo().locator(".cm-content").fill(
        "print('sent during', 6 * 7)",
      );
      await page.evaluate(() =>
        document.querySelector<HTMLButtonElement>(".yurt-snapshot-suspend")!
          .click()
      );
      await page.keyboard.press("Shift+Enter");
      await waitForPanelState(page, "suspended", 60_000);
      await panelButton("resume").click();
      await secondPrints(
        "sent during 42",
        "a cell sent during a Suspend was lost",
      );
      console.log("notebook snapshot e2e: a cell sent during a Suspend ran");
    };

    const failedResume = async () => {
      await suspendNow();
      const moveImage = (from: string, to: string, later = 0) =>
        page.evaluate(
          ([from, to, later]) =>
            new Promise<void>((resolve, reject) => {
              const open = indexedDB.open("yurt-snapshot-demo", 1);
              open.onerror = () => reject(open.error);
              open.onsuccess = () => {
                const tx = open.result.transaction("images", "readwrite");
                const images = tx.objectStore("images");
                const found = images.get(from);
                found.onsuccess = () => {
                  found.result.sealedAt += later;
                  images.put(found.result, to);
                  images.delete(from);
                };
                tx.oncomplete = () => {
                  open.result.close();
                  resolve();
                };
                tx.onerror = () => reject(tx.error);
              };
            }),
          [from, to, later] as const,
        );
      const own = notebookKey("suspend-resume.ipynb");
      await moveImage(own, "aside");
      await panelButton("resume").click();
      await panelSays("not resumed");
      // Sealed at another moment: another tab's.
      await moveImage("aside", own, 1);
      await panelButton("resume").click();
      await panelSays("another tab");
      await moveImage(own, "aside", -1);
      await moveImage("aside", own);
      // Two clicks before the panel can disable the button: one Resume.
      const resumes = await page.evaluate(async () => {
        const panel = document.querySelector<HTMLElement>(
          ".yurt-snapshot-panel",
        )!;
        const resume = document.querySelector<HTMLButtonElement>(
          ".yurt-snapshot-resume",
        )!;
        if (resume.disabled) return -1;
        let resumes = 0;
        const seen = new MutationObserver(() => {
          if (panel.dataset.state === "resuming") resumes++;
        });
        seen.observe(panel, { attributeFilter: ["data-state"] });
        resume.click();
        resume.click();
        const wait = (ms: number) =>
          new Promise((resolve) => setTimeout(resolve, ms));
        for (let i = 0; i < 600 && panel.dataset.state !== "running"; i++) {
          await wait(100);
        }
        // A second Resume would show by now.
        await wait(1_500);
        seen.disconnect();
        return resumes;
      });
      if (resumes === -1) fail("a failed Resume cannot be tried again");
      if (resumes !== 1) fail(`two Resume clicks resumed ${resumes} times`);
      await runSecond("print('resumed once', 6 * 7)");
      await secondPrints("resumed once 42", "no cell runs after the Resume");
      console.log(
        "notebook snapshot e2e: a failed Resume was tried again, once",
      );
    };

    // Loading a compiled module, even one that fails to import, grows the
    // process's function table, which no image carries. The panel says so in
    // words a visitor can act on, and what it says to do works.
    const refusedAfterImport = async () => {
      await runSecond(
        `import base64, sys
open("/tmp/broken.so", "wb").write(base64.b64decode("${BROKEN_SO}"))
sys.path.insert(0, "/tmp")
try:
    import broken
except ImportError as e:
    print("import failed:", type(e).__name__)`,
      );
      await secondPrints("import failed", "the broken module's import");
      await cellEnds(1);
      await panelButton("suspend").click();
      await panelSays("not suspended: this Python");
      const said = await page.locator(".yurt-snapshot-status").innerText();
      if (!/compiled module/.test(said) || /pid|sealable|table/.test(said)) {
        fail(`a Suspend after a failed import says: ${said}`);
      }
      await restartNow();
      await waitForPanelState(page, "booting", 10_000);
      await waitForPanelState(page, "running", 120_000);
      await runSecond("print('after', 6 * 7)");
      await secondPrints("after 42", "no cell runs after the Restart");
      await suspendNow();
      await panelButton("resume").click();
      await waitForPanelState(page, "running", 60_000);
      console.log(`notebook snapshot e2e: after a failed import: ${said}`);
    };

    const restartSuspended = async () => {
      await runSecond("before = 1; print('set', before)");
      await secondPrints("set 1", "the cell before the Suspend");
      await suspendNow();
      await restartNow();
      // As long as a first start: this page may not have verified the release yet.
      await waitForPanelState(page, "running", 420_000).catch(() =>
        fail("a Restart while suspended never completes")
      );
      await runSecond("print('fresh', 'before' not in globals())");
      await secondPrints("fresh True", "no cell runs after the Restart");
      console.log("notebook snapshot e2e: restarted while suspended");
    };

    // The restart boots a kernel again; its image cannot be fetched at first.
    const failedRestart = async () => {
      await suspendNow();
      const images = "**/*.yurtimg*";
      await context.route(images, (r) => r.abort());
      await page.evaluate(() => caches.delete("yurt-playground-artifacts-v1"));
      await restartNow();
      await panelSays("restart failed");
      await context.unroute(images);
      await restartNow();
      await waitForPanelState(page, "running", 420_000).catch(() =>
        fail("a failed Restart cannot be tried again")
      );
      await runSecond("print('second try', 6 * 7)");
      await secondPrints("second try 42", "no cell runs after the Restart");
      console.log("notebook snapshot e2e: a failed restart was tried again");
    };

    const interruptNow = () =>
      page.locator('[data-jp-item-name="interrupt"] button').click();
    /** A cell in progress until it is interrupted. */
    const SLEEPS = "import time\nwhile True: time.sleep(0.2)";

    // Queued behind a cell in progress, then interrupted while suspended: it
    // does not run on Resume. JupyterLite sends the kernel one cell at a time,
    // so only a reopened notebook queues one: behind the cell it does not have.
    const interruptedQueue = async () => {
      await runSecond("import time\nfor _ in range(100): time.sleep(0.2)");
      await cellTwo().locator(".cm-content").click();
      await page.keyboard.press("Escape");
      await page.keyboard.type("dd");
      await page.waitForTimeout(1_000);
      await suspendNow();
      await page.close();
      page = await openNotebook();
      await runSecond("ran_queued = 1");
      await page.waitForTimeout(500);
      await suspendNow();
      await interruptNow();
      await page.waitForTimeout(500);
      await panelButton("resume").click();
      await waitForPanelState(page, "running", 60_000);
      await runSecond("print('queued ran:', 'ran_queued' in globals())");
      await secondPrints(
        "queued ran: False",
        "a queued cell interrupted while suspended ran on Resume",
      );
      console.log("notebook snapshot e2e: an interrupted queue did not run");
    };

    // The cell in progress is interrupted once it is back, and Python lives.
    const interruptedInProgress = async () => {
      await runSecond(SLEEPS);
      await page.waitForTimeout(1_000);
      await suspendNow();
      await interruptNow();
      await page.waitForTimeout(500);
      await panelButton("resume").click();
      await secondPrints(
        "KeyboardInterrupt",
        "an interrupt while suspended did not reach the cell in progress",
      );
      await cellEnds(1);
      await runSecond("print('still here', 6 * 7)");
      await secondPrints("still here 42", "no cell runs after the interrupt");
      console.log("notebook snapshot e2e: interrupted while suspended");
    };

    // A silent cell's next syscall is often the write of its own `done`: the
    // image is taken there, and the interrupt arrives after the cell's code.
    const interruptedAtItsEnd = async () => {
      await runSecond("x = 0\nfor i in range(6_000_000): x += i");
      await page.waitForTimeout(300);
      await suspendNow();
      await interruptNow();
      await page.waitForTimeout(500);
      await panelButton("resume").click();
      await waitForPanelState(page, "running", 60_000);
      await page.waitForTimeout(1_000);
      await runSecond("print('alive', 6 * 7)");
      await secondPrints(
        "alive 42",
        "an interrupt at a cell's end ended Python",
      );
      console.log("notebook snapshot e2e: interrupted at the end of a cell");
    };

    /** Suspend, and what the panel said on the way. `interrupt`: as soon as it
     * says the image is being stored, the image without the interrupt. */
    const suspendSaying = async (interrupt: boolean) => {
      const said = await page.locator(
        '[data-jp-item-name="interrupt"] button',
      ).evaluate((button, interrupt) =>
        new Promise<string[]>((resolve) => {
          const line = document.querySelector(".yurt-snapshot-state")!;
          const said: string[] = [];
          const seen = new MutationObserver(() => {
            const text = line.textContent!;
            said.push(text);
            if (interrupt && text.includes("storing")) {
              // What JupyterLab's toolbar buttons act on.
              button.dispatchEvent(
                new MouseEvent("mousedown", { bubbles: true, composed: true }),
              );
            }
            if (!text.startsWith("suspending")) {
              seen.disconnect();
              resolve(said);
            }
          });
          seen.observe(line, { childList: true });
          document.querySelector<HTMLButtonElement>(".yurt-snapshot-suspend")!
            .click();
        }), interrupt);
      await waitForPanelState(page, "suspended", 1_000);
      return said.join(" | ");
    };

    const interruptedWhileStored = async () => {
      await runSecond(SLEEPS);
      await page.waitForTimeout(1_000);
      const said = await suspendSaying(true);
      if (!/waiting for the cell.*storing/.test(said)) {
        fail(`the panel during a Suspend with a cell in progress: ${said}`);
      }
      await panelButton("resume").click();
      await secondPrints(
        "KeyboardInterrupt",
        "an interrupt while the image was stored was lost",
      );
      await cellEnds(1);
      const idle = await suspendSaying(false);
      if (/waiting for the cell/.test(idle) || !/storing/.test(idle)) {
        fail(`the panel during a Suspend with no cell: ${idle}`);
      }
      await panelButton("resume").click();
      await waitForPanelState(page, "running", 60_000);
      console.log("notebook snapshot e2e: interrupted while being stored");
    };

    // A cell that computes with NumPy arrays, its tab closed halfway: it goes
    // on from the arrays it had, to the result of a run without a break
    // (YurtOS/yurt-ports#509).
    const numpyReopened = async () => {
      // The star import takes every submodule NumPy offers.
      // A run from the top would give the same sum, but another `run`.
      const code = `import os, time
from numpy import *
import numpy as np
rng = np.random.default_rng(7)
a = rng.standard_normal((60, 60)); x = a
run = os.urandom(8).hex(); print("run", run)
for i in range(40):
    x = np.tanh(x @ a / 8) + np.linalg.inv(a + 90 * np.eye(60))
    print("step", i, flush=True); time.sleep(PAUSE)
f = np.abs(np.fft.fft(x.ravel()))
print("sum", repr(float(f.sum())), repr(float(np.sort(x, axis=None)[7])))
print(f"ended: {run}")`;
      const printed = async (what: RegExp) =>
        what.exec(
          await cellTwo().locator(".jp-OutputArea").first().innerText(),
        )?.[1] ?? fail(`the NumPy cell did not print ${what}`);
      const sum = () => printed(/sum (\S+ \S+)/);
      await runSecond(code.replace("PAUSE", "0"));
      await secondPrints("ended: ", "a cell that uses NumPy");
      const whole = await sum();
      await runSecond(code.replace("PAUSE", "0.25"));
      await secondPrints("step 8", "the NumPy cell");
      const run = await printed(/run (\w+)/);
      await suspendNow();
      if (/ended: \w/.test(await cellTwo().innerText())) {
        fail("the NumPy cell ended before the Suspend");
      }
      await page.close();
      page = await openNotebook();
      const state = await page.locator(".yurt-snapshot-panel").innerText();
      if (!state.includes("resumed from")) {
        fail(`the NumPy notebook, reopened, was not resumed: ${state}`);
      }
      await secondPrints("ended: ", "the NumPy cell, reopened,");
      if (await printed(/ended: (\w+)/) !== run) {
        fail("the NumPy cell ran again from the top after the reopen");
      }
      const text = await cellTwo().locator(".jp-OutputArea").first()
        .innerText();
      const steps = [...text.matchAll(/step (\d+)/g)].map((m) => Number(m[1]));
      if (steps.join() !== Array.from({ length: 40 }, (_, i) => i).join()) {
        fail(`the reopened NumPy cell's steps: ${steps}`);
      }
      if (await sum() !== whole) {
        fail(`NumPy gives ${await sum()} after a reopen, ${whole} without`);
      }
      console.log("notebook snapshot e2e: a NumPy cell went on after a reopen");
    };

    // A cell whose output is past 256 KB, then past what is kept, its tab
    // closed while it runs.
    const longOutputReopened = async () => {
      // How long it all takes is up to the machine: it fails once the output
      // stands still.
      const printsUpTo = async (text: string, what: string) => {
        const seen = await page.evaluateHandle(() => ({ length: -1, at: 0 }));
        const end = await page.waitForFunction(
          ({ text, seen }) => {
            const shown = document.querySelectorAll(".jp-CodeCell")[1]
              ?.querySelector(".jp-OutputArea")?.textContent ?? "";
            if (shown.includes(text)) return "printed";
            if (shown.length !== seen.length) {
              seen.length = shown.length;
              seen.at = performance.now();
            }
            return performance.now() - seen.at > 40_000 &&
              `stands still at: ${shown.slice(-200)}`;
          },
          { text, seen },
          { timeout: 180_000, polling: 250 },
        ).then((value) => value.jsonValue());
        if (end !== "printed") fail(`${what} ${end}`);
      };
      for (const lines of [10_000, 50_000]) {
        const code = `import time
for i in range(${lines}): print("line", i, "." * 80)
print("all " + "printed", flush=True)
for i in range(140): print("tick", i, flush=True); time.sleep(0.25)
print("cell " + "ended")`;
        await runSecond(code);
        await printsUpTo("all printed", "a cell with long output");
        await suspendNow();
        if ((await cellTwo().textContent())!.includes("cell ended")) {
          fail("the cell with long output ended before the Suspend");
        }
        await page.close();
        page = await openNotebook();
        await printsUpTo("cell ended", "the cell with long output, reopened");
        const text = await cellTwo().locator(".jp-OutputArea").first()
          .evaluate((area) => area.textContent!);
        const shown = [...text.matchAll(/line (\d+) \.{80}\n/g)]
          .map((m) => Number(m[1]));
        const missing = /oldest ([\d,]+) characters/.exec(text)?.[1];
        const first = shown[0];
        if (
          shown.length < 10_000 || shown.at(-1) !== lines - 1 ||
          shown.some((line, i) => line !== first + i) ||
          (lines === 10_000
            ? first !== 0 || missing !== undefined
            : first === 0 || missing === undefined)
        ) {
          fail(
            `of ${lines} lines the reopened notebook shows ${shown.length} ` +
              `from ${first}; missing: ${missing}`,
          );
        }
        console.log(
          `notebook snapshot e2e: ${shown.length} of ${lines} lines shown ` +
            `after a reopen; characters missing: ${missing ?? 0}`,
        );
      }
    };

    // More than the browser stores: it aborts the transaction.
    const tooBig = async () => {
      await runSecond("big = 1; print('big', big)");
      await secondPrints("big 1", "the cell before the refused Suspend");
      const { origin } = new URL(page.url());
      const devtools = await page.context().newCDPSession(page);
      await devtools.send("Storage.overrideQuotaForOrigin", {
        origin,
        quotaSize: 1 << 20,
      });
      // How long Chrome goes by the room it last saw.
      await page.waitForTimeout(31_000);
      await panelButton("suspend").click();
      await panelSays("not suspended");
      // The notebook may not fit either, and JupyterLab says so.
      await page.locator(".jp-Dialog-footer button").click({ timeout: 5_000 })
        .catch(() => {});
      await devtools.send("Storage.overrideQuotaForOrigin", { origin });
      await devtools.detach();
      console.log(
        `notebook snapshot e2e: too big to store: ${await page.locator(
          ".yurt-snapshot-status",
        ).innerText()}`,
      );
      await restartNow();
      await waitForPanelState(page, "running", 60_000).catch(() =>
        fail("a Restart after a failed store never completes")
      );
      await runSecond("print('small', 'big' not in globals())");
      await secondPrints("small True", "no cell runs after the Restart");
    };

    for (
      const scene of !runs("cells") ? [] : [
        suspendedCell,
        suspendSaves,
        notebookNotSaved,
        interruptedCell,
        interruptedQueue,
        interruptedInProgress,
        interruptedAtItsEnd,
        interruptedWhileStored,
        cellDuringSuspend,
        // The full image's pinned seal may have no NumPy.
        ...(slim ? [numpyReopened] : []),
        longOutputReopened,
        tooBig,
        failedResume,
        refusedAfterImport,
        restartSuspended,
        failedRestart,
      ]
    ) {
      await scene();
      scenesRun++;
    }

    // A newer release is published: a suspend made on the older one, whose
    // releases the repository still offers, resumes on the older one (#492).
    const next = Deno.env.get("PLAYGROUND_SLIM_REPO_NEXT");
    if (slim && runs("cells") && next !== undefined) {
      await page.locator(".jp-CodeCell").first().click();
      await page.keyboard.press("Shift+Enter");
      await primesAtLeast(page, 3, 120_000);
      await page.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(page, "suspended", 60_000);
      const before = await primesPrinted(page);
      const storedSet = (from: Page) =>
        from.evaluate(
          (key) =>
            new Promise<string | undefined>((resolve, reject) => {
              const open = indexedDB.open("yurt-snapshot-demo");
              open.onerror = () => reject(open.error);
              open.onsuccess = () => {
                const get = open.result.transaction("images")
                  .objectStore("images").get(key);
                get.onsuccess = () => {
                  open.result.close();
                  resolve(get.result?.pythonSet);
                };
                get.onerror = () => reject(get.error);
              };
            }),
          notebookKey("suspend-resume.ipynb"),
        );
      const setBefore = await storedSet(page);
      if (setBefore === undefined) fail("the suspend names no python-seal");
      await page.close();
      repo = next;
      page = await openNotebook();
      const text = await page.locator(".yurt-snapshot-panel").innerText();
      if (!/resumed from/.test(text)) {
        fail(
          `a suspend made on the older python-seal was not resumed: ${text}`,
        );
      }
      await primesAtLeast(page, before.length + 3, 120_000);
      const after = await primesPrinted(page);
      if (after.join(",") !== after.map((_, i) => i + 1).join(",")) {
        fail(`the primes are not consecutive on the older release: ${after}`);
      }
      console.log(
        `notebook snapshot e2e: a suspend made on the older release reached prime #${
          after.at(-1)
        } after a newer one was published`,
      );

      // Its release may have been withdrawn since, and never verify again: a
      // Restart after one that failed runs the newest.
      await forgetVerified(page);
      await restartRefusedThenAgain(page);
      await page.locator(".yurt-snapshot-suspend").click();
      await waitForPanelState(page, "suspended", 60_000);
      const setNow = await storedSet(page);
      if (setNow === setBefore) {
        fail(`a Restart after a failed one is still on ${setNow}`);
      }
      console.log(
        "notebook snapshot e2e: a Restart after a failed one moved to the newer release",
      );
    }
    if (scenesRun === 0) fail(`part ${part} ran no scene`);
  } finally {
    await browser.close();
    await server.shutdown();
  }
}
