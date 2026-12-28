/**
 * The package repository a self-hosted page fetches from
 * (`PLAYGROUND_PACKAGE_REPO_URL`, src/package_repo.ts): validated at
 * build, admitted by the CSP, compiled into the bundles, and matched to
 * the image's own trusted-repos.toml entry, whose signing identity pkg
 * verifies against. Unset, everything stays as it was.
 */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PACKAGE_REPO_URL,
  loadPackageRepoId,
  packageRepoIdOf,
  packageRepoUrl,
  packageSources,
} from "../src/package_repo.ts";
import {
  archiveCacheName,
  browserTrustedRepos,
  ownTrustedRepos,
  PACKAGE_REPO_URL,
  PACKAGE_SOURCES,
  PKG_RELAY_URL,
  relayTrustedRepos,
  trustsRelay,
} from "../src/packages.ts";
import { packageRepoImports } from "../scripts/serve.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = (vars: Record<string, string>) => (name: string) => vars[name];
const MINE = "https://pkgs.corp.example/yurt/";

Deno.test("package repo: unset, the page uses YurtOS/yurt-packages from Cloudflare", () => {
  assertEquals(DEFAULT_PACKAGE_REPO_URL, "https://packages.yurtos.com/");
  assertEquals(packageRepoUrl(env({})), DEFAULT_PACKAGE_REPO_URL);
  assertEquals(
    packageRepoUrl(env({ PLAYGROUND_PACKAGE_REPO_URL: "" })),
    DEFAULT_PACKAGE_REPO_URL,
  );
  // The tests run without the variable: the module's value is the default,
  // and the CSP admits that host.
  assertEquals(PACKAGE_REPO_URL, DEFAULT_PACKAGE_REPO_URL);
  assertEquals(PACKAGE_SOURCES, ["https://packages.yurtos.com/"]);
  assertEquals(packageSources(DEFAULT_PACKAGE_REPO_URL), PACKAGE_SOURCES);
});

Deno.test("package repo: the variable names a directory over https, or http on localhost", () => {
  const url = (value: string) =>
    packageRepoUrl(env({ PLAYGROUND_PACKAGE_REPO_URL: value }));
  assertEquals(url(MINE), MINE);
  // A directory: the page appends the repository's file paths to it.
  assertEquals(url("https://pkgs.corp.example/yurt"), MINE);
  assertEquals(url("https://pkgs.corp.example"), "https://pkgs.corp.example/");
  assertEquals(
    url("http://localhost:8000/repo/"),
    "http://localhost:8000/repo/",
  );
  assertEquals(url("http://127.0.0.1:8000/"), "http://127.0.0.1:8000/");
  assertEquals(packageSources(MINE), [MINE]);
  for (
    const bad of [
      "pkgs.corp.example/yurt/",
      "not a url",
      "http://pkgs.corp.example/yurt/",
      "http://localhost.corp.example/",
      "ftp://pkgs.corp.example/",
      "file:///srv/repo/",
      "https://user:pass@pkgs.corp.example/",
      "https://pkgs.corp.example/yurt/?ref=main",
      "https://pkgs.corp.example/yurt/#x",
      "https://pkgs.corp.example/a;b/",
      "https://pkgs.corp.example/a,b/",
      "https://pkgs.corp.example/a'b/",
      // `*` is a CSP wildcard: these would admit every host, or a whole domain.
      "https://*/",
      "https://*.corp.example/yurt/",
      // A CSP host source cannot hold an IPv6 address.
      "http://[::1]:8000/",
    ]
  ) {
    assertThrows(() => url(bad), Error, "PLAYGROUND_PACKAGE_REPO_URL", bad);
  }
});

/** What `code` prints, run as the build runs: with the variable set. */
async function underBuild(code: string, value: string): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const { code: status, stdout, stderr } = await new Deno.Command(
    Deno.execPath(),
    {
      args: ["eval", "--quiet", code],
      cwd: repoRoot,
      env: { PLAYGROUND_PACKAGE_REPO_URL: value },
      stdout: "piped",
      stderr: "piped",
    },
  ).output();
  return {
    code: status,
    out: new TextDecoder().decode(stdout).trim(),
    err: new TextDecoder().decode(stderr),
  };
}

Deno.test("package repo: the build's CSP admits the configured repository, and a bad one stops the build", async () => {
  const csp = `
    import { contentSecurityPolicy, cspSources } from "./src/csp.ts";
    console.log(JSON.stringify([
      cspSources(contentSecurityPolicy(), "connect-src"),
      cspSources(contentSecurityPolicy({ sameOriginOnly: true }), "connect-src"),
    ]));`;
  const run = await underBuild(csp, MINE);
  assertEquals(run.code, 0, run.err);
  const [page, jupyter] = JSON.parse(run.out) as string[][];
  for (const sources of [page, jupyter]) {
    assert(sources.includes(MINE), sources.join(" "));
    assert(
      !sources.some((s) => s.includes("YurtOS/yurt-packages")),
      sources.join(" "),
    );
  }
  const bad = await underBuild(csp, "http://pkgs.corp.example/");
  assert(bad.code !== 0);
  assert(bad.err.includes("PLAYGROUND_PACKAGE_REPO_URL"), bad.err);
});

Deno.test("package repo: the bundles carry the configured repository, and nothing changes unset", async () => {
  assertEquals(await packageRepoImports(env({})), {});
  const imports = await packageRepoImports(
    env({ PLAYGROUND_PACKAGE_REPO_URL: MINE }),
  );
  const dir = await Deno.makeTempDir();
  try {
    const entry = join(dir, "entry.ts");
    await Deno.writeTextFile(
      entry,
      `import { PACKAGE_REPO_URL } from ${
        JSON.stringify(join(repoRoot, "src/packages.ts"))
      };\nconsole.log(PACKAGE_REPO_URL);\n`,
    );
    const map = join(dir, "import-map.json");
    await Deno.writeTextFile(map, JSON.stringify({ imports }));
    const out = join(dir, "out.js");
    const bundled = await new Deno.Command(Deno.execPath(), {
      args: ["bundle", "--quiet", "--import-map", map, entry, "-o", out],
      cwd: repoRoot,
      // The bundle must not read the variable itself: the browser cannot.
      env: { PLAYGROUND_PACKAGE_REPO_URL: "" },
      stderr: "piped",
    }).output();
    assertEquals(
      bundled.code,
      0,
      new TextDecoder().decode(bundled.stderr),
    );
    const ran = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--quiet", out],
      stdout: "piped",
    }).output();
    assertEquals(new TextDecoder().decode(ran.stdout).trim(), MINE);
  } finally {
    await Deno.remove(dir, { recursive: true });
    for (const module of Object.values(imports)) {
      await Deno.remove(new URL(module)).catch(() => undefined);
    }
  }
});

const SUBJECT =
  "https://github.com/YurtOS/yurt-packages/.github/workflows/release.yml@refs/heads/main";
const ISSUER = "https://token.actions.githubusercontent.com";

/** A self-hoster's image: Yurt's repository and their own, each with its
 * signing identity. */
const BOTH = `[[repo]]
id              = "official"
url             = "${DEFAULT_PACKAGE_REPO_URL}"
priority        = 0
signing_subject = "${SUBJECT}"
signing_issuer  = "${ISSUER}"

[[repo]]
id              = "corp"
url             = "https://pkgs.corp.example/yurt"
priority        = 10
signing_subject = "https://github.com/corp/yurt-repo/.github/workflows/sign.yml@refs/heads/main"
signing_issuer  = "${ISSUER}"
`;

Deno.test("package repo: installs trust the image's entry for the configured URL, not Yurt's", () => {
  const derived = browserTrustedRepos(BOTH, "file:///var/cache/x/repo/", MINE);
  assertEquals(derived.id, "corp");
  assertEquals(
    derived.toml,
    [
      "[[repo]]",
      'id = "corp"',
      'url = "file:///var/cache/x/repo/"',
      "priority = 10",
      'signing_subject = "https://github.com/corp/yurt-repo/.github/workflows/sign.yml@refs/heads/main"',
      `signing_issuer = "${ISSUER}"`,
      "",
    ].join("\n"),
  );
  // The default still finds Yurt's entry.
  assertEquals(browserTrustedRepos(BOTH, "file:///x/").id, "official");
  // An image that does not trust the configured repository: no install,
  // never Yurt's identity for the other repository's bytes.
  const yurtOnly = BOTH.split("\n\n")[0];
  assertThrows(
    () => browserTrustedRepos(yurtOnly, "file:///x/", MINE),
    Error,
    `does not trust ${MINE}`,
  );
});

Deno.test("package repo: the terminal's pkg reaches the configured repository through the relay", () => {
  const relayed = relayTrustedRepos(BOTH, MINE)!;
  assert(trustsRelay(relayed, MINE));
  const urls = [...relayed.matchAll(/^url\s*=\s*"([^"]*)"/gm)].map((m) => m[1]);
  // Only the configured repository's entry moves to the relay.
  assertEquals(urls, [DEFAULT_PACKAGE_REPO_URL, PKG_RELAY_URL]);
  assert(relayed.includes(`# (${MINE})`), relayed);
  assertEquals(
    relayTrustedRepos(BOTH.split("\n\n")[0], MINE),
    undefined,
  );
});

Deno.test("package repo: the image's URL matches however it is spelled", () => {
  const spelled = BOTH.replace(
    'url             = "https://pkgs.corp.example/yurt"',
    'url             = "https://PKGS.corp.example:443/yurt"',
  );
  assertEquals(browserTrustedRepos(spelled, "file:///x/", MINE).id, "corp");
});

Deno.test("package repo: an image or a saved sandbox that names GitHub still gets Yurt's packages", () => {
  const github = "https://raw.githubusercontent.com/YurtOS/yurt-packages/main/";
  const old = BOTH.replace(DEFAULT_PACKAGE_REPO_URL, github);
  assertEquals(browserTrustedRepos(old, "file:///x/").id, "official");
  assert(trustsRelay(relayTrustedRepos(old)!));
  // Saved by a page that fetched from GitHub: its note says so.
  const saved = relayTrustedRepos(old)!.replace(
    `(${DEFAULT_PACKAGE_REPO_URL})`,
    `(${github})`,
  );
  assert(saved.includes(`(${github})`));
  assert(trustsRelay(saved));
  assertEquals(browserTrustedRepos(saved, "file:///x/").id, "official");
  assertEquals(relayTrustedRepos(saved), undefined);
  // Another host's copy, saved at the relay, is not Yurt's.
  const theirs = "https://git.corp.example/YurtOS/yurt-packages/";
  const copy = relayTrustedRepos(
    BOTH.replace("https://pkgs.corp.example/yurt", theirs),
    theirs,
  )!;
  const [first, second] = copy.split("\n\n");
  const swapped = `${second.trimEnd()}\n\n${first}\n`;
  assert(!trustsRelay(swapped));
  assertEquals(browserTrustedRepos(swapped, "file:///x/").id, "official");
  // On another repository's page neither is taken for that one.
  for (const toml of [old, saved]) {
    assertEquals(browserTrustedRepos(toml, "file:///x/", MINE).id, "corp");
  }
});

Deno.test("package repo: a relayed entry stands for the repository it was relayed for", () => {
  // A sandbox sealed on Yurt's page (a prebuilt snapshot) has Yurt's entry
  // at the relay. Restored on a page built for another repository, that
  // entry is not the configured one: its identity never verifies the other
  // repository's files, and the image's own entry for it is relayed.
  const sealedOnYurt = relayTrustedRepos(BOTH, DEFAULT_PACKAGE_REPO_URL)!;
  assertEquals(browserTrustedRepos(sealedOnYurt, "file:///x/").id, "official");
  assert(trustsRelay(sealedOnYurt, DEFAULT_PACKAGE_REPO_URL));
  assert(!trustsRelay(sealedOnYurt, MINE));
  assertEquals(
    browserTrustedRepos(sealedOnYurt, "file:///x/", MINE).id,
    "corp",
  );
  const relayed = relayTrustedRepos(sealedOnYurt, MINE)!;
  assert(trustsRelay(relayed, MINE));
  assertEquals(browserTrustedRepos(relayed, "file:///x/", MINE).id, "corp");
  // Yurt's entry goes back to Yurt's URL: one entry at the relay, the
  // configured repository's, and the file is as the image wrote it but for
  // that entry (and the spacing of the restored line).
  const urls = [...relayed.matchAll(/^url\s*=\s*"([^"]*)"/gm)].map((m) => m[1]);
  assertEquals(urls, [DEFAULT_PACKAGE_REPO_URL, PKG_RELAY_URL]);
  const spacing = (toml?: string) => toml?.replace(/ +/g, " ");
  assertEquals(spacing(relayed), spacing(relayTrustedRepos(BOTH, MINE)));
  assertEquals(relayTrustedRepos(relayed, MINE), undefined);
  // Yurt's image alone, sealed on Yurt's page: nothing for the other one.
  const yurtOnly = relayTrustedRepos(BOTH.split("\n\n")[0])!;
  assertThrows(
    () => browserTrustedRepos(yurtOnly, "file:///x/", MINE),
    Error,
    `does not trust ${MINE}`,
  );
  assertEquals(relayTrustedRepos(yurtOnly, MINE), undefined);
  assert(!trustsRelay(yurtOnly, MINE));
});

Deno.test("package repo: another repository's signatures are cached apart", () => {
  assertEquals(archiveCacheName("yurt-packages-v1"), "yurt-packages-v1");
  assert(archiveCacheName("yurt-packages-v1", MINE) !== "yurt-packages-v1");
});

Deno.test("package repo: on a server's page the image's entry is chosen by id, wherever its URL points", () => {
  const derived = browserTrustedRepos(BOTH, PKG_RELAY_URL, { id: "corp" });
  assertEquals(derived.id, "corp");
  assertEquals(
    [...derived.toml.matchAll(/^(id|url|signing_subject) = (.*)$/gm)].map((
      m,
    ) => m[2]),
    [
      '"corp"',
      `"${PKG_RELAY_URL}"`,
      '"https://github.com/corp/yurt-repo/.github/workflows/sign.yml@refs/heads/main"',
    ],
  );
  assertEquals(
    browserTrustedRepos(BOTH, PKG_RELAY_URL, { id: "official" }).id,
    "official",
  );
  // Never another entry for an id the image does not have.
  assertThrows(
    () => browserTrustedRepos(BOTH, PKG_RELAY_URL, { id: "other" }),
    Error,
    'has no repository "other"',
  );
  // Once one entry is picked pkg can no longer see the duplicate it refuses,
  // whichever id is asked for.
  const twice = BOTH + BOTH.slice(BOTH.indexOf("[[repo]]", 1));
  for (const id of ["corp", "official"]) {
    assertThrows(
      () => browserTrustedRepos(twice, PKG_RELAY_URL, { id }),
      Error,
      'names "corp" twice',
    );
  }
});

Deno.test("package repo: a relayed file gets every entry's own URL back", () => {
  const spacing = (toml: string) => toml.replace(/ +/g, " ");
  assertEquals(ownTrustedRepos(BOTH), BOTH);
  for (const url of [DEFAULT_PACKAGE_REPO_URL, MINE]) {
    const own = ownTrustedRepos(relayTrustedRepos(BOTH, url)!);
    assertEquals(
      spacing(own).replace(/yurt\/"/, 'yurt"'),
      spacing(BOTH),
    );
  }
});

Deno.test("package repo: the server's setting is one repository id", () => {
  assertEquals(packageRepoIdOf({ repoId: "corp" }), "corp");
  for (const bad of [{}, null, { repoId: "" }, { repoId: "../x" }, []]) {
    assertThrows(() => packageRepoIdOf(bad), Error, "config/packages.json");
  }
});

Deno.test("package repo: a setting that cannot be read names its file", async () => {
  let signal: unknown;
  const answers: Array<() => Promise<Response>> = [
    () => Promise.resolve(new Response("<!DOCTYPE html>sign in")),
    () => Promise.resolve(new Response("", { status: 404 })),
    () => Promise.reject(new TypeError("no answer")),
  ];
  for (const answer of answers) {
    await assertRejects(
      () =>
        loadPackageRepoId((_url, init) => {
          signal = (init as { signal?: unknown }).signal;
          return answer();
        }),
      Error,
      "config/packages.json: ",
    );
    // The boot waits for the answer, so not for ever.
    assert(signal instanceof AbortSignal);
  }
});

Deno.test("package repo: a server's bundles fetch from the page's own origin", async () => {
  const imports = await packageRepoImports(env({}), true);
  const [module] = Object.values(imports);
  try {
    const text = await Deno.readTextFile(new URL(module));
    // Resolved against the bundle's own URL, as src/site_url.ts does.
    const built = await import(module);
    assertEquals(
      built.PACKAGE_REPO_URL,
      new URL("./packages/", module).href,
    );
    assert(built.SERVER_PAGE === true, text);
  } finally {
    await Deno.remove(new URL(module)).catch(() => undefined);
  }
  // One or the other: a server's page has no second repository.
  await assertRejects(
    () => packageRepoImports(env({ PLAYGROUND_PACKAGE_REPO_URL: MINE }), true),
    Error,
    "PLAYGROUND_PACKAGE_REPO_URL",
  );
});

Deno.test("package repo: a server's page names the file it could not read", () => {
  assertThrows(
    () =>
      browserTrustedRepos(`${BOTH}enabled = true\n`, "file:///x/", {
        id: "corp",
      }),
    Error,
    "trusted-repos.image.toml: cannot read",
  );
});
