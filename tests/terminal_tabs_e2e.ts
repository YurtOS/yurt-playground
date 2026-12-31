/**
 * The terminal's tabs on the home page (src/terminal_tabs.ts): a program in
 * one is seen from the other, typing goes to the one shown, and a tab goes
 * with Close, with the Delete key, with `exit` and with a Save, which
 * replaces the machine. Then the limit, and that "+" says why it is off.
 *
 *   E2E_ENGINE=webkit deno run --allow-all tests/terminal_tabs_e2e.ts
 *
 * runs it on an iPhone. E2E_SHOTS=dir keeps screenshots.
 */
import { devices, type Page } from "playwright";
import { webkit } from "./webkit_browser.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../scripts/browser.ts";
import { ensureBundle } from "../scripts/serve.ts";
import { startPlaygroundServer } from "../src/serve.ts";
import { MAX_TERMINALS } from "../src/terminal_tabs.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const BOOT_MS = 240_000;

const text = async (page: Page): Promise<string> =>
  (await page.locator("#term-wrap > :not([hidden]) .xterm-rows").innerText())
    .replaceAll("\u00a0", " ").trimEnd();

/** Until the shown terminal's text matches. */
async function see(page: Page, what: RegExp): Promise<string> {
  const end = Date.now() + 30_000;
  for (;;) {
    const got = await text(page);
    if (what.test(got)) return got;
    if (Date.now() > end) throw new Error(`no ${what} in:\n${got}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
/** Until the page has been drawn as it is now. */
const drawn = (page: Page): Promise<void> =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 2; frame++) {
      await new Promise(requestAnimationFrame);
    }
  });
/** Keys typed before the prompt are garbled (#298). */
const PROMPT = /[$#]$/;

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
  console.log(`ok: ${what}`);
}

if (import.meta.main) {
  await ensureBundle(
    Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel"),
  );
  const phone = Deno.env.get("E2E_ENGINE") === "webkit";
  const name = phone ? "phone" : "desktop";
  const max = phone ? MAX_TERMINALS.small : MAX_TERMINALS.desktop;
  const shots = Deno.env.get("E2E_SHOTS");
  const server = startPlaygroundServer(0);
  const browser = phone ? await webkit.launch() : await launchBrowser();
  const context = await browser.newContext(
    phone ? devices["iPhone 14"] : { viewport: { width: 1280, height: 860 } },
  );
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error("pageerror:", error));
  const shot = async (what: string) => {
    if (shots === undefined) return;
    await page.locator("#terminal").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(shots, `${name}-${what}.png`) });
  };
  const press = (id: string) =>
    phone ? page.getByTestId(id).tap() : page.getByTestId(id).click();
  const run = async (line: string) => {
    await page.keyboard.type(line, { delay: 20 });
    await page.keyboard.press("Enter");
  };
  const tabs = page.locator("#term-tabs [role=tab]");
  const labels = () => tabs.allInnerTexts();
  const open = async () => {
    await press("term-new");
    await see(page, PROMPT);
  };
  try {
    await page.goto(`${server.url}/?start`, { waitUntil: "domcontentloaded" });
    await page.locator("#term-new[aria-disabled=false]")
      .waitFor({ timeout: BOOT_MS });
    await see(page, PROMPT);
    check(await page.locator("#term-tabs").isHidden(), "one terminal, no tabs");
    await shot("1-tab");

    await run("echo first-$((40+2))");
    await see(page, /first-42/);
    await run("sleep 100");
    await open();
    check(await tabs.count() === 2, "+ opens a second tab");
    await run("ps");
    check(/sleep 100/.test(await see(page, /sleep 100/)), "ps sees sleep");
    check(!/first-42/.test(await text(page)), "each has its own text");

    await press("term-tab-1");
    check(/first-42/.test(await text(page)), "the first kept its text");
    await page.keyboard.press("Control+c");
    await see(page, PROMPT);
    await run("printf '\\033]10;#00ff00\\007'; echo to-one-$((1+1))");
    await see(page, /to-one-2/);
    await press("term-tab-2");
    check(!/to-one/.test(await text(page)), "typing goes to the one shown");

    // A zoom, or a move to another display, while the first is hidden.
    await drawn(page);
    await page.evaluate(() => {
      Object.defineProperty(globalThis, "devicePixelRatio", {
        value: devicePixelRatio + 1,
        configurable: true,
      });
      dispatchEvent(new Event("resize"));
    });
    await page.keyboard.press("Control+Shift+ArrowLeft");
    check(/to-one-2/.test(await text(page)), "Ctrl+Shift+arrow switches");
    await drawn(page);
    const first = await page.locator("#term .xterm-rows").evaluate((rows) => ({
      spacing: parseFloat((rows as HTMLElement).style.letterSpacing),
      color: getComputedStyle(rows).color,
    }));
    check(
      Math.abs(first.spacing) < 1,
      `a zoom leaves its letters: ${first.spacing}px`,
    );
    check(first.color === "rgb(0, 255, 0)", `and its color: ${first.color}`);
    await page.keyboard.press("Control+Shift+ArrowRight");

    await tabs.nth(1).focus();
    await page.keyboard.press("ArrowLeft");
    check(
      await tabs.nth(0).getAttribute("aria-selected") === "true" &&
        await tabs.nth(0).evaluate((el) => el === document.activeElement),
      "the arrows move between tabs",
    );
    await page.keyboard.press("End");
    await page.keyboard.press("Delete");
    check(await tabs.count() === 1, "Delete closes a tab");
    await page.keyboard.type("echo focus-$((4+5))\n", { delay: 20 });
    await see(page, /focus-9/);
    check(true, "and the keyboard is on the terminal left");

    await open();
    await run("exit");
    await page.locator("#term-tabs").waitFor({ state: "hidden" });
    check(await tabs.count() === 1, "exit closes a tab");

    await open();
    await run("sleep 200");
    await open();
    await shot("3-tabs");
    const wide = await page.evaluate(() =>
      document.documentElement.scrollWidth > innerWidth
    );
    check(!wide, "three tabs fit the page");
    await press("term-tab-4");
    await press("term-close");
    check(await tabs.count() === 2, `Close closes one: ${await labels()}`);
    await run("ps; echo listed-$((1+1))");
    const listed = await see(page, /listed-2/);
    check(!/sleep 200/.test(listed), "its program ended with it");

    while (await tabs.count() < max) await open();
    // Playwright waits on aria-disabled; a person's tap does not.
    await page.getByTestId("term-new").click({ force: true });
    const why = await page.getByTestId("term-tabs-note").innerText();
    check(
      await tabs.count() === max && why.startsWith(`${max} terminals`),
      `+ says: ${why}`,
    );
    await shot("limit");
    for (let left = max; left > 2; left--) await press("term-close");

    await tabs.nth(1).click();
    await run("echo second-$((5+5))");
    await see(page, /second-10/);
    await page.getByTestId("save-machine").and(page.locator(":enabled"))
      .waitFor({ timeout: BOOT_MS });
    await press("save-machine");
    await page.waitForFunction(
      () => document.documentElement.dataset.sandboxFileDone !== undefined,
      undefined,
      { timeout: BOOT_MS },
    );
    const done = await page.evaluate(() =>
      document.documentElement.dataset.sandboxFileDone
    );
    check(/"kept":true/.test(done!), `Save with two tabs: ${done}`);
    await page.locator("#term-new[aria-disabled=false]").waitFor();
    check(await tabs.count() === 2, "Save leaves both tabs");
    await press("term-tab-1");
    await run("echo first-again-$((3+4))");
    await see(page, /first-again-7/);

    await page.goto(server.url, { waitUntil: "domcontentloaded" });
    await press("continue-saved");
    await page.locator("#term-new[aria-disabled=false]")
      .waitFor({ timeout: BOOT_MS });
    await page.locator("#term-tabs").waitFor();
    check(await tabs.count() === 2, "Continue brings both tabs back");
    await see(page, /second-10/);
    check(
      await tabs.nth(1).getAttribute("aria-selected") === "true",
      "the one shown, with its text",
    );
    await run("echo again-$((3+4))");
    await see(page, /again-7/);
    await press("term-tab-1");
    check(/listed-2/.test(await text(page)), "the other has its own");
  } catch (error) {
    await shot("failed");
    throw error;
  } finally {
    await browser.close();
    await server.shutdown();
  }
  Deno.exit(0);
}
