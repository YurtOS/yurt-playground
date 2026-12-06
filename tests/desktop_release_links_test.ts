import { assertEquals, assertStringIncludes } from "@std/assert";

Deno.test("home page links the installers and CLI packages the desktop release workflow publishes", async () => {
  const html = await Deno.readTextFile(
    new URL("../public/index.html", import.meta.url),
  );
  const workflow = await Deno.readTextFile(
    new URL("../.github/workflows/release-desktop.yml", import.meta.url),
  );
  // `releases/latest/download/<asset>` is the one URL that survives every
  // release, so the page can link it before the release exists.
  const prefix =
    "https://github.com/YurtOS/yurt-playground/releases/latest/download/";
  const links = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter(
    (href) => href.startsWith(prefix),
  );
  const assets = [
    "Yurt-Playground-aarch64-apple-darwin.dmg",
    "Yurt-Playground-x86_64-unknown-linux-gnu.deb",
    "Yurt-Playground-aarch64-unknown-linux-gnu.deb",
    // The command line, mirrored into the same release from the pinned
    // yurt-packages release (artifacts/pins.json yurtCli).
    "yurt-aarch64-apple-darwin.tar.gz",
    "yurt-x86_64-unknown-linux-gnu.deb",
    "yurt-aarch64-unknown-linux-gnu.deb",
  ];
  assertEquals(links.length, assets.length, `download links: ${links}`);
  for (const asset of assets) {
    assertEquals(links.includes(prefix + asset), true, asset);
    // The workflow packages under exactly that name and attaches it.
    assertStringIncludes(workflow, asset);
  }
  // Published but not linked from the page: the image the CLI pulls, and
  // its checksum. Without them `yurt pull playground` resolves a release in
  // a private repository and anyone who installed only the CLI is stuck
  // (yurt-sandbox#278).
  //
  // Checked as arguments of the publish command rather than as substrings
  // of the file: a comment or an unrelated command naming the same path
  // would satisfy a substring, and requoting or reflowing the argument list
  // would break it (#128 review).
  const publishStep = workflow
    .slice(workflow.indexOf("- name: Publish the release"))
    .split(/\n {6}- name: /)[0];
  const publishArgs = publishStep
    .slice(publishStep.indexOf("gh release create"))
    .split("\n")
    .join(" ")
    .replaceAll("\\ ", " ")
    .split(/\s+/);
  // Each app installer has a checksum beside it (yurt-playground#154).
  const checksums = assets.filter((asset) => asset.startsWith("Yurt-"))
    .map((asset) => `${asset}.sha256`);
  assertEquals(checksums.length, 3);
  for (
    const asset of [
      "playground.yurtimg",
      "playground.yurtimg.sha256",
      // The macOS CLI as xz (yurt-sandbox#515); the page links the .tar.gz
      // copy until a page deploy that links the .tar.xz is live.
      "yurt-aarch64-apple-darwin.tar.xz",
      ...checksums,
    ]
  ) {
    assertEquals(
      publishArgs.includes(`release/${asset}`),
      true,
      `gh release create does not attach release/${asset}`,
    );
  }
  // Every asset the page links is attached, so no release drops one the
  // deployed page still names (the CLI's .tar.gz copy, yurt-sandbox#515).
  for (const link of links) {
    const asset = link.slice(prefix.length);
    assertEquals(
      publishArgs.includes(`release/${asset}`),
      true,
      `the page links ${asset}, which gh release create does not attach`,
    );
  }
  // The step that writes those, in sha256sum's format and named for the
  // file, so `sha256sum -c` verifies a download in place.
  const checksumStep = workflow
    .slice(workflow.indexOf("- name: Checksum the installers"))
    .split(/\n {6}- name: /)[0];
  assertStringIncludes(checksumStep, "for installer in Yurt-Playground-*");
  assertStringIncludes(
    checksumStep,
    'sha256sum "$installer" > "$installer.sha256"',
  );
  // ...and the step that puts the image there, with the checksum it verifies
  // against the pin before anything is published.
  const fetchStep = workflow
    .slice(workflow.indexOf("- name: Fetch the pinned playground image"))
    .split(/\n {6}- name: /)[0];
  assertStringIncludes(fetchStep, "--pattern playground-image.yurtimg");
  assertStringIncludes(fetchStep, "jq -r .image.sha256 artifacts/pins.json");
  assertStringIncludes(fetchStep, "release/playground.yurtimg.sha256");
  // The release train publishes the release the links resolve to, from
  // main only, on dispatch (scripts/release-playground.sh step [5]).
  assertStringIncludes(workflow, "workflow_dispatch");
  assertStringIncludes(workflow, "github.ref == 'refs/heads/main'");
  assertStringIncludes(workflow, "gh release create");
});
