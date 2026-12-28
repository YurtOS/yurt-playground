/**
 * The page a self-hosted server serves (`build-static.ts --server`): its
 * packages come from `/packages/` on its own origin, against the image's
 * entry that `config/packages.json` names, and nothing else puts packages
 * in the sandbox. A server that cannot say which entry leaves a page that
 * works and installs nothing. The server is server/'s own, and the browser
 * signs in to it as a user does.
 *
 * Run: `deno run --allow-all tests/server_page_e2e.ts`; needs what the
 * static build needs, builds the server's site into dist/ and serves that.
 * The stub repository is empty, so nothing is downloaded; what `pkg` verifies is
 * tests/pkg_relay_boot_test.ts's.
 */
import type { Browser, Page } from "playwright";
import { launchBrowser } from "../scripts/browser.ts";
import { buildStaticSite } from "../scripts/build-static.ts";
import { PACKAGES_CONFIG_PATH } from "../src/package_repo.ts";
import { PKG_RELAY_URL } from "../src/packages.ts";
import { LAYER_CACHE } from "../src/python_layer.ts";
import { ISOLATION_HEADERS } from "../src/site_files.ts";
import { reachOf } from "../relay/policy.ts";
import { newCode } from "../server/config.ts";
import { createLog } from "../server/log.ts";
import { createServer } from "../server/server.ts";

const dist = new URL("../dist", import.meta.url);
const BOOT_MS = 180_000;

function expect(what: string, ok: boolean, got: unknown): void {
  if (!ok) throw new Error(`server page: ${what}; got ${JSON.stringify(got)}`);
  console.log(`ok: ${what}`);
}

/** JupyterLite's pages the home page links to, and all their Help menus may
 * offer: none of it leaves the server. */
const JUPYTER_PAGES = [
  "lab/index.html",
  "notebooks/index.html?path=welcome.ipynb",
];
const JUPYTER_HELP = [
  "Licenses",
  "Show Contextual Help",
  "Show Keyboard Shortcuts…",
  "Clear Browser Data",
];

/** A sandbox on a server whose packages are checked against the entry
 * `repoId` (undefined: it does not say which) and that has the operator's own
 * `image`, if any: what its terminal shows, `pkg`'s
 * configuration, what was asked of `/packages/`, the other hosts the page
 * asked, and the browser's caches. Its relay lets tabs reach a.example, which
 * is a server here. */
async function visit(browser: Browser, repoId?: string, image?: string) {
  const packages: string[] = [];
  const lines: string[] = [];
  // The server needs its address, which is known once it listens.
  const first = Promise.withResolvers<
    Awaited<ReturnType<typeof createServer>>
  >();
  let serving = first.promise;
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    async (request) => {
      const site = await serving;
      const { pathname } = new URL(request.url);
      const missing = new Response("not found", {
        status: 404,
        headers: ISOLATION_HEADERS,
      });
      if (repoId === undefined && pathname === `/${PACKAGES_CONFIG_PATH}`) {
        return missing;
      }
      if (pathname.startsWith("/packages/")) packages.push(pathname);
      return await site.handle(request);
    },
  );
  const web = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen: () => {} },
    (request) => new Response(`you asked ${request.headers.get("host")}`),
  );
  const origin = `http://127.0.0.1:${server.addr.port}`;
  const code = newCode();
  const start = (ports: string) =>
    createServer(
      {
        origin: new URL(origin),
        code,
        image,
        packagesRepoId: repoId ?? "official",
        relay: {
          allow: "a.example",
          reach: reachOf(ports, undefined, "a.example"),
        },
      },
      dist.pathname,
      {
        log: createLog((line) => lines.push(line)),
        network: {
          resolve: () => Promise.resolve(["93.184.216.34"]),
          connect: async () => {
            const { readable, writable } = await Deno.connect({
              port: web.addr.port,
            });
            return { readable, writable, close: () => {} };
          },
        },
      },
    );
  first.resolve(start("80"));
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const others: string[] = [];
    const watch = (page: Page) =>
      page.on("request", (request) => {
        const url = request.url();
        if (/^https?:/.test(url) && !url.startsWith(`${origin}/`)) {
          others.push(url);
        }
      });
    watch(page);
    // What the page asks its sandbox for.
    await page.addInitScript(() => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (
        this: Worker,
        // deno-lint-ignore no-explicit-any
        ...args: [any, any?]
      ) {
        if (args[0]?.type === "start" && "noJupyter" in args[0]) {
          (globalThis as unknown as { noJupyter: boolean }).noJupyter =
            args[0].noJupyter;
        }
        return post.apply(this, args);
      };
    });
    const signIn = async (page: Page) => {
      await page.goto(origin);
      await page.getByLabel("Access code").fill(code);
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.locator("#sidebar").waitFor();
    };
    await signIn(page);
    // #agent: the address of a section a server's page does not have.
    await page.goto(`${origin}/?start&snapshot=0#agent`, {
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
    const noJupyter = await page.evaluate(() =>
      (globalThis as unknown as { noJupyter?: boolean }).noJupyter
    );
    const [selected, image] = exec.stdout.split("image:\n");
    const caches = await page.evaluate(() => globalThis.caches.keys());
    // Every section the page offers, and what the checks add to it.
    const views: string[] = [];
    for (const button of await page.locator("[data-view-button]").all()) {
      if (!await button.isVisible()) continue;
      views.push(await button.getAttribute("data-view-button") ?? "");
      await button.click();
    }
    await page.locator('[data-view-button="about"]').click();
    await page.getByTestId("proof-toggle").click();
    await page.locator("#verify-files").click();
    await page.waitForFunction(() =>
      document.getElementById("verify-commit")?.textContent !== ""
    );
    const commit = await page.locator("#verify-commit").textContent();
    const summary = page.locator("[data-testid=verify-summary]");
    await summary.filter({ hasNotText: "…" }).waitFor();
    const checks = await summary.textContent();
    const links = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLAnchorElement>("a[href]")]
        .map((a) => a.href).filter((href) => !href.startsWith(location.origin))
    );
    // The full Jupyter pages' Help menus, whose items open what they name,
    // and what else in them led elsewhere: a file by its address, and the
    // Trust Notebook dialog's link.
    const help: string[] = [];
    const file: string[] = [];
    let trust = { text: "", links: -1 };
    for (const path of repoId === undefined ? [] : JUPYTER_PAGES) {
      const lab = await context.newPage();
      watch(lab);
      await lab.goto(`${origin}/jupyter/${path}`);
      await lab.locator(".lm-MenuBar-item", { hasText: "Help" }).click();
      // Last, and from a plugin that loads late.
      await lab.locator(".lm-Menu-itemLabel", { hasText: "Clear Browser Data" })
        .waitFor();
      help.push(
        ...(await lab.locator(".lm-Menu-itemLabel").allInnerTexts())
          .filter((label) => label !== ""),
      );
      await lab.keyboard.press("Escape");
      await lab.locator(".lm-MenuBar-item", { hasText: "File" }).click();
      const labels = lab.locator(".lm-Menu-itemLabel");
      await labels.filter({ hasText: "Trust Notebook" }).or(
        labels.filter({ hasText: "Open from Path" }),
      ).first().waitFor();
      file.push(...await labels.allInnerTexts());
      if (path.startsWith("notebooks/")) {
        await labels.filter({ hasText: "Trust Notebook" }).click();
        const dialog = lab.locator(".jp-Dialog-content");
        await dialog.waitFor();
        trust = {
          text: await dialog.innerText(),
          links: await dialog.locator("a[href]").count(),
        };
      }
      await lab.close();
    }
    // The sandbox's own programs, over the relay.
    await page.locator('[data-view-button="shell"]').click();
    const curl = (host: string) =>
      page.evaluate(
        (cmd) =>
          (globalThis as unknown as {
            yurt: { exec(cmd: string): Promise<{ stdout: string }> };
          }).yurt.exec(cmd).then(({ stdout }) => stdout),
        `curl -sS --max-time 20 http://${host}/ 2>&1`,
      );
    const network = { off: await curl("a.example"), on: "", other: "" };
    const toggle = page.getByTestId("network-toggle");
    await toggle.click();
    await toggle.filter({ hasText: "Network: on" }).waitFor();
    network.on = await curl("a.example");
    network.other = await curl("b.example");
    // Signing out in a tab of its own leaves the sandbox running, and its
    // programs starting.
    await page.locator('[data-view-button="shell"]').click();
    const jupyter = await page.locator("nav.interfaces").isVisible();
    const [away] = await Promise.all([
      context.waitForEvent("page"),
      page.getByTestId("sign-out").click(),
    ]);
    await away.getByRole("button", { name: "Sign out" }).click();
    await away.getByText("Signed out").waitFor();
    const signedOut = await page.evaluate(async () => ({
      status: (await fetch("/session")).status,
      ran: (await (globalThis as unknown as {
        yurt: { exec(cmd: string): Promise<{ stdout: string }> };
      }).yurt.exec(
        'for i in 1 2 3 4 5 6; do sleep 1 & p="$p $!"; done; for c in $p; do wait $c || exit 1; done; uname -s',
      ))
        .stdout,
    }));
    // What this tab says of its session, while others come and go.
    const sessions: Record<string, string | null> = {};
    if (repoId === "official") {
      const notice = page.getByTestId("server-session");
      const says = async (kind: string) => {
        await page.locator(`[data-notice=${kind}] a`).waitFor();
        return await notice.textContent();
      };
      sessions.out = await says("over");
      sessions.outCurl = await curl("a.example");
      await signIn(away);
      await notice.waitFor({ state: "detached" });
      sessions.inAgain = await curl("a.example");
      // A restart, and someone signs in before this tab asks for anything:
      // its token and the address it knows are the old session's.
      (await serving).stop();
      serving = start("80");
      await signIn(away);
      const told = page.waitForResponse((response) =>
        response.url() === `${origin}/session` && response.ok()
      );
      await curl("a.example");
      // Read by the page, which then tells the coordinator.
      await (await told).finished();
      sessions.restarted = await curl("a.example");
      sessions.restartedNotice = String(await notice.count());
      (await serving).stop();
      serving = start("80,81");
      // The coordinator's own request, and no connection.
      await page.evaluate(() =>
        (globalThis as unknown as {
          yurt: { exec(cmd: string): Promise<unknown> };
        }).yurt.exec("sudo pkg update; true")
      );
      sessions.over = await says("over");
      await signIn(away);
      sessions.settings = await says("settings");
      sessions.settingsCurl = await curl("a.example");
    }
    return {
      origin,
      sessions,
      network,
      record: lines.map((line) => JSON.parse(line)),
      jupyter,
      checks,
      signedOut,
      terminal,
      selected,
      image,
      packages,
      others,
      caches,
      views,
      commit,
      links,
      help,
      file,
      trust,
      noJupyter,
    };
  } finally {
    await context.close();
    await server.shutdown();
    await web.shutdown();
  }
}

if (import.meta.main) {
  // Names a commit, which Yurt's own page links to on GitHub.
  Deno.env.set("GITHUB_SHA", "0123456789abcdef");
  let browser: Browser | undefined;
  try {
    await buildStaticSite({ server: true });
    browser = await launchBrowser();
    const named = await visit(browser, "official");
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
    expect(
      "the page offers its shell, and nothing that needs another host",
      named.views.join() === "shell,about",
      named.views,
    );
    expect(
      "#agent starts the shell's sandbox, with its Jupyter",
      named.noJupyter === false,
      named.noJupyter,
    );
    expect(
      "a check's result names the commit",
      named.commit === "Built from commit 0123456789ab.",
      named.commit,
    );
    expect(
      "after signing out the server answers nothing, and the sandbox runs on",
      named.signedOut.status === 401 && named.signedOut.ran === "Linux\n",
      named.signedOut,
    );
    expect(
      "the network is off until it is turned on, and then reaches a listed name",
      !named.network.off.includes("you asked") &&
        named.network.on === "you asked a.example" &&
        !named.network.other.includes("you asked"),
      named.network,
    );
    const lookups = named.record.filter(({ event }) => event === "lookup")
      .map(({ name, allowed }) => `${name} ${allowed}`);
    expect(
      "the server records what the sandbox asked for",
      lookups.includes("a.example true") &&
        lookups.includes("b.example false") &&
        named.record.some(({ event, names, down }) =>
          event === "connection" && names.join() === "a.example" && down > 0
        ),
      named.record,
    );
    const { sessions } = named;
    expect(
      "a tab whose session ended says so, and goes on in the next one",
      !!sessions.out?.startsWith("You are signed out.") &&
        !sessions.outCurl?.includes("you asked") &&
        sessions.inAgain === "you asked a.example",
      sessions,
    );
    expect(
      "after a restart it goes on, and says when the settings are others",
      sessions.restarted === "you asked a.example" &&
        sessions.restartedNotice === "0" &&
        sessions.over === sessions.out &&
        !!sessions.settings?.includes("settings have changed") &&
        sessions.settingsCurl === "you asked a.example",
      sessions,
    );
    expect("no other host is asked", named.others.length === 0, named.others);
    expect("no other host is linked", named.links.length === 0, named.links);
    expect(
      "Notebook's and JupyterLab's Help menus open nothing elsewhere",
      named.help.length > 0 &&
        named.help.every((label) => JUPYTER_HELP.includes(label)),
      named.help,
    );
    expect(
      "JupyterLab offers no file from another address",
      named.file.includes("Open from Path…") &&
        !named.file.some((label) => label.includes("URL")),
      named.file,
    );
    expect(
      "the Trust Notebook dialog links nowhere",
      named.trust.text.includes("the Jupyter security documentation") &&
        named.trust.links === 0,
      named.trust,
    );
    expect(
      "no stored Python layer is read or kept",
      !named.caches.includes(LAYER_CACHE),
      named.caches,
    );

    const own = await visit(
      browser,
      undefined,
      new URL("../artifacts/playground.yurtimg", import.meta.url).pathname,
    );
    expect(
      "an own image starts, without what goes with the site's",
      own.views.join() === "shell,about" && !own.jupyter && named.jupyter,
      [own.views, own.jupyter, named.jupyter],
    );
    expect(
      "an own image: what the browser downloaded is what the server names",
      /^([1-9]\d*) of \1 files match/.test(own.checks ?? ""),
      own.checks,
    );

    for (const repoId of [undefined, "nobody"]) {
      const none = await visit(browser, repoId);
      const which = repoId ?? "no answer";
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
    await browser?.close();
    // Other scripts take dist/ for the hosted site.
    await Deno.remove(dist, { recursive: true }).catch(() => {});
  }
}
