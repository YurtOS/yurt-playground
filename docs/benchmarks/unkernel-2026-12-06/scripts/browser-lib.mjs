// Node scripts (not Deno), run as `node`: Deno lint rules do not apply.
// deno-lint-ignore-file
// Drives the Yurt playground and the Unkernel demo page in Playwright's
// Chromium the way a person does: open the page, wait for the shell prompt,
// type a line, read the terminal. Our own code; it runs Unkernel's public
// page and includes none of its code.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";

export const SYSTEMS = {
  yurt: {
    name: "yurt",
    url: process.env.YURT_PAGE ?? "http://127.0.0.1:4173/?start",
    input: ".xterm-helper-textarea",
  },
  unkernel: {
    name: "unkernel",
    url: process.env.UNKERNEL_PAGE ?? "https://unkernel.dev/",
    input: "#term textarea",
  },
};

/** The terminal's text, and whether the shell sits at a bare prompt. */
export function screen(kind) {
  if (kind === "yurt") {
    const rows = [...document.querySelectorAll(".xterm-rows > div")].map((r) =>
      r.textContent ?? ""
    );
    const running = /running/.test(
      document.querySelector("#status")?.textContent ?? "",
    );
    return {
      text: rows.join("\n"),
      ready: running && rows.some((r) => /^\$[\s ]*$/.test(r)),
    };
  }
  const text = document.getElementById("term")?.innerText ?? "";
  // The prompt is "~ ⇒ " on every Unkernel distro.
  return { text, ready: /⇒[\s ]*$/m.test(text) };
}

/** Resident MiB of the browser started with `tag`: all of its processes,
 * and the renderers alone (the page and its workers, wasm memory included). */
export function browserTreeMiB(tag) {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,command="], {
    encoding: "utf8",
  });
  const rows = out.split("\n").filter(Boolean).map((l) => {
    const [pid, ppid, rss, ...c] = l.trim().split(/\s+/);
    return { pid, ppid, rss: Number(rss), command: c.join(" ") };
  });
  const roots = new Set(
    rows.filter((r) =>
      r.command.includes(tag) && !r.command.includes("--type=")
    ).map((r) => r.pid),
  );
  let renderer = 0, all = 0;
  for (const r of rows) {
    if (roots.has(r.pid)) all += r.rss;
    else if (roots.has(r.ppid)) {
      all += r.rss;
      if (r.command.includes("--type=renderer")) renderer += r.rss;
    }
  }
  return { renderer: renderer / 1024, all: all / 1024 };
}

export async function launch(profileDir, tag) {
  return chromium.launchPersistentContext(profileDir, {
    headless: true,
    viewport: { width: 1280, height: 800 },
    args: [`--bench-tag=${tag}`],
  });
}

export async function waitReady(page, sys, timeoutMs = 600000) {
  await page.waitForFunction(
    (kind) => {
      // screen(), repeated: the pages' CSP forbids eval, so no shared helper.
      if (kind === "yurt") {
        const rows = [...document.querySelectorAll(".xterm-rows > div")].map((
          r,
        ) => r.textContent ?? "");
        const running = /running/.test(
          document.querySelector("#status")?.textContent ?? "",
        );
        return running && rows.some((r) => /^\$[\s\u00a0]*$/.test(r));
      }
      return /⇒[\s\u00a0]*$/m.test(
        document.getElementById("term")?.innerText ?? "",
      );
    },
    sys.name,
    { timeout: timeoutMs, polling: 25 },
  );
}

export async function screenText(page, sys) {
  return (await page.evaluate(screen, sys.name)).text;
}

/** Type `line` at the prompt and wait until the screen matches `done`. */
export async function typeLine(page, sys, line, done, timeoutMs) {
  await page.locator(sys.input).first().focus();
  await page.keyboard.insertText(line);
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    ([kind, src]) => {
      const text = kind === "yurt"
        ? [...document.querySelectorAll(".xterm-rows > div")].map((r) =>
          r.textContent ?? ""
        ).join("\n")
        : document.getElementById("term")?.innerText ?? "";
      return new RegExp(src, "m").test(text);
    },
    [sys.name, done.source],
    { timeout: timeoutMs, polling: 25 },
  );
  return screenText(page, sys);
}
