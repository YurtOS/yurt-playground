import { assertEquals, assertMatch } from "@std/assert";
import {
  allTestFiles,
  CATCH_ALL_SHARD,
  DEPLOY_TESTS,
  filesFor,
  NAMED_SHARDS,
  REPO_ROOT,
  SHARDS,
} from "../scripts/ci-shards.ts";

/** A workflow's text with the repository's own composite actions inlined
 *  where they are used (`uses: ./playground/.github/actions/<name>`), so
 *  the shape assertions below see the steps a job actually runs. */
async function workflowSource(file: string): Promise<string> {
  let text = await Deno.readTextFile(
    new URL(`../.github/workflows/${file}`, import.meta.url),
  );
  for (
    const match of text.matchAll(
      /uses: \.\/playground\/\.github\/actions\/([\w-]+)/g,
    )
  ) {
    text += "\n" + await Deno.readTextFile(
      new URL(`../.github/actions/${match[1]}/action.yml`, import.meta.url),
    );
  }
  return text;
}

Deno.test("deno.json exposes the fmt/lint/check/test tasks", () => {
  const deno = JSON.parse(
    Deno.readTextFileSync(new URL("../deno.json", import.meta.url)),
  ) as { tasks: Record<string, string> };
  assertEquals(typeof deno.tasks.fmt, "string");
  assertEquals(typeof deno.tasks.lint, "string");
  assertEquals(typeof deno.tasks.check, "string");
  assertEquals(typeof deno.tasks.test, "string");
});

Deno.test("every test file runs in exactly one CI shard, and the workflow runs them all", async () => {
  // yurt-playground#123: the suite is split across jobs. A file in no shard
  // would stop running with nothing red to show for it.
  const all = await allTestFiles();
  const seen = new Map<string, string[]>();
  for (const shard of SHARDS) {
    for (const path of await filesFor(shard)) {
      const name = path.slice(`${REPO_ROOT}/`.length);
      seen.set(name, [...(seen.get(name) ?? []), shard]);
    }
  }
  for (const name of all) {
    assertEquals(seen.get(name)?.length, 1, `${name}: ${seen.get(name)}`);
  }
  assertEquals([...seen.keys()].sort(), all);
  // And the workflow's matrix is the shard list, so adding a shard without
  // a job (or the reverse) is caught here.
  const workflow = await workflowSource("ci.yml");
  const matrix = workflow.match(/shard: \[([^\]]+)\]/)?.[1];
  assertEquals(
    matrix?.split(",").map((s) => s.trim()).sort(),
    [...SHARDS].sort(),
    `matrix: ${matrix}`,
  );
  // `deno check` rides the catch-all shard. Keyed on the name, so the name
  // has to be the one the script calls catch-all -- otherwise renaming the
  // shard leaves the type check silently unrun with every job still green.
  assertEquals(
    workflow.includes(`if: matrix.shard == '${CATCH_ALL_SHARD}'`),
    true,
    `no check step keyed on the catch-all shard '${CATCH_ALL_SHARD}'`,
  );
  // The legs report under one context because that is what `main`'s ruleset
  // requires; losing it blocks every pull request on a check nobody sends.
  assertEquals(workflow.includes("name: integration (cross-repo)"), true);
  assertEquals(
    /needs: \[checks, tests, acceptance\]/.test(workflow),
    true,
    "the aggregate gate must wait for every leg",
  );
});

Deno.test("the deploy runs every shard, and waits for them", async () => {
  // Run one after another in the deploy job, the suite outgrew its limit and
  // a train was not deployed though no test had failed (2026-12-27).
  const workflow = await workflowSource("deploy-pages.yml");
  const matrix = workflow.match(/shard: \[([^\]]+)\]/)?.[1];
  assertEquals(
    matrix?.split(",").map((s) => s.trim()).sort(),
    [...SHARDS].sort(),
    `matrix: ${matrix}`,
  );
  // The shard step refuses a commit whose shards are not the matrix's.
  assertEquals(
    workflow.includes(`[ "$shards" = "${[...SHARDS].sort().join(" ")}" ]`),
    true,
    "the shard step's list",
  );
  // Queued before the tests, or the older of two runs could publish last.
  assertEquals(
    workflow.slice(0, workflow.indexOf("\njobs:\n")).includes(
      "\nconcurrency:\n" +
        "  group: deploy-run-${{ inputs.ref && format('preview-{0}', inputs.ref) || github.ref }}\n" +
        "  cancel-in-progress: false\n",
    ),
    true,
    "the workflow's concurrency",
  );
  const deploy = workflow.slice(workflow.indexOf("\n  deploy:\n"));
  // The site is built here, so this job needs them whatever the tests have.
  for (
    const input of [
      'YURT_INSTALL_SNAPSHOT: "1"',
      'YURT_INSTALL_KEPT_IMAGE_CHUNKS: "1"',
      "ref: ${{ needs.target.outputs.ref }}",
      "needs.target.outputs.ref != ''",
    ]
  ) {
    assertEquals(deploy.includes(input), true, `the deploy job: ${input}`);
  }
  assertEquals(
    /^\n {2}deploy:\n {4}needs: \[target, secrets-present, tests\]\n/.test(
      deploy,
    ),
    true,
    "the deploy must wait for the tests",
  );
  // `always()` and its kin would let it deploy past a red shard.
  assertEquals(
    /\b(always|failure|cancelled)\(\)/.test(deploy),
    false,
    "the deploy must not run after a failed shard",
  );
});

Deno.test("a deploy leaves out only tests CI passed, never those only it can run", async () => {
  const workflow = await workflowSource("deploy-pages.yml");
  const plan = await Deno.readTextFile(
    new URL("../scripts/deploy-tests-plan.sh", import.meta.url),
  );
  // The script asks CI about every shard, and the workflow leaves out every
  // one but the catch-all, which then runs DEPLOY_TESTS.
  assertEquals(
    plan.match(/^shards='([^']*)'$/m)?.[1].split("\n").sort(),
    SHARDS.map((s) => `tests (${s})`).sort(),
  );
  const exclude = workflow.match(
    /exclude: \$\{\{ fromJSON\(needs\.target\.outputs\.tests == 'reduced' && '([^']+)' \|\| '\[\]'\) \}\}/,
  )?.[1];
  assertEquals(
    JSON.parse(exclude ?? "[]").map((e: { shard: string }) => e.shard).sort(),
    Object.keys(NAMED_SHARDS).sort(),
  );
  // Every test that builds the site for real is one: the build reads the
  // snapshots and kept chunks. server_page_test.ts's build is refused first.
  const builds: string[] = [];
  for (const name of await allTestFiles()) {
    const source = await Deno.readTextFile(`${REPO_ROOT}/${name}`);
    if (/\bbuildStaticSite\(/.test(source)) builds.push(name);
  }
  assertEquals(
    builds.filter((name) =>
      name !== "tests/server_page_test.ts" && name !== "tests/layout_test.ts"
    ),
    DEPLOY_TESTS,
  );
});

Deno.test("CI fetches the pinned kernel wasm and playground image for integration tests", async () => {
  const workflow = await workflowSource("ci.yml");
  assertEquals(workflow.includes("repository: YurtOS/yurtos-kernel"), true);
  assertEquals(workflow.includes("repository: YurtOS/yurt-jupyter"), true);
  assertEquals(workflow.includes("jupyter_rev"), true);
  // Version-agnostic: dependabot bumps the pin, and these assertions pin the
  // shape of the workflow (a host python is provisioned), not the action rev.
  assertEquals(
    /actions\/setup-python@[0-9a-f]{40} # v\d+/.test(workflow),
    true,
  );
  assertEquals(
    workflow.includes(
      "HOST_PYTHON: ${{ steps.host-python.outputs.python-path }}",
    ),
    true,
  );
  assertEquals(workflow.includes("scripts/materialize-jupyter.ts"), true);
  // The Jupyter Notebook interface is built into public/jupyter before the
  // artifact-backed tests and the static build.
  assertEquals(workflow.includes("jupyterlite/build.sh"), true);
  assertEquals(/actions\/setup-node@[0-9a-f]{40} # v\d+/.test(workflow), true);
  // The two blobs are fetched from their releases, never rebuilt by CI.
  assertEquals(workflow.includes("scripts/install-pinned-artifacts.sh"), true);
  assertEquals(workflow.includes("repository: YurtOS/yurt-ports"), false);
  assertEquals(workflow.includes("scripts/build-kernel-wasm.sh"), false);
  assertEquals(workflow.includes("scripts/build-all-ports.sh"), false);
  assertEquals(workflow.includes("dtolnay/rust-toolchain"), false);
  assertEquals(workflow.includes('PLAYGROUND_REQUIRE_ARTIFACTS: "1"'), true);
  // The Chromium-family scenes run the runner image's Google Chrome
  // (scripts/browser.ts) and print its version; nothing installs Playwright's
  // Chromium for them.
  assertEquals(workflow.includes("run: google-chrome --version"), true);
  assertEquals(workflow.includes("playwright/cli.js install chromium"), false);
  // WebKit runs in Playwright's image for the pinned version, not from an
  // apt install of its system libraries (32 min at ~60 kB/s on #246).
  assertEquals(workflow.includes("--with-deps"), false);
  assertEquals(
    workflow.includes(
      "mcr.microsoft.com/playwright:v${version#npm:playwright-webkit@}-noble",
    ),
    true,
  );
  const scenesScript = await Deno.readTextFile(
    new URL("../scripts/ci-scenes.sh", import.meta.url),
  );
  assertEquals(
    scenesScript.includes("docker run --rm --init --ipc=host"),
    true,
  );
  // The tag is derived from an exact pin; a range would name no image.
  const denoJson = JSON.parse(
    await Deno.readTextFile(new URL("../deno.json", import.meta.url)),
  );
  assertMatch(denoJson.imports.playwright, /^npm:playwright@\d+\.\d+\.\d+$/);
  assertMatch(
    denoJson.imports["playwright-webkit"],
    /^npm:playwright-webkit@\d+\.\d+\.\d+$/,
  );
  // The retry is the install it retries: same env, cap and script (blank
  // lines included), and it runs only when that install failed.
  const installs = workflow.split(/\n(?= {6}- )/).filter((step) =>
    step.trimStart().startsWith(
      "- name: Install the browser for browser acceptance",
    )
  );
  assertEquals(installs.length, 2);
  const control = /^ {8}(?:id|continue-on-error|if): .*$/gm;
  assertEquals(installs[0].match(control), [
    "        id: install",
    "        if: matrix.scene == 'webkit'",
    "        continue-on-error: true",
  ]);
  assertEquals(installs[1].match(control), [
    "        if: matrix.scene == 'webkit' && steps.install.outcome == 'failure'",
  ]);
  const body = (step: string) =>
    step.split("\n").slice(1).filter((line) =>
      !/^ {8}(?:id|continue-on-error|if): /.test(line) &&
      !/^\s*#/.test(line)
    ).join("\n").trimEnd();
  assertEquals(body(installs[0]), body(installs[1]));
  assertEquals(body(installs[0]).includes("docker pull -q"), true);
  // The browser artifacts are materialized by the site inputs (deno task
  // pin runs scripts/pin-artifacts.ts).
  assertEquals(workflow.includes("deno task pin"), true);
  // A leg is one scene, or short scenes joined by `+` that share a runner;
  // scripts/ci-scenes.sh runs them. Every `tests/<scene>_e2e.ts` must exist. A
  // scene `<file>-<part>` is one part of a file, which gets the part as
  // argument.
  const legs = workflow.match(/scene: \[([^\]]+)\]/)?.[1]
    .split(",").map((s) => s.trim()).filter((s) => s !== "") ?? [];
  const sceneNames = legs.flatMap((leg) => leg.split("+"));
  assertEquals(new Set(sceneNames).size, sceneNames.length, "a scene twice");
  const scenes = sceneNames.map((scene) => scene.split("-")[0]);
  assertEquals(scenes.includes("playground"), true, `scenes: ${scenes}`);
  assertEquals(workflow.includes("SCENE: ${{ matrix.scene }}"), true);
  assertEquals(
    workflow.includes('run: scripts/ci-scenes.sh "$SCENE"\n'),
    true,
  );
  // A part that no leg names would never run.
  const parts = (await Deno.readTextFile(
    new URL("../tests/notebook_snapshot_e2e.ts", import.meta.url),
  )).match(/^const PARTS = (\[.+\]);$/m)?.[1];
  assertEquals(
    sceneNames.filter((scene) => scene.includes("-")),
    JSON.parse(parts ?? "[]").map((p: string) => `notebook_snapshot-${p}`),
  );
  assertEquals(sceneNames.includes("notebook_snapshot"), parts === undefined);
  const testsDir = new URL("../tests", import.meta.url);
  for (const scene of scenes) {
    assertEquals(
      (await Deno.stat(new URL(`../tests/${scene}_e2e.ts`, import.meta.url)))
        .isFile,
      true,
      `tests/${scene}_e2e.ts`,
    );
  }
  // ...and the converse: an e2e file nobody put in the matrix would never
  // run here. `desktop_e2e.ts` is release-desktop.yml's, by name,
  // `agent_webgpu_e2e.ts` needs a GPU and Safari, and `agent_demo_e2e.ts`
  // a GPU and the real weights: they run on a Mac. `network_e2e.ts` needs
  // the internet (curl and pip through a local relay, #380), and
  // `server_image_e2e.ts` the built image: server-image.yml runs it.
  const e2eFiles: string[] = [];
  for await (const entry of Deno.readDir(testsDir)) {
    if (entry.isFile && entry.name.endsWith("_e2e.ts")) {
      e2eFiles.push(entry.name.replace(/_e2e\.ts$/, ""));
    }
  }
  assertEquals(
    e2eFiles.filter((s) =>
      s !== "desktop" && s !== "agent_webgpu" && s !== "agent_demo" &&
      s !== "network" && s !== "server_image" &&
      !scenes.includes(s)
    ),
    [],
    "an e2e scene exists that no acceptance job runs",
  );
  assertEquals(
    (await Deno.readTextFile(
      new URL("../.github/workflows/server-image.yml", import.meta.url),
    )).includes("run: deno run --allow-all tests/server_image_e2e.ts "),
    true,
  );
  // The notebook interface is accepted too -- its own job since #123.
  assertEquals(scenes.includes("jupyterlite"), true);
  // The merge tier (yurt-sandbox#367) names scenes from that list: a typo or
  // a renamed scene would make the exclude match nothing, and the slow leg
  // would run on every pull request again. It leaves some scene on a pull
  // request, and the label and the trigger that bring the rest back exist.
  const mergeTier =
    workflow.match(/MERGE_TIER: (.+)/)?.[1].trim().split(/\s+/) ??
      [];
  assertEquals(mergeTier.length > 0, true, "no MERGE_TIER in ci.yml");
  assertEquals(
    mergeTier.filter((s) => !legs.includes(s)),
    [],
    `MERGE_TIER names scenes the matrix lacks: ${mergeTier}`,
  );
  assertEquals(legs.some((s) => !mergeTier.includes(s)), true);
  assertEquals(
    workflow.includes(
      "exclude: ${{ fromJSON(needs.checks.outputs.exclude) }}",
    ),
    true,
  );
  // Read when the run starts, not from the event (#276).
  assertEquals(
    workflow.includes(
      'gh api --paginate "repos/$GITHUB_REPOSITORY/issues/$PR/labels"',
    ),
    true,
  );
  assertEquals(workflow.includes("grep -qx 'ci:full' <<< \"$labels\""), true);
  assertEquals(
    workflow.includes("types: [opened, synchronize, reopened, labeled]"),
    true,
  );
  // Each push to main gets its own concurrency group: in a shared one a newer
  // waiting run replaces the older, and that merge's merge tier never runs.
  assertEquals(
    workflow.includes(
      "group: ci-${{ github.ref }}${{ github.event_name == 'push' && format('-{0}', github.sha) || '' }}",
    ),
    true,
  );
  // Browser acceptance is a required step, not a repository-variable opt-in:
  // it is the only check that proves the deployed pages boot the sandbox.
  assertEquals(workflow.includes("YURT_JUPYTER_E2E"), false);
});

Deno.test("every action is pinned to a commit and no checkout keeps its credentials", async () => {
  // A moved tag runs someone else's code with the deploy secrets; a commit
  // does not move. And a checkout's token otherwise stays in .git/config for
  // every later step, including scripts a pull request can edit. The
  // repository's own composite actions (uses: ./playground/.github/actions/
  // ...) are this tree, pinned by the checkout itself; their steps are held
  // to the same rules.
  const sources: [string, string][] = [];
  for (
    const entry of Deno.readDirSync(
      new URL("../.github/workflows", import.meta.url),
    )
  ) {
    sources.push([
      entry.name,
      await Deno.readTextFile(
        new URL(`../.github/workflows/${entry.name}`, import.meta.url),
      ),
    ]);
  }
  for (
    const entry of Deno.readDirSync(
      new URL("../.github/actions", import.meta.url),
    )
  ) {
    sources.push([
      `actions/${entry.name}`,
      await Deno.readTextFile(
        new URL(`../.github/actions/${entry.name}/action.yml`, import.meta.url),
      ),
    ]);
  }
  for (const [name, workflow] of sources) {
    const uses = workflow.match(/uses: \S+/g) ?? [];
    assertEquals(uses.length > 0, true, `${name} uses no action`);
    for (const use of uses) {
      assertEquals(
        /^uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(use) ||
          /^uses: \.\/playground\/\.github\/actions\/[\w-]+$/.test(use),
        true,
        `${name}: ${use} is not pinned to a commit`,
      );
    }
    const checkouts = uses.filter((use) => use.includes("actions/checkout@"));
    const persisted = workflow.match(/persist-credentials: false/g) ?? [];
    assertEquals(
      persisted.length,
      checkouts.length,
      `${name}: ${checkouts.length} checkouts, ${persisted.length} drop credentials`,
    );
  }
});

Deno.test("workflows authenticate every private sibling checkout", async () => {
  // The default GITHUB_TOKEN cannot read a *different* private repository, so
  // each YurtOS sibling checkout needs an explicit token. Without one the job
  // dies at "remote: Repository not found" before any step runs.
  for (
    const file of [
      "ci.yml",
      "deploy-pages.yml",
      "preview-gh-pages.yml",
      "release-desktop.yml",
    ]
  ) {
    const workflow = await workflowSource(file);
    const siblings = workflow.match(/repository: YurtOS\/\S+/g) ?? [];
    assertEquals(siblings.length > 0, true, `${file} checks out no sibling`);
    // The composite takes the token as its input and hands it to its
    // checkouts; the callers pass REPO_READ_TOKEN.
    const tokens = (workflow.match(
      /token: \$\{\{ (secrets\.REPO_READ_TOKEN|inputs\.token) \}\}/g,
    ) ?? []).filter((t) => t.includes("inputs.token"));
    assertEquals(
      workflow.includes("token: ${{ secrets.REPO_READ_TOKEN }}"),
      true,
      `${file} passes no REPO_READ_TOKEN to the site inputs`,
    );
    assertEquals(
      tokens.length,
      siblings.length,
      `${file}: ${siblings.length} sibling checkouts but ${tokens.length} tokens`,
    );
  }
});

Deno.test("the site workflows fetch the pinned blobs, none builds them", async () => {
  // The kernel wasm is deterministic on a host but not across hosts, and the
  // image needs the guest toolchain plus hours of port builds, so a workflow
  // that rebuilt either could never satisfy artifacts/pins.json. All consume
  // the published releases through the same script.
  for (
    const file of [
      "ci.yml",
      "deploy-pages.yml",
      "preview-gh-pages.yml",
      "release-desktop.yml",
    ]
  ) {
    const workflow = await workflowSource(file);
    assertEquals(
      workflow.includes("scripts/install-pinned-artifacts.sh"),
      true,
      `${file} does not fetch the pinned blobs`,
    );
    for (
      const build of [
        "dtolnay/rust-toolchain",
        "scripts/build-kernel-wasm.sh",
        "scripts/build-all-ports.sh",
        "repository: YurtOS/yurt-ports",
      ]
    ) {
      assertEquals(workflow.includes(build), false, `${file} has ${build}`);
    }
  }
});

Deno.test("the home page is the workspace: terminal, cell, one action to start", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  assertEquals(html.includes('id="term"'), true);
  assertEquals(html.includes('data-testid="notebook"'), true);
  assertEquals(html.includes('data-testid="start-sandbox"'), true);
  // The terminal's bar shows the network state, for the offline check.
  assertEquals(html.includes('data-testid="net"'), true);
  assertEquals(html.includes('src="./boot.bundle.js"'), true);
  // The old terminal address keeps working and starts straight away.
  const terminal = await Deno.readTextFile(
    new URL("../public/terminal.html", import.meta.url),
  );
  assertEquals(terminal.includes("url=./?start=1"), true);
  // The page boots on the action, or on ?start; and the isolation gate
  // (only for the in-tab kernel) sends an unisolated page to the explanation.
  const page = await Deno.readTextFile(
    new URL("../src/page.ts", import.meta.url),
  );
  assertEquals(page.includes('searchParams.has("start")'), true);
  assertEquals(page.includes("./unsupported.html"), true);
});

Deno.test("home page offers the Notebook, JupyterLab, the source and the proof", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  assertEquals(
    html.includes('href="./jupyter/notebooks/index.html?path=welcome.ipynb"'),
    true,
  );
  assertEquals(html.includes('href="./jupyter/lab/index.html"'), true);
  // The source is public; the page says where.
  assertEquals(
    html.includes('href="https://github.com/YurtOS/yurt-playground"'),
    true,
  );
  // The release notes live on GitHub Pages; the sidebar and the footer
  // both link there.
  const notes = "https://yurtos.github.io/yurt-playground/";
  const nav = html.match(
    /<nav class="links" aria-label="about this site">([\s\S]*?)<\/nav>/,
  )
    ?.[1] ?? "";
  const navLinks = [...nav.matchAll(/<a\s([^>]*)>([^<]*)<\/a>/g)];
  assertEquals(navLinks.map((link) => link[2]), [
    "Release notes",
    "Source",
  ]);
  const navNotes = navLinks[0][1];
  assertEquals(navNotes.includes(`href="${notes}"`), true);
  assertEquals(navNotes.includes('data-testid="release-notes-link"'), true);
  const footer = html.match(/<footer[^>]*>([\s\S]*?)<\/footer>/)?.[1] ?? "";
  const footerNotes = footer.match(
    /<a\s([^>]*data-testid="footer-release-notes"[^>]*)>/,
  )?.[1] ?? "";
  assertEquals(footerNotes.includes(`href="${notes}"`), true);
  // The images ship GPL, LGPL and MPL programs (BusyBox, Git, make, ...);
  // the footer points at the release that carries their source and the
  // third-party license list.
  const footerSources = footer.match(
    /<a\s([^>]*data-testid="footer-third-party"[^>]*)>([^<]*)<\/a>/,
  );
  assertEquals(footerSources?.[2], "Third-party licenses and source");
  assertMatch(
    footerSources?.[1] ?? "",
    /href="https:\/\/github\.com\/YurtOS\/yurt-playground\/releases\/tag\/gpl-sources-playground-[^"]+"/,
  );
  // verify.js finds the two links and the train label by these ids.
  assertEquals(navNotes.includes('id="release-notes-link"'), true);
  assertEquals(footerNotes.includes('id="footer-release-notes"'), true);
  assertEquals(
    footer.includes('<span id="release-train" hidden></span>'),
    true,
  );
  const verifyJs = await Deno.readTextFile(
    new URL("../public/verify.js", import.meta.url),
  );
  for (
    const id of ["release-notes-link", "footer-release-notes", "release-train"]
  ) {
    assertEquals(verifyJs.includes(`"${id}"`), true, id);
  }
  // The "is this really in your browser" disclosure and its live check.
  assertEquals(html.includes('data-testid="proof"'), true);
  assertEquals(html.includes('data-testid="proof-toggle"'), true);
  assertEquals(html.includes('data-testid="snapshots"'), true);
  assertEquals(html.includes('data-testid="snapshot-demo"'), true);
  assertEquals(html.includes('href="./snapshot.html"'), true);
  assertEquals(html.includes('data-testid="verify-files"'), true);
  assertEquals(html.includes('src="./verify.js"'), true);
  assertEquals(
    (await Deno.readTextFile(new URL("../public/verify.js", import.meta.url)))
      .includes("integrity.json"),
    true,
  );
  // Tablets and phones get a note; a boot that dies gets the explanation.
  assertEquals(html.includes('data-testid="mobile-note"'), true);
  assertEquals(html.includes('data-testid="phone-note"'), true);
  assertEquals(html.includes('data-testid="boot-failed"'), true);
  for (const why of ["tablet", "reloaded", "error"]) {
    assertEquals(html.includes(`data-why="${why}"`), true, why);
  }
  // A phone boots (the tablet's snapshot): no refusal pane is left for it.
  assertEquals(html.includes('data-why="phone"'), false);
  assertEquals(html.includes('id="failed-title"'), true);
  assertEquals(html.includes("around a gigabyte"), false);
  // The intro says Python comes on its own.
  assertEquals(html.includes("when the sandbox's image has Python"), false);
  const unsupported = await Deno.readTextFile(
    new URL("../public/unsupported.html", import.meta.url),
  );
  assertEquals(unsupported.includes('data-testid="unsupported"'), true);
  assertEquals(unsupported.includes("Cross-Origin-Embedder-Policy"), true);
});

Deno.test("the page's instructions hold outside Chrome and without a token", async () => {
  // yurt-playground#154: `yurt pull` reads a public release now, and the
  // proof is read in Edge and Safari as well.
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  assertEquals(html.includes("GH_TOKEN"), false, "a token for yurt pull");
  assertEquals(html.includes("private repo"), false, "a private repository");
  const proof = html.slice(
    html.indexOf('data-testid="proof"'),
    html.indexOf("</details>", html.indexOf('data-testid="proof"')),
  );
  assertEquals(proof.includes("in Chrome."), false, "Chrome-only timing");
  for (const browser of ["Chrome", "Edge", "Safari"]) {
    assertEquals(proof.includes(browser), true, `the proof names ${browser}`);
  }
});

Deno.test("the home page sends an old Firefox to its reason", async () => {
  // The sandbox's workers never signal ready before Firefox 150.
  const read = (path: string) =>
    Deno.readTextFile(new URL(`../${path}`, import.meta.url));
  const unsupported = await read("public/unsupported.html");
  assertEquals(unsupported.includes('<p id="firefox"'), true);
  assertEquals(unsupported.includes("Update it to Firefox 150 or newer"), true);
  // It names the browsers to use instead.
  assertMatch(
    unsupported,
    /Chrome,\s+Edge\s+or\s+Firefox\s+\(150\s+or\s+newer\)\s+on\s+a\s+desktop\s+or\s+Android,\s+or\s+in\s+Safari\s+on\s+a\s+Mac,\s+iPhone\s+or\s+iPad/,
  );
  assertEquals(
    (await read("src/page.ts")).includes("./unsupported.html#firefox"),
    true,
  );
});

Deno.test("the start screen starts or continues, and the examples have the rest", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  const start = html.match(/<div id="start">[\s\S]*?<div id="failed"/)?.[0] ??
    "";
  assertEquals(
    [...start.matchAll(/<button\b[^>]*?(hidden\s+)?id="([^"]+)"/g)]
      .map((m) => m[2]),
    ["continue-saved", "start-sandbox"],
  );
  // Continue shows only once this browser keeps a machine.
  assertEquals(/hidden\s+id="continue-saved"/.test(start), true, start);
  assertEquals(/<(input|a)\b/.test(start), false, start);
  assertEquals(
    [...html.matchAll(/data-view-button="([^"]+)"/g)].map((m) => m[1]),
    ["shell", "install", "about"],
  );
  const examples = html.match(/id="examples"[\s\S]*?<\/section>/)?.[0] ?? "";
  for (
    const id of [
      "choose-lab",
      "notebook-snapshot-demo",
      "notebook-simulation-demo",
      "snapshot-demo",
      "env-go",
      "env-rust",
      "env-playwright",
      "bridge-zip",
      "view-agent",
    ]
  ) {
    assertEquals(examples.includes(`data-testid="${id}"`), true, id);
  }
  // Lab has no terminal, and the suspend notebook is not "this tab, later".
  assertEquals(examples.includes("files and a terminal"), false);
  assertEquals(html.includes("Close the tab and come back"), false);
  // Go and Rust show once the pins name their snapshot, Playwright in Chromium.
  for (const id of ["env-go", "env-rust", "env-playwright"]) {
    assertEquals(
      new RegExp(`<article[^>]*id="${id}"[^>]*\\bhidden\\b`).test(examples),
      true,
      id,
    );
  }
  const page = await Deno.readTextFile(
    new URL("../src/page.ts", import.meta.url),
  );
  assertEquals(page.includes("pins?.goSnapshot === undefined"), true);
  assertEquals(page.includes("pins?.rustSnapshot === undefined"), true);
});

Deno.test("About opens with privacy, and Install with the command", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  const about = [...html.matchAll(/<(section|details)\b([^>]*)>/g)]
    .filter((m) => m[2].includes('data-view="about"'))
    .map((m) => [m[1], m[2].match(/\bid="([^"]+)"/)?.[1]]);
  assertEquals(about, [
    ["section", "privacy"],
    ["details", "about"],
    ["details", "proof"],
    ["details", "snapshots"],
    ["details", "density"],
    ["details", "partner"],
  ]);
  for (
    const [panel, install] of [
      ["cli-mac", "brew install yurtos/tap/yurt"],
      ["cli-linux", "sudo apt install yurt"],
    ]
  ) {
    const text = html.slice(html.indexOf(`class="panel ${panel}"`));
    const [first, examples, npm] = [...text.matchAll(/<pre>([^]*?)<\/pre>/g)]
      .map((m) => m[1]);
    assertEquals(first.endsWith(install), true, first);
    assertEquals(examples.split("\n").length, 3, examples);
    assertEquals(
      npm.split("\n").map((line) => line.split("#")[0].trim()),
      ["npx @yurtos/cli", "npm install -g @yurtos/cli"],
    );
    assertEquals(
      text.indexOf(examples) < text.indexOf('<details class="more">'),
      true,
      panel,
    );
  }
  assertEquals(html.includes('data-testid="save-file-note"'), true);
});

Deno.test("every install choice has an accessible name of its own", async () => {
  // Each radio gets its name from the visible group heading and platform label.
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  const install = html.match(/<div id="install"[\s\S]*?<\/section>/)?.[0] ?? "";
  // `deno fmt` puts each attribute of a multi-attribute tag on its own
  // line, so the tag has to be matched across newlines -- a `[^>]*` after
  // `<input type="radio"` finds nothing the moment the file is formatted.
  const radios = [...install.matchAll(/<input\b[\s\S]*?>/g)]
    .map((m) => m[0])
    .filter((tag) => tag.includes('type="radio"'));
  assertEquals(radios.length, 4, `expected four choices: ${radios.length}`);
  const attribute = (tag: string, name: string) =>
    tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? "";
  const groups = [...install.matchAll(
    /<div\b(?=[^>]*class="group")([^>]*)>([^<]*)<\/div>/g,
  )].map(([, attributes, text]) => ({
    id: attribute(attributes, "id"),
    text,
  }));
  const labels = [...install.matchAll(/<label\b([^>]*)>([^<]*)<\/label>/g)]
    .map(([, attributes, text]) => ({
      id: attribute(attributes, "id"),
      for: attribute(attributes, "for"),
      text,
    }));
  assertEquals(groups.length, 2, "expected the two visible install headings");
  assertEquals(labels.length, 4, "expected four visible platform labels");
  const referencedIds = [
    ...groups.map((group) => group.id),
    ...labels.map((label) => label.id),
  ];
  assertEquals(
    referencedIds.every((id) => id !== "") &&
      new Set(referencedIds).size === referencedIds.length,
    true,
    "heading and label ids must be present and unique",
  );

  const pairs: string[] = [];
  const names: string[] = [];
  for (const [index, radio] of radios.entries()) {
    const id = attribute(radio, "id");
    const references = attribute(radio, "aria-labelledby").split(/\s+/)
      .filter(Boolean);
    const group = groups[Math.floor(index / 2)];
    const label = labels.find((candidate) => candidate.for === id);
    assertEquals(
      attribute(radio, "aria-label"),
      "",
      `${id} duplicates its name`,
    );
    assertEquals(
      group?.id !== "",
      true,
      `heading ${index} has no id`,
    );
    assertEquals(
      label?.id !== undefined && label.id !== "",
      true,
      `${id} label has no id`,
    );
    assertEquals(
      references.length,
      2,
      `${id} must reference its heading and label`,
    );
    assertEquals(
      references.includes(group?.id ?? ""),
      true,
      `${id} misses its group heading`,
    );
    assertEquals(
      references.includes(label?.id ?? ""),
      true,
      `${id} misses its own visible label`,
    );
    assertEquals(
      (group?.text ?? "").trim() !== "",
      true,
      "group heading is empty",
    );
    assertEquals(
      (label?.text ?? "").trim() !== "",
      true,
      `${id} label is empty`,
    );
    pairs.push(`${group?.id}:${label?.id}`);
    names.push(`${group?.text.trim()} ${label?.text.trim()}`);
  }
  assertEquals(
    new Set(pairs).size,
    4,
    `choices do not have distinct references: ${pairs}`,
  );
  assertEquals(
    new Set(names).size,
    4,
    `choices do not have distinct names: ${names}`,
  );
});

Deno.test("the cell can be stopped, and its output cannot push the page away", async () => {
  // yurt-playground#130: Run was the only control and was disabled while a
  // cell ran, so `while True: x += 1` left reloading as the only way out.
  const notebook = await Deno.readTextFile(
    new URL("../src/notebook.ts", import.meta.url),
  );
  assertEquals(
    notebook.includes('stop.dataset.testid = "notebook-interrupt"'),
    true,
    "no Stop control in the cell",
  );
  assertEquals(
    notebook.includes("stream(id, chunk)"),
    true,
    "the view cannot show a cell's output before it ends",
  );
  // ... and the e2e drives both, so the wiring is not asserted on text alone.
  const e2e = await Deno.readTextFile(
    new URL("../tests/playground_e2e.ts", import.meta.url),
  );
  assertEquals(e2e.includes("notebook-interrupt"), true);
  assertEquals(e2e.includes("KeyboardInterrupt"), true);
  // yurt-playground#131: 30,000 prints made the pane 630,198 px tall and
  // pushed the downloads, the proof and the footer that far down the page.
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  const pane = css.match(/#notebook-output \{([^}]*)\}/)?.[1] ?? "";
  assertEquals(/max-height:/.test(pane), true, "no max-height on the pane");
  assertEquals(/overflow-y:\s*auto/.test(pane), true, "the pane cannot scroll");
});

Deno.test("every disclosure on the home page is styled, not just the proof", async () => {
  // Every disclosure opts into the shared styling, independent of id or
  // attribute order, and the shared selectors own both the summary and body.
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/)?.[1] ?? "";
  const disclosures = [...body.matchAll(/<details\b([^>]*)>/g)];
  assertEquals(disclosures.length >= 2, true);
  for (const [index, [, attributes]] of disclosures.entries()) {
    assertEquals(
      /(?:^|\s)class="(?:strip|more)"(?:\s|$)/.test(attributes),
      true,
      `details ${index + 1} must opt into .strip or .more styling`,
    );
  }
  for (
    const rule of [
      /\.strip\s*>\s*summary\s*\{[^}]*display:\s*flex/,
      /\.more\s*>\s*summary\s*\{[^}]*color:\s*var\(--sky\)/,
      /\.strip\s*>\s*summary\s*\{[^}]*list-style:\s*none/,
      /\.strip\s*>\s*summary::-webkit-details-marker\s*\{[^}]*display:\s*none/,
      /\.strip\s*>\s*summary h2::before\s*\{[^}]*content:[^}]*border-left:\s*7px solid var\(--ochre\)/,
      /\.strip\s+\.checks\s*\{/,
      /\.strip\s+\.check\s*\{/,
    ]
  ) {
    assertEquals(rule.test(css), true, `no class-scoped rule for ${rule}`);
  }
  const reducedMotion = [
    ...css.matchAll(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n[ ]{6}\}/g,
    ),
  ];
  assertEquals(reducedMotion.length, 1, "expected one reduced-motion block");
  assertEquals(
    /\.strip\s*>\s*summary h2::before\s*\{[^}]*transition:\s*none/.test(
      reducedMotion[0]?.[1] ?? "",
    ),
    true,
  );
  assertEquals(
    css.trimEnd().endsWith(reducedMotion[0]?.[0].trimEnd() ?? ""),
    true,
  );
});

Deno.test("deployment workflow publishes an isolated static site", async () => {
  const workflow = await workflowSource("deploy-pages.yml");
  assertEquals(
    /actions\/setup-python@[0-9a-f]{40} # v\d+/.test(workflow),
    true,
  );
  for (
    const value of [
      'python-version: "3.14.0"',
      "HOST_PYTHON: ${{ steps.host-python.outputs.python-path }}",
      "scripts/install-pinned-artifacts.sh",
      "jupyterlite/build.sh",
      "dist",
      "_headers",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_PROJECT_NAME",
      "repository: YurtOS/yurt-jupyter",
      "scripts/materialize-jupyter.ts",
    ]
  ) {
    assertEquals(workflow.includes(value), true);
  }
});

Deno.test("every workflow restricts its token to reading the repository", async () => {
  // A public repository runs these on pull requests from strangers. The
  // cross-repo and Cloudflare credentials are named secrets, not the workflow
  // token. A job that writes asks for it itself: the desktop release, the snapshot capture, and
  // the GitHub Pages preview's publishing jobs, and no other.
  for (
    const entry of Deno.readDirSync(
      new URL("../.github/workflows", import.meta.url),
    )
  ) {
    const workflow = await Deno.readTextFile(
      new URL(`../.github/workflows/${entry.name}`, import.meta.url),
    );
    assertEquals(
      workflow.includes("\npermissions:\n  contents: read\n"),
      true,
      `${entry.name} does not restrict the workflow token to contents: read`,
    );
    const writers = [...workflow.matchAll(
      /\n {2}([\w-]+):\n(?: {4}.*\n|\n)*? {6}contents: write\n/g,
    )].map((match) => match[1]);
    assertEquals(
      writers,
      ({
        "preview-gh-pages.yml": ["publish", "remove"],
        "release-desktop.yml": ["release"],
        // Its legs create the snapshot-<train> prereleases when dispatched
        // with publish=true (a permissions block takes no expression).
        "release-snapshots.yml": ["capture"],
      } as Record<string, string[]>)[entry.name] ?? [],
      `${entry.name}: jobs that write to the repository`,
    );
  }
});

Deno.test("the GitHub Pages preview writes only from jobs that run none of the branch's code", async () => {
  // A branch's code runs in the build job, with a read-only token; the jobs
  // that push to gh-pages check out only the publish script, from the
  // commit the workflow was dispatched from.
  const workflow = await Deno.readTextFile(
    new URL("../.github/workflows/preview-gh-pages.yml", import.meta.url),
  );
  const jobs = workflow.split(/\n {2}(?=[\w-]+:\n)/);
  for (const name of ["publish", "remove"]) {
    const job = jobs.find((text) => text.startsWith(`${name}:`));
    assertEquals(job !== undefined, true, name);
    assertEquals(job!.includes("needs.target.outputs.ref"), false, name);
    assertEquals(job!.includes("deno"), false, name);
    assertEquals(
      job!.includes("sparse-checkout: scripts/gh-pages-preview/publish.sh"),
      true,
      name,
    );
  }
});

Deno.test("the Density part of About names the machine and the build its numbers come from", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  // deno fmt wraps long tags as `<code\n>yurt</code>`.
  const flat = html.replace(/\s+/g, " ").replaceAll("<code >", "<code>");
  assertEquals(/id="density"[^>]*data-view="about"/.test(flat), true);
  const start = flat.indexOf('id="density"');
  const density = flat.slice(start, flat.indexOf("</details>", start));
  // A density claim without its machine and build would read as a promise.
  for (
    const fact of [
      "t2a-standard-8",
      "Arm (aarch64)",
      "development build",
      "not from the current <code>yurt</code> download",
      "YURT_SHARED_IMAGE_LOWER=1",
      "opt-in",
      "Today it only warns",
    ]
  ) {
    assertEquals(density.includes(fact), true, fact);
  }
});

Deno.test("the partner section is in About and gives an email to write to", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  assertEquals(html.includes('data-view-button="about"'), true);
  assertEquals(
    /id="partner"[^>]*data-view="about"/.test(html.replace(/\s+/g, " ")),
    true,
  );
  const start = html.indexOf('id="partner"');
  assertEquals(start > html.indexOf("</details>"), true, "below the strips");
  const partner = html.slice(start, html.indexOf("</details>", start));
  assertEquals(partner.includes("Help bring Yurt to customers"), true);
  // deno fmt wraps long anchors as `<a href="…"\n>text</a>`.
  const prose = partner.replace(/\s+/g, " ").replaceAll(" >", ">");
  assertEquals(
    prose.includes(
      "We're looking for a business partner to help identify customer opportunities, build relationships, and bring Yurt to market.",
    ),
    true,
  );
  // A stranger can write to Ofer directly (GitHub has no private messages).
  assertEquals(
    prose.includes(
      'Contact Ofer at <a href="mailto:ofersa@gmail.com">ofersa@gmail.com</a>, or <a href="https://github.com/smarcd">Sunny</a> on GitHub.',
    ),
    true,
  );
  // That is the page's only email address.
  assertEquals(html.match(/mailto:/g)?.length, 1, "one mailto link");
  assertEquals(
    html.match(/[a-z0-9._%+-]+@[a-z0-9-]+\.[a-z]{2,}/gi),
    ["ofersa@gmail.com", "ofersa@gmail.com"],
    "the only email address",
  );
  assertEquals(start < html.indexOf("<footer"), true, "before the footer");
  const footer = html.slice(
    html.indexOf("<footer"),
    html.indexOf("</footer>"),
  );
  assertEquals(/License:\s*<a[^>]*>Apache-2\.0<\/a>/.test(footer), true);
});

Deno.test("the home page carries its link-preview tags and their image", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  for (
    const tag of [
      'name="description"',
      'rel="canonical"',
      'property="og:title"',
      'property="og:description"',
      'property="og:image"',
      'name="twitter:card"',
    ]
  ) {
    assertEquals(html.includes(tag), true, tag);
  }
  const image = await Deno.stat(
    new URL("../public/og-image.jpg", import.meta.url),
  );
  assertEquals(image.size < 200_000, true, `og-image.jpg is ${image.size} B`);
  const build = await Deno.readTextFile(
    new URL("../scripts/build-static.ts", import.meta.url),
  );
  assertEquals(build.includes('"og-image.jpg"'), true);
});

Deno.test("the Playwright example links the bridge extension's zip, to download", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  const link = html.match(/<a\b[^>]*data-testid="bridge-zip"[^>]*>/)?.[0] ?? "";
  assertEquals(/href="\.\/yurt-browser-bridge\.zip"/.test(link), true, link);
  assertEquals(/\bdownload\b/.test(link), true, link);
});

Deno.test("the deploy installs its tools by hash", async () => {
  // They run in the job that holds the Cloudflare token.
  const read = (path: string) =>
    Deno.readTextFile(new URL(`../${path}`, import.meta.url));
  const deploy = await read(".github/workflows/deploy-pages.yml");
  assertEquals(/\bnpx\b/.test(deploy), false, "npx resolves at run time");
  assertEquals(deploy.match(/"\$WRANGLER" pages deploy/g)?.length, 2);
  const lock = JSON.parse(await read(".github/wrangler/package-lock.json"));
  for (
    const [path, entry] of Object.entries<{ integrity?: string }>(lock.packages)
  ) {
    if (path !== "") assertEquals(typeof entry.integrity, "string", path);
  }
  for (
    const file of [
      ".github/actions/site-inputs/action.yml",
      "jupyterlite/build.sh",
    ]
  ) {
    const installs = (await read(file)).split("\n").filter((line) =>
      /\binstall\b.*\brequirements/.test(line)
    );
    assertEquals(installs.length, 1, file);
    assertEquals(
      /--require-hashes -r \S*requirements\.lock/.test(installs[0]),
      true,
      file,
    );
  }
  // The lock holds what requirements.txt asks for.
  const pins = (text: string): string[] =>
    text.match(/^[a-z][\w.-]*==[\w.]+/gm) ?? [];
  const locked = pins(await read("jupyterlite/requirements.lock"));
  const wanted = pins(await read("jupyterlite/requirements.txt"));
  assertEquals(wanted.length > 0, true);
  assertEquals(wanted.filter((pin) => !locked.includes(pin)), []);
});

Deno.test("an acceptance leg runs all its scenes and fails if one does", async () => {
  const bin = await Deno.makeTempDir();
  try {
    // Stands in for deno: the `agent` scene fails.
    await Deno.writeTextFile(
      `${bin}/deno`,
      '#!/bin/sh\necho "ran $*"\ncase "$*" in *agent_e2e*) exit 1 ;; esac\n',
      { mode: 0o755 },
    );
    const run = async (leg: string) => {
      const { code, stdout } = await new Deno.Command("bash", {
        args: [
          new URL("../scripts/ci-scenes.sh", import.meta.url).pathname,
          leg,
        ],
        env: { PATH: `${bin}:${Deno.env.get("PATH")}` },
      }).output();
      const out = new TextDecoder().decode(stdout);
      return { code, out, ran: out.match(/^ran .*$/gm) };
    };
    const ran = (args: string) => `ran run --allow-all tests/${args}`;
    const red = await run("snapshot+agent+server_page");
    assertEquals(red.code, 1);
    assertEquals(red.ran, [
      ran("snapshot_e2e.ts"),
      ran("agent_e2e.ts"),
      ran("server_page_e2e.ts"),
    ]);
    assertMatch(red.out, /^::error::failed scenes: agent$/m);
    const green = await run("notebook_snapshot-cells");
    assertEquals(green.code, 0);
    assertEquals(green.ran, [ran("notebook_snapshot_e2e.ts cells")]);
  } finally {
    await Deno.remove(bin, { recursive: true });
  }
});
