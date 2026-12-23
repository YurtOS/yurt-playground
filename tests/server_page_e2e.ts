/**
 * The page a self-hosted server serves (`build-static.ts --server`): its
 * packages come from `/packages/` on its own origin, against the image's
 * entry that `config/packages.json` names, and nothing else puts packages
 * in the sandbox. A server that cannot say which entry leaves a page that
 * works and installs nothing.
 *
 * Run: `deno run --allow-all tests/server_page_e2e.ts`; needs the kernel
 * checkout and the pinned artifacts, like playground_e2e.ts. The stub
 * repository is empty, so nothing is downloaded; what `pkg` verifies is
 * tests/pkg_relay_boot_test.ts's.
 */
import type { Browser } from "playwright";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "../scripts/browser.ts";
import { ensureBundle } from "../scripts/serve.ts";
import { PACKAGES_CONFIG_PATH } from "../src/package_repo.ts";
import { PKG_RELAY_URL } from "../src/packages.ts";
import { LAYER_CACHE } from "../src/python_layer.ts";
import { handlePlaygroundRequest, ISOLATION_HEADERS } from "../src/serve.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const BOOT_MS = 180_000;

function expect(what: string, ok: boolean, got: unknown): void {
  if (!ok) throw new Error(`server page: ${what}; got ${JSON.stringify(got)}`);
  console.log(`ok: ${what}`);
}

/** A sandbox on a server that answers {@link PACKAGES_CONFIG_PATH} with
 * `config` (404 when undefined): what its terminal shows, `pkg`'s
 * configuration, what was asked of `/packages/`, the other hosts the page
 * asked, and the browser's caches. */
async function visit(browser: Browser, config: unknown) {
  const packages: string[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (request) => {
      const { pathname } = new URL(request.url);
      const missing = new Response("not found", {
        status: 404,
        headers: ISOLATION_HEADERS,
      });
      if (pathname === `/${PACKAGES_CONFIG_PATH}`) {
        return config === undefined
          ? missing
          : Response.json(config, { headers: ISOLATION_HEADERS });
      }
      if (pathname.startsWith("/packages/")) {
        packages.push(pathname);
        return missing;
      }
      return handlePlaygroundRequest(request);
    },
  );
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const others: string[] = [];
    page.on("request", (request) => {
      const url = request.url();
      if (/^https?:/.test(url) && !url.startsWith(`${origin}/`)) {
        others.push(url);
      }
    });
    await page.goto(`${origin}/?start&snapshot=0`, {
      waitUntil: "domcontentloaded",
    });
    const rows = "#term .xterm-rows > div";
    await page.waitForFunction(
      (rows) =>
        [...document.querySelectorAll(rows)]
          .some((row) => /\$\s*$/.test(row.textContent ?? "")),
      rows,
      { timeout: BOOT_MS },
    );
    const terminal = (await page.locator(rows).allTextContents()).join("\n")
      .replaceAll("\u00a0", " ");
    const exec = await page.evaluate(() =>
      (globalThis as unknown as {
        yurt: {
          exec(cmd: string, o: { timeoutMs: number }): Promise<
            { code: number | null; stdout: string; stderr: string }
          >;
        };
      }).yurt.exec(
        "cat /etc/yurt-pkg/trusted-repos.toml; echo image:; " +
          "cat /etc/yurt-pkg/trusted-repos.image.toml; sudo pkg update 2>&1; true",
        { timeoutMs: 60_000 },
      )
    );
    const [selected, image] = exec.stdout.split("image:\n");
    const caches = await page.evaluate(() => globalThis.caches.keys());
    return { origin, terminal, selected, image, packages, others, caches };
  } finally {
    await context.close();
    await server.shutdown();
  }
}

if (import.meta.main) {
  await ensureBundle(
    Deno.env.get("YURT_KERNEL_ROOT") ?? join(repoRoot, "../yurtos-kernel"),
    true,
  );
  const browser = await launchBrowser();
  try {
    const named = await visit(browser, { repoId: "official" });
    expect(
      "pkg has the named entry alone",
      named.selected.match(/^id = .*$/gm)?.join() === 'id = "official"',
      named.selected,
    );
    expect(
      "pkg and the page ask the page's own server",
      // pkg's own words: the page's catalog fetch is no proof of the relay.
      named.image.includes(
        `${PKG_RELAY_URL}index.json: ${named.origin}/packages/index.json: `,
      ) && named.packages.includes("/packages/index.json"),
      [named.image, named.packages],
    );
    expect("no other host is asked", named.others.length === 0, named.others);
    expect(
      "no stored Python layer is read or kept",
      !named.caches.includes(LAYER_CACHE),
      named.caches,
    );

    for (const config of [undefined, { repoId: "nobody" }]) {
      const none = await visit(browser, config);
      const which = JSON.stringify(config) ?? "no answer";
      expect(
        `${which}: a shell, and the terminal says why there are no packages`,
        none.terminal.includes("No packages: "),
        none.terminal,
      );
      expect(
        `${which}: pkg has no entry, and the image's file is kept`,
        none.selected === "" && none.image.includes("[[repo]]"),
        none,
      );
    }
  } finally {
    await browser.close();
  }
}
