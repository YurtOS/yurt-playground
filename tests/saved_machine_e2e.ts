/**
 * Save and Continue on the home page (src/saved_machine.ts): a machine saved in
 * the browser comes back on the next visit with its files, and without a new
 * one booting first; a new machine is still one click away; replacing a machine
 * saved elsewhere asks; and one the page cannot open says so, starts a new one
 * and stays saved. On the way, the page's keys and its failed network.
 *
 *   E2E_ENGINE=webkit deno run --allow-all tests/saved_machine_e2e.ts
 */
import { type Page, webkit } from "playwright";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../scripts/browser.ts";
import { ensureBundle } from "../scripts/serve.ts";
import { startPlaygroundServer } from "../src/serve.ts";
import { SAVED_MACHINE_DB } from "../src/saved_machine.ts";
import { withRelay } from "../src/csp.ts";
import {
  NETWORK_CONFIG_PATH,
  TURNSTILE_ORIGIN,
} from "../src/network_config.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const BOOT_MS = 300_000;

const running = (page: Page) =>
  page.waitForFunction(
    () =>
      (globalThis as unknown as { yurt?: { status: string } }).yurt?.status ===
        "running",
    undefined,
    { timeout: BOOT_MS },
  );

const exec = (page: Page, cmd: string) =>
  page.evaluate(
    (cmd) =>
      (globalThis as unknown as {
        yurt: { exec(cmd: string): Promise<{ stdout: string }> };
      }).yurt.exec(cmd).then(({ stdout }) => stdout.trim()),
    cmd,
  );

const jupyterReady = (page: Page) =>
  page.waitForFunction(
    () =>
      document.querySelector("[data-testid=notebook-status]")?.textContent ===
        "ready",
    undefined,
    { timeout: BOOT_MS },
  );

/** Record what the status line says, and what the worker sends it: a notice
 * can hide the worker's. For `addInitScript`, so it holds no reference. */
function recordStatus(): void {
  const said: string[] = [];
  (globalThis as unknown as { said: string[] }).said = said;
  globalThis.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener("message", ({ data }) => {
        if (data?.type === "status") said.push(`worker: ${data.text}`);
      });
    }
  };
  addEventListener("DOMContentLoaded", () => {
    const line = document.querySelector("#status")!;
    new MutationObserver(() => said.push(`page: ${line.textContent}`))
      .observe(line, { childList: true, characterData: true, subtree: true });
  });
}

/** What the terminal shows, without the empty rows under it. */
const terminalText = async (page: Page): Promise<string> =>
  (await page.locator("#term .xterm-rows").innerText()).trimEnd();

/** Press Save, and what the page says of it. */
async function save(page: Page): Promise<string> {
  await jupyterReady(page);
  return await pressSave(page);
}

/** The same without waiting for Jupyter first. */
async function pressSave(page: Page): Promise<string> {
  await page.evaluate(() =>
    delete document.documentElement.dataset.sandboxFileDone
  );
  await page.getByTestId("save-machine").click();
  await page.waitForFunction(
    () => document.documentElement.dataset.sandboxFileDone !== undefined,
    undefined,
    { timeout: BOOT_MS },
  );
  const done = JSON.parse(
    await page.evaluate(() =>
      document.documentElement.dataset.sandboxFileDone!
    ),
  );
  if (done.kept !== true || done.outcome !== "restored") {
    throw new Error(
      `Save: ${JSON.stringify(done)}: ${await page.locator("#status")
        .textContent()}`,
    );
  }
  return await page.locator("#status").textContent() ?? "";
}

/** Press Save where the page asks first, say no, and what it asked. The
 * dialog can open before the click is over, which then waits for its answer:
 * the answer must not wait for the click. */
async function declineSave(page: Page): Promise<string> {
  const [asked] = await Promise.all([
    page.waitForEvent("dialog").then(async (dialog) => {
      await dialog.dismiss();
      return dialog.message();
    }),
    page.getByTestId("save-machine").click(),
  ]);
  return asked;
}

function expect(what: string, ok: boolean, got?: unknown): void {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(got)}`);
  console.log(`saved machine e2e: ${what}`);
}

const RELAY = "https://relay.example";

/** Give `page` a relay that only this scene answers for: no request leaves. */
async function withFakeRelay(page: Page, url: string): Promise<void> {
  await page.route(`${url}/`, async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    const policy = headers["content-security-policy"];
    if (policy !== undefined) {
      headers["content-security-policy"] = withRelay(policy, RELAY);
    }
    await route.fulfill({ response, headers });
  });
  await page.route(
    `${url}/${NETWORK_CONFIG_PATH}`,
    (route) => route.fulfill({ json: { relay: RELAY, turnstileSiteKey: "k" } }),
  );
}

/** The keyboard runs the Python cell, and is not trapped in it. */
async function cellKeys(page: Page): Promise<void> {
  await jupyterReady(page);
  await page.getByTestId("tab-python").click();
  const input = page.getByTestId("notebook-input");
  const output = page.getByTestId("notebook-output");
  for (const [n, key] of ["Shift", "Control", "Meta"].entries()) {
    await input.fill(`print(${n} + 40)`);
    await input.press(`${key}+Enter`);
    await output.filter({ hasText: String(n + 40) }).waitFor({
      timeout: 60_000,
    });
    await jupyterDone(page);
    expect(
      `${key}+Enter runs the cell and adds no line`,
      await input.inputValue() === `print(${n} + 40)`,
      await input.inputValue(),
    );
  }
  await input.fill("a");
  await input.press("Enter");
  expect(
    "Enter makes a new line",
    await input.inputValue() === "a\n",
    await input.inputValue(),
  );
  await input.press("Tab");
  expect(
    "Tab leaves the cell",
    await input.evaluate((el) => document.activeElement !== el),
  );
}

/** Escape closes More from its button, and stays the terminal's there. */
async function escapeClosesMore(page: Page): Promise<void> {
  await page.getByTestId("tab-terminal").click();
  const more = page.getByTestId("more-toggle");
  const tools = page.getByTestId("more-tools");
  await more.click();
  await tools.waitFor({ state: "visible" });
  await page.locator("#term textarea").focus();
  await page.keyboard.press("Escape");
  expect("Escape in the terminal is the shell's", await tools.isVisible());
  await more.focus();
  await page.keyboard.press("Escape");
  expect("Escape on More closes it", await tools.isHidden());
  // Safari leaves a clicked button without the focus.
  await more.click();
  await more.evaluate((el) => el.blur());
  expect(
    "nothing has the focus",
    await page.evaluate(() => document.activeElement === document.body),
  );
  await page.keyboard.press("Escape");
  expect("Escape with the focus on nothing closes it", await tools.isHidden());
}

/** The cell that ran is over. */
const jupyterDone = (page: Page) =>
  page.locator("[data-testid=notebook-execute]:enabled").waitFor({
    timeout: 60_000,
  });

/** A network that could not connect says so, and Try again connects. */
async function failedNetwork(page: Page): Promise<void> {
  const cors = { "Access-Control-Allow-Origin": "*" };
  let script = false;
  await page.route(`${TURNSTILE_ORIGIN}/**`, (route) =>
    script
      ? route.fulfill({
        headers: cors,
        contentType: "text/javascript",
        body: "globalThis.turnstile = { remove() {}, render(_, o) { " +
          "setTimeout(() => o.callback('yes')); return 'w'; } };",
      })
      : route.abort());
  let relayUp = false;
  await page.route(
    `${RELAY}/**`,
    (route) =>
      relayUp
        ? route.fulfill({ headers: cors, json: { token: "t", ttl: 600 } })
        : route.fulfill({ headers: cors, status: 503, body: "busy" }),
  );
  const toggle = page.getByTestId("network-toggle");
  const failure = page.getByTestId("network-failure");
  const retry = page.getByTestId("network-retry");
  await toggle.click();
  await failure.filter({ hasText: "you are a person" }).waitFor({
    timeout: 20_000,
  });
  const said = (await toggle.textContent())?.trim();
  expect("a failed check is not on", said === "Network: not connected", said);
  script = true;
  await retry.click();
  await failure.filter({ hasText: "not answering" }).waitFor({
    timeout: 20_000,
  });
  expect("a busy relay is told apart from it", true);
  relayUp = true;
  await retry.press("Enter");
  await toggle.filter({ hasText: "Network: on" }).waitFor({ timeout: 20_000 });
  expect(
    "Try again connects, and the line goes",
    await failure.isHidden() &&
      await toggle.evaluate((el) => document.activeElement === el),
  );
  await toggle.click();
}

if (import.meta.main) {
  await ensureBundle(
    Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel"),
  );
  const engine = Deno.env.get("E2E_ENGINE") ?? "chrome";
  const server = startPlaygroundServer(0);
  const browser = engine === "webkit"
    ? await webkit.launch()
    : await launchBrowser();
  try {
    const context = await browser.newContext();
    const visit = async (prepare?: (page: Page) => Promise<void>) => {
      const page = await context.newPage();
      await prepare?.(page);
      page.on("pageerror", (error) => console.error("pageerror:", error));
      await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
      await page.locator("#start-sandbox:enabled").waitFor();
      return page;
    };

    // Nothing changed in it, and Jupyter is not up yet: Save waits for that.
    const eager = await (await browser.newContext()).newPage();
    await eager.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await eager.locator("#start-sandbox:enabled").click();
    await running(eager);
    await eager.getByTestId("save-machine").and(eager.locator(":enabled"))
      .waitFor();
    const early = await eager.getByTestId("notebook-status").textContent();
    const closing = eager.waitForEvent("dialog").then(async (dialog) => {
      const type = dialog.type();
      await dialog.dismiss();
      return type;
    });
    const pressed = pressSave(eager);
    await eager.locator("#status", { hasText: "keep this tab open" })
      .waitFor();
    const button = eager.getByTestId("save-machine");
    expect(
      "the button says so while it saves",
      (await button.textContent())?.trim() === "Saving…",
    );
    await eager.close({ runBeforeUnload: true });
    expect(
      "closing the tab before a Save is over asks first",
      await closing === "beforeunload",
    );
    const waited = await pressed;
    expect(
      "and is Save again after it",
      (await button.textContent())?.trim() === "Save",
    );
    expect(
      `Save pressed while Jupyter is at "${early}" is kept`,
      early !== "ready" && /saved in this browser/.test(waited),
      { early, waited },
    );
    await eager.reload({ waitUntil: "domcontentloaded" });
    await eager.getByTestId("continue-saved").waitFor();
    await eager.context().close();

    const first = await visit(async (page) => {
      await page.addInitScript(recordStatus);
      await withFakeRelay(page, server.url);
    });
    expect(
      "a first visit has one way in",
      await first.getByTestId("continue-saved").isHidden() &&
        (await first.getByTestId("start-sandbox").textContent())?.trim() ===
          "Start",
    );
    await first.getByTestId("start-sandbox").click();
    await running(first);
    await failedNetwork(first);
    await escapeClosesMore(first);
    await exec(first, "echo first > ~/mine.txt");
    await jupyterReady(first);
    // Stored is saved: the button does not wait for Jupyter to come back.
    const buttonBack = first.waitForFunction(() =>
      document.querySelector("#save-machine")!.textContent === "Saving…"
    ).then(() =>
      first.waitForFunction(
        () =>
          document.querySelector("#save-machine")!.textContent === "Save" &&
          (document.documentElement.dataset.sandboxFileDone ?? "not yet"),
        undefined,
        { timeout: BOOT_MS },
      )
    ).then((seen) => seen.jsonValue());
    await first.evaluate(() =>
      (globalThis as unknown as { said: string[] }).said.length = 0
    );
    const before = await terminalText(first);
    expect("the terminal has a prompt", /\$$/.test(before), before);
    const said = await pressSave(first);
    expect(
      "Save ends once the machine is stored",
      await buttonBack === "not yet",
      await buttonBack,
    );
    const words = await first.evaluate(() =>
      (globalThis as unknown as { said: string[] }).said
    );
    expect(
      "Save resumes, in the page's words and its worker's",
      words.some((word) => /^page: .*Resuming the machine/.test(word)) &&
        words.includes("worker: resuming the machine") &&
        !words.some((word) => /restoring/i.test(word)),
      words,
    );
    // The new shell's prompt can still be on its way.
    let after = await terminalText(first);
    for (let i = 0; i < 50 && after !== before; i++) {
      await first.waitForTimeout(100);
      after = await terminalText(first);
    }
    expect("Save leaves the terminal as it was", after === before, {
      before,
      after,
    });
    expect("Save says it is kept", /saved in this browser/.test(said), said);
    await running(first);
    expect(
      "the machine goes on after Save",
      await exec(first, "cat ~/mine.txt") === "first",
    );
    // Last: a cell that ran leaves its own status, not the `ready` Save awaits.
    await cellKeys(first);
    await first.close();

    const second = await visit();
    expect(
      "the next visit offers both",
      await second.getByTestId("continue-saved").isVisible() &&
        (await second.getByTestId("start-sandbox").textContent())?.trim() ===
          "New machine",
    );
    const started = Date.now();
    await second.getByTestId("continue-saved").click();
    const opened = await second.waitForFunction(() =>
      !document.querySelector<HTMLButtonElement>("#save-machine")!.disabled &&
      (document.documentElement.dataset.sandboxFileDone ?? "too early")
    );
    expect(
      "Save waits until Continue is over",
      /"action":"load"/.test(await opened.jsonValue() as string),
      await opened.jsonValue(),
    );
    await running(second);
    const back = Date.now() - started;
    expect(
      `Continue brings the files back, in ${back} ms`,
      await exec(second, "cat ~/mine.txt") === "first",
    );
    // Its own machine: saved again without a question.
    let asked = "";
    second.on("dialog", (dialog) => {
      asked = dialog.message();
      void dialog.accept();
    });
    await exec(second, "echo second > ~/mine.txt");
    await save(second);
    expect("saving the same machine asks nothing", asked === "", asked);
    await second.close();

    const third = await visit();
    await third.getByTestId("start-sandbox").click();
    await running(third);
    expect(
      "New machine is a new one",
      await exec(third, "cat ~/mine.txt 2>/dev/null || echo none") === "none",
    );
    const text = await declineSave(third);
    await third.locator("#save-machine:enabled").waitFor();
    expect("replacing another machine asks", /Replace/.test(text), text);
    // Damage the saved file, as a broken disk would.
    await third.evaluate(async (name) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const store = () =>
        db.transaction("machine", "readwrite").objectStore("machine");
      // deno-lint-ignore no-explicit-any
      const saved = await new Promise<any>((resolve) => {
        const get = store().get("saved");
        get.onsuccess = () => resolve(get.result);
      });
      const file = saved.file.slice(0, 100_000);
      await new Promise<void>((resolve) => {
        store().put({ ...saved, file }, "saved").onsuccess = () => resolve();
      });
      db.close();
    }, SAVED_MACHINE_DB);
    await third.close();

    const fourth = await visit();
    await fourth.getByTestId("continue-saved").click();
    await running(fourth);
    const screen = await fourth.locator("#term .xterm-rows").innerText();
    expect(
      "a damaged one says so and a new machine starts",
      /did not open/.test(screen) &&
        await exec(fourth, "echo works") === "works",
      screen,
    );
    // What runs is not the saved machine: replacing that one asks.
    await jupyterReady(fourth);
    const kept = await declineSave(fourth);
    expect(
      "the one that did not open is not replaced unasked",
      /Replace/.test(kept),
      kept,
    );
    await fourth.close();
  } finally {
    await browser.close();
    await server.shutdown();
  }
}
