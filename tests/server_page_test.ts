/**
 * The page a self-hosted server serves (`build-static.ts --server`): it
 * contacts and links to no other host, and says nothing of Yurt's own.
 */
import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { otherHosts, serverHtml } from "../scripts/lib/server_page.ts";
import {
  buildStaticSite,
  writeServerPages,
  writeSiteDocuments,
} from "../scripts/build-static.ts";
import { contentSecurityPolicy, cspSources } from "../src/csp.ts";
import { chooseEnv } from "../src/device.ts";

const PUBLIC = new URL("../public/", import.meta.url);

/** As JupyterLab's own script has it. */
const TRUST_LINK = 'b.createElement("a",{href:"https://jupyter-server.' +
  'readthedocs.io/en/stable/operators/security.html",target:"_blank",' +
  'rel:"noopener noreferrer"},"docs")';

Deno.test("server page: its policy admits its own origin only", () => {
  for (const allowEval of [false, true]) {
    const policy = contentSecurityPolicy({
      server: true,
      allowEval,
      // What another build would admit.
      webAnalytics: true,
      networkRelay: "https://relay.example",
    });
    assertEquals(cspSources(policy, "connect-src"), ["'self'"]);
    assertEquals(cspSources(policy, "frame-src"), ["'none'"]);
    assert(!/https?:/.test(policy), policy);
  }
});

Deno.test("server page: a server's build writes that policy, and pages with no other host", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for await (const entry of Deno.readDir(PUBLIC)) {
      if (!entry.name.endsWith(".html")) continue;
      await Deno.copyFile(new URL(entry.name, PUBLIC), `${dir}/${entry.name}`);
    }
    await Deno.mkdir(`${dir}/jupyter/build`, { recursive: true });
    await Deno.writeTextFile(`${dir}/jupyter/build/core.js`, TRUST_LINK);
    await Deno.copyFile(
      new URL("../jupyterlite/jupyter-lite.json", import.meta.url),
      `${dir}/jupyter/jupyter-lite.json`,
    );
    await writeServerPages(dir);
    await writeSiteDocuments(dir, "", true);
    // The plugins the site already turns off, for guest output, stay off.
    const { disabledExtensions } = JSON.parse(
      await Deno.readTextFile(`${dir}/jupyter/jupyter-lite.json`),
    )["jupyter-config-data"];
    for (
      const id of [
        "@jupyterlab/javascript-extension",
        "@jupyterlab/filebrowser-extension:open-url",
        "@jupyterlab/help-extension:resources",
      ]
    ) {
      assert(disabledExtensions.includes(id), id);
    }
    assert(!/https?:/.test(await Deno.readTextFile(`${dir}/_headers`)));
    assertEquals(
      await Deno.readTextFile(`${dir}/jupyter/build/core.js`),
      'b.createElement("a",{},"docs")',
    );
    // Without the link it knows, it cannot tell the dialog is clean.
    let said = "";
    await writeServerPages(dir).catch((error) => said = error.message);
    assertStringIncludes(said, "Trust Notebook link: found 0, not 1");
    const page = await Deno.readTextFile(`${dir}/index.html`);
    // Yurt's own hosts and relay are not this server's.
    for (
      const name of [
        "Cloudflare",
        "Hugging Face",
        "OpenRouter",
        "Yurt's relay",
        "Playwright",
        "desktop app",
        "og:image",
        'data-view-button="agent"',
      ]
    ) {
      assert(!page.includes(name), name);
    }
    // The owner's condition: the list of names is no barrier to a program
    // that is trying to send data out, and the page says so.
    assertStringIncludes(
      page.replace(/\s+/g, " "),
      "It does not stop a program that is trying to send data out.",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("server page: every element its scripts look up by id is still there", async () => {
  const page = serverHtml(
    await Deno.readTextFile(new URL("index.html", PUBLIC)),
  );
  const script = await Deno.readTextFile(
    new URL("../src/page.ts", import.meta.url),
  );
  const ids = [...script.matchAll(/byId\("([^"]+)"\)/g)].map((m) => m[1]);
  assert(ids.length > 20);
  for (const id of new Set([...ids, "verify-commit", "verify-files"])) {
    assertEquals(page.split(new RegExp(`\\sid="${id}"`)).length - 1, 1, id);
  }
});

Deno.test("server page: a part left open, or another host, is refused", async () => {
  assertEquals(
    serverHtml("a<!-- hosted -->b<!-- /hosted -->c<!-- server d /server -->"),
    "ac d ",
  );
  for (
    const bad of [
      "<!-- hosted -->b",
      "b<!-- /hosted -->",
      "<!-- server b",
      "b /server -->",
      // The next part's end must not stand in for a missing one.
      "<!-- hosted -->a KEEP <!-- hosted -->b<!-- /hosted -->",
      "<!-- server a KEEP <!-- server b /server -->",
      "<!--hosted-->b<!--/hosted-->",
      "<!-- hosted -->a<!-- server b /server --><!-- /hosted -->",
      "<!-- server a <!-- hosted -->b<!-- /hosted --> /server -->",
    ]
  ) {
    assertThrows(() => serverHtml(bad), Error, "unmatched");
  }
  assertEquals(
    otherHosts(
      `<a href="./x"><a href='https://a.example/'><img src=//b.example/i>` +
        `<a href="mailto:x@y"><meta content="0; url=https://c.example/">` +
        `<button formaction="https://d.example/">` +
        `<img srcset="./a 1x, https://e.example/b 2x">` +
        `<meta content="0.5;URL='https://f.example/'"><object data=//g.example>`,
    ),
    [
      "https://a.example/",
      "//b.example/i",
      "mailto:x@y",
      "https://c.example/",
      "https://d.example/",
      "https://e.example/b",
      "https://f.example/",
      "//g.example",
    ],
  );
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/jupyter/build`, { recursive: true });
    await Deno.writeTextFile(`${dir}/jupyter/build/core.js`, TRUST_LINK);
    await Deno.copyFile(
      new URL("../jupyterlite/jupyter-lite.json", import.meta.url),
      `${dir}/jupyter/jupyter-lite.json`,
    );
    // In any page of the site, JupyterLite's too.
    await Deno.mkdir(`${dir}/jupyter/lab`);
    await Deno.writeTextFile(
      `${dir}/jupyter/lab/x.html`,
      '<a href="https://a.example/">',
    );
    let said = "";
    await writeServerPages(dir).catch((error) => said = error.message);
    assertStringIncludes(said, "x.html names other hosts: https://a.example/");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("server page: ?env=playwright sets up Python and says so", () => {
  const { env, note } = chooseEnv("desktop", "playwright", { server: true });
  assertEquals(env, "python");
  assertStringIncludes(note!, "not offered here");
});

Deno.test("server page: every end mark in the page is needed", async () => {
  const html = await Deno.readTextFile(new URL("index.html", PUBLIC));
  const ends = [...html.matchAll(/<!-- \/hosted -->|\/server -->/g)];
  assert(ends.length > 20);
  for (const { index, 0: mark } of ends) {
    assertThrows(
      () => serverHtml(html.slice(0, index) + html.slice(index + mark.length)),
      Error,
      "unmatched",
      `without the end at ${index}`,
    );
  }
});

Deno.test("server page: a build given relay settings is refused, not told nothing", async () => {
  for (
    const name of ["PLAYGROUND_NETWORK_RELAY", "PLAYGROUND_NETWORK_PORTS"]
  ) {
    Deno.env.set(name, "443");
    try {
      let said = "";
      await buildStaticSite({ server: true }).catch((e) => said = e.message);
      assertStringIncludes(said, `unset ${name}`);
    } finally {
      Deno.env.delete(name);
    }
  }
});
